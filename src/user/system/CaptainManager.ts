import { statfs } from 'fs/promises'
import { v4 as uuid } from 'uuid'
import ApiStatusCodes from '../../api/ApiStatusCodes'
import DataStore from '../../datastore/DataStore'
import DataStoreProvider from '../../datastore/DataStoreProvider'
import DockerApi from '../../docker/DockerApi'
import {
    DiskUsageNode,
    DiskUsageResponse,
    DiskUsageSeverity,
} from '../../models/DiskUsage'
import { GoAccessInfo } from '../../models/GoAccessInfo'
import { IRegistryInfo, IRegistryTypes } from '../../models/IRegistryInfo'
import { NetDataInfo } from '../../models/NetDataInfo'
import CaptainConstants from '../../utils/CaptainConstants'
import { getText } from '../../utils/HttpUtils'
import Logger from '../../utils/Logger'
import Utils from '../../utils/Utils'
import Authenticator from '../Authenticator'
import FeatureFlags from '../FeatureFlags'
import ServiceManager from '../ServiceManager'
import { EventLoggerFactory } from '../events/EventLogger'
import {
    CapRoverEventFactory,
    CapRoverEventType,
} from '../events/ICapRoverEvent'
import ProManager from '../pro/ProManager'
import BackupManager from './BackupManager'
import CertbotManager from './CertbotManager'
import DiskCleanupManager from './DiskCleanupManager'
import DomainResolveChecker from './DomainResolveChecker'
import LoadBalancerManager from './LoadBalancerManager'
import SelfHostedDockerRegistry from './SelfHostedDockerRegistry'
import fs = require('fs-extra')

const DEBUG_SALT = 'THIS IS NOT A REAL CERTIFICATE'

const MAX_FAIL_ALLOWED = 4
const HEALTH_CHECK_INTERVAL = 20000 // ms
const TIMEOUT_HEALTH_CHECK = 15000 // ms
const DISK_USAGE_CHECK_INTERVAL = 24 * 60 * 60 * 1000
const CRITICAL_AVAILABLE_RATIO = 0.05
const WARNING_AVAILABLE_RATIO = 0.15
interface ISuccessCallback {
    (success: boolean): void
}

class CaptainManager {
    private hasForceSsl: boolean
    private dataStore: DataStore
    private dockerApi: DockerApi
    private certbotManager: CertbotManager
    private loadBalancerManager: LoadBalancerManager
    private domainResolveChecker: DomainResolveChecker
    private diskCleanupManager: DiskCleanupManager
    private dockerRegistry: SelfHostedDockerRegistry
    private backupManager: BackupManager
    private myNodeId: string | undefined
    private diskUsageNode?: Pick<DiskUsageNode, 'nodeId' | 'hostname'>
    private diskUsageCheckTimer?: NodeJS.Timeout
    private inited: boolean
    private waitUntilRestarted: boolean
    private captainSalt: string
    private consecutiveHealthCheckFailCount: number
    private healthCheckUuid: string

    constructor() {
        const dockerApi = DockerApi.get()

        this.hasForceSsl = false
        this.dataStore = DataStoreProvider.getDataStore(
            CaptainConstants.rootNameSpace
        )
        this.dockerApi = dockerApi
        this.certbotManager = new CertbotManager(dockerApi)
        this.loadBalancerManager = new LoadBalancerManager(
            dockerApi,
            this.certbotManager,
            this.dataStore
        )
        this.domainResolveChecker = new DomainResolveChecker(
            this.loadBalancerManager,
            this.certbotManager
        )
        this.diskCleanupManager = new DiskCleanupManager(
            this.dataStore,
            dockerApi
        )
        this.myNodeId = undefined
        this.inited = false
        this.waitUntilRestarted = false
        this.captainSalt = ''
        this.consecutiveHealthCheckFailCount = 0
        this.healthCheckUuid = uuid()
        this.backupManager = new BackupManager()
    }

    initialize() {
        this.scheduleDiskUsageChecks()

        // If a linked file / directory is deleted on the host, it loses the connection to
        // the container and needs an update to be picked up again.

        const self = this
        const dataStore = this.dataStore
        const dockerApi = this.dockerApi
        const loadBalancerManager = this.loadBalancerManager
        let myNodeId: string
        let isSelfHostedRegistryEnabled = false

        self.refreshForceSslState()
            .then(function () {
                return dockerApi.getNodeIdByServiceName(
                    CaptainConstants.captainServiceName,
                    0
                )
            })
            .then(function (nodeId) {
                myNodeId = nodeId
                self.myNodeId = myNodeId
                self.dockerRegistry = new SelfHostedDockerRegistry(
                    self.dockerApi,
                    self.dataStore,
                    self.certbotManager,
                    self.loadBalancerManager,
                    self.myNodeId
                )
                return dockerApi.isNodeManager(myNodeId)
            })
            .then(function (isManager) {
                if (!isManager) {
                    throw new Error('Captain should only run on a manager node')
                }
            })
            .then(function () {
                Logger.d('Emptying generated and temp folders.')

                return fs.emptyDir(CaptainConstants.captainRootDirectoryTemp)
            })
            .then(function () {
                return fs.emptyDir(
                    CaptainConstants.captainRootDirectoryGenerated
                )
            })
            .then(function () {
                Logger.d('Ensuring directories are available on host. Started.')

                return fs.ensureDir(CaptainConstants.letsEncryptEtcPath)
            })
            .then(function () {
                return fs.ensureDir(CaptainConstants.letsEncryptLibPath)
            })
            .then(function () {
                return fs.ensureDir(CaptainConstants.captainStaticFilesDir)
            })
            .then(function () {
                return fs.ensureDir(CaptainConstants.perAppNginxConfigPathBase)
            })
            .then(function () {
                return fs.ensureFile(CaptainConstants.baseNginxConfigPath)
            })
            .then(function () {
                return fs.ensureDir(CaptainConstants.nginxSharedLogsPathOnHost)
            })
            .then(function () {
                return fs.ensureDir(CaptainConstants.registryPathOnHost)
            })
            .then(function () {
                return dockerApi.ensureOverlayNetwork(
                    CaptainConstants.captainNetworkName,
                    CaptainConstants.configs.overlayNetworkOverride
                )
            })
            .then(function () {
                Logger.d(
                    'Ensuring directories are available on host. Finished.'
                )

                return dockerApi.ensureServiceConnectedToNetwork(
                    CaptainConstants.captainServiceName,
                    CaptainConstants.captainNetworkName
                )
            })
            .then(function () {
                const valueIfNotExist = CaptainConstants.isDebug
                    ? DEBUG_SALT
                    : uuid()
                return dockerApi.ensureSecret(
                    CaptainConstants.captainSaltSecretKey,
                    valueIfNotExist
                )
            })
            .then(function () {
                return dockerApi.ensureSecretOnService(
                    CaptainConstants.captainServiceName,
                    CaptainConstants.captainSaltSecretKey
                )
            })
            .then(function (secretHadExistedBefore) {
                if (!secretHadExistedBefore) {
                    return new Promise<void>(function () {
                        Logger.d(
                            'I am halting here. I expect to get restarted in a few seconds due to a secret (captain salt) being updated.'
                        )
                    })
                }
            })
            .then(function () {
                const secretFileName = `/run/secrets/${CaptainConstants.captainSaltSecretKey}`

                if (!fs.pathExistsSync(secretFileName)) {
                    throw new Error(
                        `Secret is attached according to Docker. But file cannot be found. ${secretFileName}`
                    )
                }

                const secretContent = fs.readFileSync(secretFileName).toString()

                if (!secretContent) {
                    throw new Error('Salt secret content is empty!')
                }

                self.captainSalt = secretContent

                return true
            })
            .then(function () {
                return Authenticator.setMainSalt(self.getCaptainSalt())
            })
            .then(function () {
                return dataStore.setEncryptionSalt(self.getCaptainSalt())
            })
            .then(function () {
                return loadBalancerManager.init(myNodeId, dataStore)
            })
            .then(function () {
                return dataStore.getRegistriesDataStore().getAllRegistries()
            })
            .then(function (registries) {
                let localRegistry: IRegistryInfo | undefined = undefined

                for (let idx = 0; idx < registries.length; idx++) {
                    const element = registries[idx]
                    if (element.registryType === IRegistryTypes.LOCAL_REG) {
                        localRegistry = element
                    }
                }

                isSelfHostedRegistryEnabled = !!localRegistry

                if (localRegistry) {
                    Logger.d('Ensuring Docker Registry is running...')
                    return self.dockerRegistry.ensureDockerRegistryRunningOnThisNode(
                        localRegistry.registryPassword
                    )
                }

                return Promise.resolve(true)
            })
            .then(function () {
                return self.backupManager.startRestorationIfNeededPhase2(
                    self.getCaptainSalt(),
                    () => {
                        return self.ensureAllAppsInited()
                    }
                )
            })
            .then(function () {
                return self.diskCleanupManager.init()
            })
            .then(function () {
                return self.dataStore.getGoAccessInfo()
            })
            .then(function (goAccessInfo) {
                // Ensure GoAccess container restart
                return self.updateGoAccessInfo(goAccessInfo)
            })
            .then(function () {
                self.inited = true
                dataStore.scheduleStartupBackupCleanup()

                self.performHealthCheck()

                void Promise.all([
                    dockerApi
                        .getNodesInfo()
                        .then(function (nodes) {
                            return { nodeCount: nodes.length }
                        })
                        .catch(function () {
                            return {}
                        }),
                    dataStore
                        .getAppsDataStore()
                        .getAppDefinitions()
                        .then(function (apps) {
                            return { appCount: Object.keys(apps).length }
                        })
                        .catch(function () {
                            return {}
                        }),
                    dataStore
                        .getNetDataInfo()
                        .then(function (netDataInfo) {
                            return { isNetDataEnabled: !!netDataInfo.isEnabled }
                        })
                        .catch(function () {
                            return {}
                        }),
                ])
                    .then(function ([
                        nodeMetadata,
                        appMetadata,
                        netDataMetadata,
                    ]) {
                        EventLoggerFactory.get(
                            new ProManager(
                                self.dataStore.getProDataStore(),
                                FeatureFlags.get(self.dataStore)
                            )
                        )
                            .getLogger()
                            .trackEvent(
                                CapRoverEventFactory.create(
                                    CapRoverEventType.InstanceStarted,
                                    {
                                        ...nodeMetadata,
                                        ...appMetadata,
                                        ...netDataMetadata,
                                        isSelfHostedRegistryEnabled,
                                    }
                                )
                            )
                    })
                    .catch(function (error) {
                        Logger.e(error)
                    })

                Logger.d(
                    '**** Captain is initialized and ready to serve you! ****'
                )
            })
            .catch(function (error) {
                Logger.e(error)

                setTimeout(function () {
                    process.exit(0)
                }, 5000)
            })
    }

    getDomainResolveChecker() {
        return this.domainResolveChecker
    }

    performHealthCheck() {
        const self = this
        const captainPublicDomain = `${
            CaptainConstants.configs.captainSubDomain
        }.${self.dataStore.getRootDomain()}`

        function scheduleNextHealthCheck() {
            self.healthCheckUuid = uuid()
            setTimeout(function () {
                self.performHealthCheck()
            }, HEALTH_CHECK_INTERVAL)
        }

        // For debug build, we'll turn off health check
        if (CaptainConstants.isDebug || !self.dataStore.hasCustomDomain()) {
            scheduleNextHealthCheck()
            return
        }

        function checkCaptainHealth(callback: ISuccessCallback) {
            let callbackCalled = false

            setTimeout(function () {
                if (callbackCalled) {
                    return
                }
                callbackCalled = true

                callback(false)
            }, TIMEOUT_HEALTH_CHECK)

            if (CaptainConstants.configs.skipVerifyingDomains) {
                setTimeout(function () {
                    if (callbackCalled) {
                        return
                    }
                    callbackCalled = true
                    callback(true)
                }, 10)
                return
            }

            const url = `http://${captainPublicDomain}${CaptainConstants.healthCheckEndPoint}`

            getText(url)
                .then(function (body) {
                    if (callbackCalled) {
                        return
                    }
                    callbackCalled = true

                    if (!body || body !== self.getHealthCheckUuid()) {
                        callback(false)
                    } else {
                        callback(true)
                    }
                })
                .catch(function () {
                    if (callbackCalled) {
                        return
                    }
                    callbackCalled = true
                    callback(false)
                })
        }

        function checkNginxHealth(callback: ISuccessCallback) {
            let callbackCalled = false

            setTimeout(function () {
                if (callbackCalled) {
                    return
                }
                callbackCalled = true

                callback(false)
            }, TIMEOUT_HEALTH_CHECK)

            self.domainResolveChecker
                .verifyCaptainOwnsDomainOrThrow(
                    captainPublicDomain,
                    '-healthcheck'
                )
                .then(function () {
                    if (callbackCalled) {
                        return
                    }
                    callbackCalled = true

                    callback(true)
                })
                .catch(function () {
                    if (callbackCalled) {
                        return
                    }
                    callbackCalled = true

                    callback(false)
                })
        }

        interface IChecks {
            captainHealth: { value: boolean }
            nginxHealth: { value: boolean }
        }

        const checksPerformed = {} as IChecks

        function scheduleIfNecessary() {
            if (
                !checksPerformed.captainHealth ||
                !checksPerformed.nginxHealth
            ) {
                return
            }

            let hasFailedCheck = false

            if (!checksPerformed.captainHealth.value) {
                Logger.w(
                    `Captain health check failed: #${self.consecutiveHealthCheckFailCount} at ${captainPublicDomain}`
                )
                hasFailedCheck = true
            }

            if (!checksPerformed.nginxHealth.value) {
                Logger.w(
                    `NGINX health check failed: #${self.consecutiveHealthCheckFailCount}`
                )
                hasFailedCheck = true
            }

            if (hasFailedCheck) {
                self.consecutiveHealthCheckFailCount =
                    self.consecutiveHealthCheckFailCount + 1
            } else {
                self.consecutiveHealthCheckFailCount = 0
            }

            scheduleNextHealthCheck()

            if (self.consecutiveHealthCheckFailCount > MAX_FAIL_ALLOWED) {
                process.exit(1)
            }
        }

        checkCaptainHealth(function (success) {
            checksPerformed.captainHealth = {
                value: success,
            }
            scheduleIfNecessary()
        })

        checkNginxHealth(function (success) {
            checksPerformed.nginxHealth = {
                value: success,
            }
            scheduleIfNecessary()
        })
    }

    getHealthCheckUuid() {
        return this.healthCheckUuid
    }

    getBackupManager() {
        return this.backupManager
    }

    getCertbotManager() {
        return this.certbotManager
    }

    getDiskCleanupManager() {
        return this.diskCleanupManager
    }

    isInitialized() {
        return (
            this.inited &&
            !this.waitUntilRestarted &&
            !this.backupManager.isRunning()
        )
    }

    ensureAllAppsInited() {
        const self = this
        return Promise.resolve() //
            .then(function () {
                return self.dataStore.getAppsDataStore().getAppDefinitions()
            })
            .then(function (apps) {
                const promises: (() => Promise<void>)[] = []
                const serviceManager = ServiceManager.get(
                    self.dataStore.getNameSpace(),
                    Authenticator.getAuthenticator(
                        self.dataStore.getNameSpace()
                    ),
                    self.dataStore,
                    self.dockerApi,
                    CaptainManager.get().getLoadBalanceManager(),
                    EventLoggerFactory.get(
                        new ProManager(
                            self.dataStore.getProDataStore(),
                            FeatureFlags.get(self.dataStore)
                        )
                    ).getLogger(),
                    CaptainManager.get().getDomainResolveChecker()
                )
                Object.keys(apps).forEach((appName) => {
                    promises.push(function () {
                        return Promise.resolve() //
                            .then(function () {
                                return serviceManager.ensureServiceInitedAndUpdated(
                                    appName
                                )
                            })
                            .then(function () {
                                Logger.d(
                                    `Waiting 5 second for the service to settle... ${appName}`
                                )
                                return Utils.getDelayedPromise(5000)
                            })
                    })
                })

                return Utils.runPromises(promises)
            })
    }

    getMyNodeId() {
        if (!this.myNodeId) {
            const msg = 'myNodeId is not set yet!!'
            Logger.e(msg)
            throw new Error(msg)
        }

        return this.myNodeId
    }

    getCaptainSalt() {
        if (!this.captainSalt) {
            const msg = 'Captain Salt is not set yet!!'
            Logger.e(msg)
            throw new Error(msg)
        }

        return this.captainSalt
    }

    updateNetDataInfo(netDataInfo: NetDataInfo) {
        const self = this
        const dockerApi = this.dockerApi

        return Promise.resolve()
            .then(function () {
                return dockerApi.ensureContainerStoppedAndRemoved(
                    CaptainConstants.netDataContainerName,
                    CaptainConstants.captainNetworkName
                )
            })
            .then(function () {
                if (netDataInfo.isEnabled) {
                    const vols = [
                        {
                            hostPath: '/proc',
                            containerPath: '/host/proc',
                            mode: 'ro',
                        },
                        {
                            hostPath: '/sys',
                            containerPath: '/host/sys',
                            mode: 'ro',
                        },
                        {
                            hostPath: '/var/run/docker.sock',
                            containerPath: '/var/run/docker.sock',
                        },
                    ]

                    const envVars = []

                    if (netDataInfo.data.smtp) {
                        envVars.push({
                            key: 'SMTP_FROM',
                            value: netDataInfo.data.smtp.username,
                        })
                        envVars.push({
                            key: 'SSMTP_TO',
                            value: netDataInfo.data.smtp.to,
                        })
                        envVars.push({
                            key: 'SSMTP_HOSTNAME',
                            value: netDataInfo.data.smtp.hostname,
                        })

                        envVars.push({
                            key: 'SSMTP_SERVER',
                            value: netDataInfo.data.smtp.server,
                        })

                        envVars.push({
                            key: 'SSMTP_PORT',
                            value: netDataInfo.data.smtp.port,
                        })

                        envVars.push({
                            key: 'SSMTP_TLS',
                            value: netDataInfo.data.smtp.allowNonTls
                                ? 'off'
                                : 'on',
                        })

                        envVars.push({
                            key: 'SSMTP_USER',
                            value: netDataInfo.data.smtp.username,
                        })

                        envVars.push({
                            key: 'SSMTP_PASS',
                            value: netDataInfo.data.smtp.password,
                        })

                        // See: https://github.com/titpetric/netdata#changelog
                        const otherEnvVars: any[] = []
                        envVars.forEach((e) => {
                            otherEnvVars.push({
                                // change SSMTP to SMTP
                                key: e.key.replace('SSMTP_', 'SMTP_'),
                                value: e.value,
                            })
                        })
                        envVars.push(...otherEnvVars)

                        envVars.push({
                            key: 'SMTP_STARTTLS',
                            value: netDataInfo.data.smtp.allowNonTls
                                ? ''
                                : 'on',
                        })
                    }

                    if (netDataInfo.data.slack) {
                        envVars.push({
                            key: 'SLACK_WEBHOOK_URL',
                            value: netDataInfo.data.slack.hook,
                        })
                        envVars.push({
                            key: 'SLACK_CHANNEL',
                            value: netDataInfo.data.slack.channel,
                        })
                    }

                    if (netDataInfo.data.telegram) {
                        envVars.push({
                            key: 'TELEGRAM_BOT_TOKEN',
                            value: netDataInfo.data.telegram.botToken,
                        })
                        envVars.push({
                            key: 'TELEGRAM_CHAT_ID',
                            value: netDataInfo.data.telegram.chatId,
                        })
                    }

                    if (netDataInfo.data.pushBullet) {
                        envVars.push({
                            key: 'PUSHBULLET_ACCESS_TOKEN',
                            value: netDataInfo.data.pushBullet.apiToken,
                        })
                        envVars.push({
                            key: 'PUSHBULLET_DEFAULT_EMAIL',
                            value: netDataInfo.data.pushBullet.fallbackEmail,
                        })
                    }

                    return dockerApi.createStickyContainer(
                        CaptainConstants.netDataContainerName,
                        CaptainConstants.configs.netDataImageName,
                        vols,
                        CaptainConstants.captainNetworkName,
                        envVars,
                        ['SYS_PTRACE'],
                        ['apparmor:unconfined'],
                        undefined
                    )
                }

                // Just removing the old container. No need to create a new one.
                return true
            })
            .then(function () {
                return self.dataStore.setNetDataInfo(netDataInfo)
            })
    }

    updateGoAccessInfo(goAccessInfo: GoAccessInfo) {
        const self = this
        const dockerApi = this.dockerApi
        const enabled = goAccessInfo.isEnabled

        // Validate cron schedules
        if (!Utils.validateCron(goAccessInfo.data.rotationFrequencyCron)) {
            throw ApiStatusCodes.createError(
                ApiStatusCodes.ILLEGAL_PARAMETER,
                'Invalid cron schedule'
            )
        }

        const crontabFilePath = `${
            CaptainConstants.goaccessConfigPathBase
        }/crontab.txt`

        return Promise.resolve()
            .then(function () {
                return self.dataStore.setGoAccessInfo(goAccessInfo)
            })
            .then(function () {
                const cronFile = [
                    `${goAccessInfo.data.rotationFrequencyCron} /processLogs.sh`,
                ].join('\n')

                return fs.outputFile(crontabFilePath, cronFile)
            })
            .then(function () {
                return dockerApi.ensureContainerStoppedAndRemoved(
                    CaptainConstants.goAccessContainerName,
                    CaptainConstants.captainNetworkName
                )
            })
            .then(function () {
                if (enabled) {
                    return dockerApi.createStickyContainer(
                        CaptainConstants.goAccessContainerName,
                        CaptainConstants.configs.goAccessImageName,
                        [
                            {
                                hostPath:
                                    CaptainConstants.nginxSharedLogsPathOnHost,
                                containerPath:
                                    CaptainConstants.nginxSharedLogsPath,
                                mode: 'rw',
                            },
                            {
                                hostPath: crontabFilePath,
                                containerPath:
                                    CaptainConstants.goAccessCrontabPath,
                                mode: 'ro',
                            },
                        ],
                        CaptainConstants.captainNetworkName,
                        [
                            {
                                key: 'LOG_RETENTION_DAYS',
                                value: (
                                    goAccessInfo.data.logRetentionDays ?? 180
                                ).toString(),
                            },
                            {
                                key: 'ANONYMIZE_IP',
                                value: CaptainConstants.configs.goAccessAnonymizeIP.toString(),
                            },
                        ],
                        [],
                        ['apparmor:unconfined'],
                        undefined
                    )
                }
            })
            .then(function () {
                Logger.d(
                    'Updating Load Balancer - CaptainManager.updateGoAccess'
                )
                return self.loadBalancerManager.rePopulateNginxConfigFile()
            })
    }

    private scheduleDiskUsageChecks() {
        if (this.diskUsageCheckTimer) return

        let checking = false
        this.diskUsageCheckTimer = setInterval(async () => {
            if (checking) return
            checking = true

            try {
                const usage = await this.getDiskUsage()
                const { severity, totalBytes, availableBytes } =
                    usage.nodes[0].disks[0]
                if (severity === 'normal') return

                const observedAt = new Date().toISOString()
                EventLoggerFactory.get(
                    new ProManager(
                        this.dataStore.getProDataStore(),
                        FeatureFlags.get(this.dataStore)
                    )
                )
                    .getLogger()
                    .trackEvent(
                        CapRoverEventFactory.create(
                            CapRoverEventType.LowDiskSpace,
                            {
                                severity,
                                totalBytes,
                                availableBytes,
                                observedAt,
                            }
                        )
                    )
            } catch (error) {
                Logger.e(error, 'Unable to check disk usage for Pro alerts')
            } finally {
                checking = false
            }
        }, DISK_USAGE_CHECK_INTERVAL).unref()
    }

    async getDiskUsage(): Promise<DiskUsageResponse> {
        const nodeId = this.getMyNodeId()
        // This directory is bind-mounted from the host. statfs reports the
        // entire backing filesystem, including space used outside /captain.
        // Separate Docker data or application filesystems are outside coverage.
        const stats = await statfs(CaptainConstants.captainBaseDirectory)
        // Reuse verified host identity for this process so transient Docker API
        // failures do not prevent fresh disk readings after the initial lookup.
        if (this.diskUsageNode?.nodeId !== nodeId) {
            const nodes = await this.getNodesInfo()
            const node = nodes.find((entry) => entry.nodeId === nodeId)
            if (!node || !node.hostname) {
                throw new Error('Cannot identify the node hosting CapRover')
            }
            this.diskUsageNode = { nodeId, hostname: node.hostname }
        }

        const totalBytes = stats.blocks * stats.bsize
        const usedBytes = (stats.blocks - stats.bfree) * stats.bsize
        // Available blocks can be negative when reserved space is consumed.
        const availableBytes = Math.max(0, stats.bavail) * stats.bsize
        if (
            ![totalBytes, usedBytes, availableBytes].every(
                Number.isSafeInteger
            ) ||
            totalBytes <= 0 ||
            stats.bsize <= 0 ||
            usedBytes < 0 ||
            usedBytes > totalBytes ||
            availableBytes > totalBytes - usedBytes
        ) {
            throw new Error('Invalid filesystem capacity statistics')
        }

        // Warn at 85% / 95% unavailable capacity, including reserved blocks.
        const availableRatio = availableBytes / totalBytes
        const severity: DiskUsageSeverity =
            availableRatio <= CRITICAL_AVAILABLE_RATIO
                ? 'critical'
                : availableRatio <= WARNING_AVAILABLE_RATIO
                  ? 'warning'
                  : 'normal'

        return {
            coverage: 'captain-node',
            nodes: [
                {
                    nodeId,
                    hostname: this.diskUsageNode.hostname,
                    disks: [
                        { totalBytes, usedBytes, availableBytes, severity },
                    ],
                },
            ],
        }
    }

    getNodesInfo() {
        const dockerApi = this.dockerApi

        return Promise.resolve()
            .then(function () {
                return dockerApi.getNodesInfo()
            })
            .then(function (data) {
                if (!data || !data.length) {
                    throw ApiStatusCodes.createError(
                        ApiStatusCodes.STATUS_ERROR_GENERIC,
                        'No cluster node was found!'
                    )
                }

                return data
            })
    }

    getLoadBalanceManager() {
        return this.loadBalancerManager
    }

    getDockerRegistry() {
        return this.dockerRegistry
    }

    enableSsl(emailAddress: string) {
        const self = this
        return Promise.resolve()
            .then(function () {
                return self.certbotManager.ensureRegistered(emailAddress)
            })
            .then(function () {
                return self.certbotManager.enableSsl(
                    `${
                        CaptainConstants.configs.captainSubDomain
                    }.${self.dataStore.getRootDomain()}`
                )
            })
            .then(function () {
                return self.dataStore.setUserEmailAddress(emailAddress)
            })
            .then(function () {
                return self.dataStore.setHasRootSsl(true)
            })
            .then(function () {
                Logger.d('Updating Load Balancer - CaptainManager.enableSsl')
                return self.loadBalancerManager.rePopulateNginxConfigFile()
            })
    }

    forceSsl(isEnabled: boolean) {
        const self = this
        return Promise.resolve()
            .then(function () {
                return self.dataStore.getHasRootSsl()
            })
            .then(function (hasRootSsl) {
                if (!hasRootSsl && isEnabled) {
                    throw ApiStatusCodes.createError(
                        ApiStatusCodes.STATUS_ERROR_GENERIC,
                        'You first need to enable SSL on the root domain before forcing it.'
                    )
                }

                return self.dataStore.setForceSsl(isEnabled)
            })
            .then(function () {
                return self.refreshForceSslState()
            })
    }

    refreshForceSslState() {
        const self = this
        return Promise.resolve()
            .then(function () {
                return self.dataStore.getForceSsl()
            })
            .then(function (hasForceSsl) {
                self.hasForceSsl = hasForceSsl
            })
    }

    getForceSslValue() {
        return !!this.hasForceSsl
    }

    getNginxConfig() {
        const self = this
        return Promise.resolve().then(function () {
            return self.dataStore.getNginxConfig()
        })
    }

    setNginxConfig(baseConfig: string, captainConfig: string) {
        const self = this
        let existingConfigs: {
            baseConfig: {
                byDefault: string
                customValue: any
            }
            captainConfig: {
                byDefault: string
                customValue: any
            }
        }
        return Promise.resolve()
            .then(function () {
                return self.dataStore.getNginxConfig()
            })
            .then(function (configs) {
                existingConfigs = configs
                return self.dataStore.setNginxConfig(baseConfig, captainConfig)
            })
            .then(function () {
                return self.loadBalancerManager.rePopulateNginxConfigFile()
            })
            .catch(function (error) {
                if (
                    error &&
                    error.captainErrorType ===
                        ApiStatusCodes.STATUS_ERROR_NGINX_VALIDATION_FAILED
                ) {
                    Logger.d(
                        "Nginx validation failed. Reverting changes in system's nginx configs..."
                    )
                    self.dataStore
                        .setNginxConfig(
                            existingConfigs.baseConfig.customValue,
                            existingConfigs.captainConfig.customValue
                        )

                        .then(function () {
                            return self.loadBalancerManager.rePopulateNginxConfigFile()
                        })
                }
                throw error
            })
    }

    changeCaptainRootDomain(requestedCustomDomain: string, force: boolean) {
        const self = this
        // Some DNS servers do not allow wild cards. Therefore this line may fail.
        // We still allow users to specify the domains in their DNS settings individually
        // SubDomains that need to be added are "captain." "registry." "app-name."
        const url = `${uuid()}.${requestedCustomDomain}:${
            CaptainConstants.configs.nginxPortNumber80
        }`

        return self.domainResolveChecker
            .verifyDomainResolvesToDefaultServerOnHost(url)
            .then(function () {
                return self.dataStore.getHasRootSsl()
            })
            .then(function (hasRootSsl) {
                if (
                    !force &&
                    hasRootSsl &&
                    self.dataStore.getRootDomain() !== requestedCustomDomain
                ) {
                    throw ApiStatusCodes.createError(
                        ApiStatusCodes.STATUS_ERROR_GENERIC,
                        'SSL is enabled for root. You can still force change the root domain, but read docs for consequences!'
                    )
                }

                if (force) {
                    return self
                        .forceSsl(false)
                        .then(function () {
                            return self.dataStore.setHasRootSsl(false)
                        })
                        .then(function () {
                            return self.dataStore
                                .getAppsDataStore()
                                .ensureAllAppsSubDomainSslDisabled()
                        })
                }
            })
            .then(function () {
                return self.dataStore
                    .getRegistriesDataStore()
                    .getAllRegistries()
            })
            .then(function (registries) {
                let localRegistry: IRegistryInfo | undefined = undefined

                for (let idx = 0; idx < registries.length; idx++) {
                    const element = registries[idx]
                    if (element.registryType === IRegistryTypes.LOCAL_REG) {
                        localRegistry = element
                    }
                }

                if (localRegistry) {
                    throw ApiStatusCodes.createError(
                        ApiStatusCodes.ILLEGAL_OPERATION,
                        'Delete your self-hosted Docker registry before changing the domain.'
                    )
                }

                return Promise.resolve(true)
            })
            .then(function () {
                return self.dataStore.setCustomDomain(requestedCustomDomain)
            })
            .then(function () {
                Logger.d(
                    'Updating Load Balancer - CaptainManager.changeCaptainRootDomain'
                )
                return self.loadBalancerManager.rePopulateNginxConfigFile()
            })
    }

    resetSelf() {
        const self = this
        Logger.d('Captain is resetting itself!')
        self.waitUntilRestarted = true
        return new Promise<void>(function (resolve, reject) {
            setTimeout(function () {
                return self.dockerApi.updateService(
                    CaptainConstants.captainServiceName,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined
                )
            }, 2000)
        })
    }

    private static captainManagerInstance: CaptainManager | undefined

    static get(): CaptainManager {
        if (!CaptainManager.captainManagerInstance) {
            CaptainManager.captainManagerInstance = new CaptainManager()
        }
        return CaptainManager.captainManagerInstance
    }
}

export default CaptainManager

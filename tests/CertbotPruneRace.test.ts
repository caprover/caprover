import fs = require('fs-extra')
import Modem = require('docker-modem')
import DockerApi from '../src/docker/DockerApi'
import CertbotManager from '../src/user/system/CertbotManager'
import CaptainConstants from '../src/utils/CaptainConstants'

describe('container prune age filter and captain-certbot stop policy', () => {
    afterEach(() => {
        jest.restoreAllMocks()
        jest.useRealTimers()
    })

    test('pruneContainers scopes container pruning with until=5m and encodes via docker-modem', async () => {
        const dockerApi = new DockerApi({} as any)
        const pruneContainers = jest.fn().mockResolvedValue({
            ContainersDeleted: [],
            SpaceReclaimed: 0,
        })
        ;(dockerApi as any).dockerode = {
            pruneContainers,
        }

        await dockerApi.pruneContainers()

        expect(pruneContainers).toHaveBeenCalledWith({
            filters: {
                until: ['5m'],
            },
        })

        const query = (new Modem() as any).buildQuerystring(
            pruneContainers.mock.calls[0][0]
        )
        expect(query).toBe('filters=%7B%22until%22%3A%5B%225m%22%5D%7D')
    })

    test('updateService delayed prune triggers pruneContainers with until=5m', async () => {
        jest.useFakeTimers()

        const dockerApi = new DockerApi({} as any)
        const pruneContainers = jest.fn().mockResolvedValue({
            ContainersDeleted: [],
            SpaceReclaimed: 0,
        })
        const service = {
            inspect: jest.fn().mockResolvedValue({
                Version: { Index: 1 },
                Spec: {
                    TaskTemplate: {
                        ContainerSpec: {},
                        Placement: { Constraints: [] },
                    },
                    Mode: { Replicated: { Replicas: 1 } },
                    Labels: {},
                },
            }),
            update: jest.fn().mockResolvedValue({}),
        }
        ;(dockerApi as any).dockerode = {
            getService: jest.fn().mockReturnValue(service),
            pruneContainers,
        }

        await dockerApi.updateService(
            'test-service',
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

        expect(pruneContainers).not.toHaveBeenCalled()
        jest.advanceTimersByTime(5000)
        await Promise.resolve()

        expect(pruneContainers).toHaveBeenCalledWith({
            filters: {
                until: ['5m'],
            },
        })
    })

    test('CertbotManager.init configures SIGKILL and 1s StopGracePeriod while preserving mounts and metadata', async () => {
        jest.useFakeTimers()
        jest.spyOn(fs, 'ensureDir').mockResolvedValue(undefined as never)

        const dockerApi = new DockerApi({} as any)
        const update = jest.fn().mockResolvedValue({})
        const service = {
            inspect: jest.fn().mockResolvedValue({
                Version: { Index: 7 },
                Spec: {
                    TaskTemplate: {
                        ContainerSpec: {
                            Image: 'old-image',
                            Labels: { 'custom.label': 'keep' },
                            Env: ['EXISTING_ENV=1'],
                        },
                        Placement: { Constraints: [] },
                    },
                    Mode: { Replicated: { Replicas: 1 } },
                    Labels: {},
                },
            }),
            update,
        }
        ;(dockerApi as any).dockerode = {
            getService: jest.fn().mockReturnValue(service),
            pruneContainers: jest.fn().mockResolvedValue({
                ContainersDeleted: [],
                SpaceReclaimed: 0,
            }),
        }
        jest.spyOn(dockerApi, 'isServiceRunningByName').mockResolvedValue(true)
        jest.spyOn(dockerApi, 'getNodeIdByServiceName').mockResolvedValue(
            'node-1'
        )
        jest.spyOn(dockerApi, 'executeCommand').mockResolvedValue('')

        const certbotManager = new CertbotManager(dockerApi)
        await certbotManager.init('node-1')

        expect(update).toHaveBeenCalledTimes(1)
        const updatedSpec = update.mock.calls[0][0]
        expect(updatedSpec.TaskTemplate.ContainerSpec).toMatchObject({
            Image: CaptainConstants.configs.certbotImageName,
            StopSignal: 'SIGKILL',
            StopGracePeriod: 1000000000,
            Env: ['EXISTING_ENV=1'],
            Labels: expect.objectContaining({
                'custom.label': 'keep',
                randomLabelForceUpdate: expect.any(String),
            }),
            Mounts: [
                {
                    Source: CaptainConstants.letsEncryptEtcPath,
                    Target: '/etc/letsencrypt',
                    Type: 'bind',
                    ReadOnly: false,
                    Consistency: 'default',
                },
                {
                    Source: CaptainConstants.letsEncryptLibPath,
                    Target: '/var/lib/letsencrypt',
                    Type: 'bind',
                    ReadOnly: false,
                    Consistency: 'default',
                },
                {
                    Source:
                        CaptainConstants.captainStaticFilesDir +
                        CaptainConstants.nginxDomainSpecificHtmlDir,
                    Target: '/captain-webroot',
                    Type: 'bind',
                    ReadOnly: false,
                    Consistency: 'default',
                },
            ],
        })
    })
})

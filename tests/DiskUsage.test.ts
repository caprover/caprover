import express = require('express')
import axios, { type AxiosAdapter } from 'axios'
import type { StatsFs } from 'fs'
import fs from 'fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import ApiStatusCodes from '../src/api/ApiStatusCodes'
import ProDataStore from '../src/datastore/ProDataStore'
import type {
    DiskUsageResponse,
    DiskUsageSeverity,
} from '../src/models/DiskUsage'
import type { ServerDockerInfo } from '../src/models/ServerDockerInfo'
import UserRouter from '../src/routes/user/UserRouter'
import Authenticator from '../src/user/Authenticator'
import FeatureFlags from '../src/user/FeatureFlags'
import { EventLoggerFactory } from '../src/user/events/EventLogger'
import { AnalyticsLogger } from '../src/user/events/emitter/AnalyticsLogger'
import { CapRoverEventType } from '../src/user/events/ICapRoverEvent'
import CaptainManager from '../src/user/system/CaptainManager'
import CaptainConstants from '../src/utils/CaptainConstants'
import EnvVars from '../src/utils/EnvVars'
import Logger from '../src/utils/Logger'

function filesystemStats(overrides: Partial<StatsFs> = {}): StatsFs {
    return {
        type: 0,
        bsize: 4096,
        frsize: 4096,
        blocks: 1000,
        bfree: 200,
        bavail: 200,
        files: 1000,
        ffree: 500,
        ...overrides,
    }
}

function dockerNode(
    overrides: Partial<ServerDockerInfo> = {}
): ServerDockerInfo {
    return {
        nodeId: 'captain-node-id',
        hostname: 'captain-host',
        type: 'manager',
        isLeader: false,
        architecture: 'x86_64',
        operatingSystem: 'linux',
        nanoCpu: 1000000000,
        memoryBytes: 1073741824,
        dockerEngineVersion: '28.0.0',
        ip: '127.0.0.1',
        state: 'ready',
        status: 'active',
        ...overrides,
    }
}

const normalUsage: DiskUsageResponse = {
    coverage: 'captain-node',
    nodes: [
        {
            nodeId: 'captain-node-id',
            hostname: 'captain-host',
            disks: [
                {
                    totalBytes: 4096000,
                    usedBytes: 3276800,
                    availableBytes: 819200,
                    severity: 'normal',
                },
            ],
        },
    ],
}

describe('disk usage', () => {
    let manager: CaptainManager
    let readStats: jest.SpiedFunction<typeof fs.statfs>
    let getNodesInfo: jest.SpiedFunction<CaptainManager['getNodesInfo']>

    beforeEach(() => {
        manager = Object.create(CaptainManager.prototype) as CaptainManager
        jest.spyOn(manager, 'getMyNodeId').mockReturnValue('captain-node-id')
        getNodesInfo = jest.spyOn(manager, 'getNodesInfo').mockResolvedValue([
            dockerNode({
                nodeId: 'other-node-id',
                hostname: 'other-host',
                isLeader: true,
            }),
            dockerNode(),
        ])
        readStats = jest
            .spyOn(fs, 'statfs')
            .mockResolvedValue(filesystemStats())
        jest.spyOn(Logger, 'e').mockImplementation()
    })

    afterEach(() => {
        jest.restoreAllMocks()
    })

    test('reads the configured host bind mount and returns only the captain node', async () => {
        jest.replaceProperty(
            CaptainConstants,
            'captainDataDirectory',
            '/custom-captain/data'
        )

        expect(await manager.getDiskUsage()).toEqual(normalUsage)
        expect(readStats).toHaveBeenCalledWith('/custom-captain/data')
    })

    test.each<[number, DiskUsageSeverity]>([
        [151, 'normal'],
        [150, 'warning'],
        [51, 'warning'],
        [50, 'critical'],
        [0, 'critical'],
        [-10, 'critical'],
    ])('classifies %i available blocks as %s', async (bavail, severity) => {
        readStats.mockResolvedValue(filesystemStats({ bavail }))

        const data = await manager.getDiskUsage()
        expect(data.nodes[0].disks[0]).toEqual({
            totalBytes: 4096000,
            usedBytes: 3276800,
            availableBytes: Math.max(0, bavail) * 4096,
            severity,
        })
    })

    test.each<Partial<StatsFs>>([
        { bsize: 4096, blocks: 0, bfree: 0, bavail: 0 },
        { bsize: 4096, blocks: 1000, bfree: 1001, bavail: 100 },
        { bsize: 4096, blocks: 1000, bfree: 200, bavail: 201 },
        { bsize: 4096, blocks: NaN, bfree: 200, bavail: 100 },
    ])('rejects invalid capacity statistics: %j', async (stats) => {
        readStats.mockResolvedValue(filesystemStats(stats))
        await expect(manager.getDiskUsage()).rejects.toThrow(
            'Invalid filesystem capacity statistics'
        )
    })

    test('rejects an unknown hosting node', async () => {
        getNodesInfo.mockResolvedValue([])
        await expect(manager.getDiskUsage()).rejects.toThrow(
            'Cannot identify the node hosting CapRover'
        )
    })

    test('keeps reading fresh capacity during Docker failures after identity is known', async () => {
        await manager.getDiskUsage()
        getNodesInfo.mockRejectedValue(new Error('Docker unavailable'))
        readStats.mockResolvedValue(filesystemStats({ bavail: 50 }))

        const data = await manager.getDiskUsage()
        expect(data.nodes[0]).toMatchObject({
            nodeId: 'captain-node-id',
            hostname: 'captain-host',
            disks: [{ availableBytes: 204800, severity: 'critical' }],
        })
        expect(getNodesInfo).toHaveBeenCalledTimes(1)
        expect(readStats).toHaveBeenCalledTimes(2)
    })

    test('retries identity discovery after an initial Docker failure', async () => {
        getNodesInfo.mockRejectedValueOnce(new Error('Docker unavailable'))
        await expect(manager.getDiskUsage()).rejects.toThrow(
            'Docker unavailable'
        )
        expect(await manager.getDiskUsage()).toEqual(normalUsage)
        expect(getNodesInfo).toHaveBeenCalledTimes(2)
    })

    test('refreshes cached identity when the hosting node changes', async () => {
        await manager.getDiskUsage()
        jest.spyOn(manager, 'getMyNodeId').mockReturnValue('new-node-id')
        getNodesInfo.mockResolvedValue([
            dockerNode({ nodeId: 'new-node-id', hostname: 'new-host' }),
        ])

        const data = await manager.getDiskUsage()
        expect(data.nodes[0]).toMatchObject({
            nodeId: 'new-node-id',
            hostname: 'new-host',
        })
        expect(getNodesInfo).toHaveBeenCalledTimes(2)
    })

    describe('daily Pro alert', () => {
        const day = 24 * 60 * 60 * 1000
        const startup = new Date('2026-01-01T00:00:00.000Z')
        let request: jest.MockedFunction<AxiosAdapter>
        let storedValues: Map<string, unknown>
        let proDataStore: ProDataStore

        beforeEach(() => {
            jest.useFakeTimers({ now: startup })
            jest.replaceProperty(
                EnvVars,
                'CAPROVER_DISABLE_DATASTORE_SHADOW',
                true
            )
            jest.spyOn(EventLoggerFactory, 'get').mockImplementation(
                (proManager) => new EventLoggerFactory(proManager)
            )
            storedValues = new Map<string, unknown>([
                ['pro.installationId', 'installation-id'],
                ['pro.proApiKey', 'api-key'],
                [
                    'pro.proConfigs',
                    {
                        alerts: [
                            {
                                event: 'LowDiskSpace',
                                action: { actionType: 'email' },
                            },
                        ],
                    },
                ],
            ])
            proDataStore = new ProDataStore({
                get: (key) => storedValues.get(key),
                set: jest.fn(),
                delete: jest.fn(),
            })
            jest.spyOn(FeatureFlags, 'get').mockReturnValue(
                Object.create(FeatureFlags.prototype)
            )
            Object.assign(manager, {
                dataStore: { getProDataStore: () => proDataStore },
            })
            // Hold unrelated Docker startup work while the process timer runs.
            jest.spyOn(manager, 'refreshForceSslState').mockImplementation(
                () => new Promise<void>(() => {})
            )
            request = jest.fn<
                ReturnType<AxiosAdapter>,
                Parameters<AxiosAdapter>
            >(async (config) => ({
                config,
                headers: {},
                status: 200,
                statusText: 'OK',
                data: { status: 100, data: {} },
            }))
            jest.replaceProperty(axios.defaults, 'adapter', request)
            manager.initialize()
        })

        afterEach(() => {
            jest.useRealTimers()
        })

        test('starts one timer and samples every 24 hours from startup', async () => {
            manager.initialize()
            await jest.advanceTimersByTimeAsync(day - 1)
            expect(readStats).not.toHaveBeenCalled()
            await jest.advanceTimersByTimeAsync(1)
            expect(readStats).toHaveBeenCalledTimes(1)
            await jest.advanceTimersByTimeAsync(day * 2)
            expect(readStats).toHaveBeenCalledTimes(3)
            expect(request).not.toHaveBeenCalled()
        })

        test.each([
            [151, undefined],
            [150, 'warning'],
            [51, 'warning'],
            [50, 'critical'],
        ])(
            'handles %i available blocks at the dashboard boundaries',
            async (bavail, severity) => {
                readStats.mockResolvedValue(filesystemStats({ bavail }))
                await jest.advanceTimersByTimeAsync(day)

                if (!severity) {
                    expect(request).not.toHaveBeenCalled()
                    return
                }

                expect(request).toHaveBeenCalledTimes(1)
                const [config] = request.mock.calls[0]
                expect(config).toMatchObject({
                    method: 'post',
                    url: expect.stringMatching(/\/api\/v1\/caprover\/event$/),
                })
                expect(config.headers.get('x-api-key')).toBe('api-key')
                expect(config.headers.get('x-installation-id')).toBe(
                    'installation-id'
                )
                expect(JSON.parse(config.data)).toEqual({
                    event: {
                        eventType: 'LowDiskSpace',
                        eventMetadata: {
                            severity,
                            totalBytes: 4096000,
                            availableBytes: bavail * 4096,
                            observedAt: '2026-01-02T00:00:00.000Z',
                        },
                    },
                })
            }
        )

        test.each(['unsubscribed', 'missing alert', 'webhook only'])(
            'keeps monitoring without sending an event when %s',
            async (disabled) => {
                readStats.mockResolvedValue(filesystemStats({ bavail: 50 }))
                if (disabled === 'unsubscribed') {
                    storedValues.delete('pro.proApiKey')
                } else if (disabled === 'missing alert') {
                    storedValues.delete('pro.proConfigs')
                } else {
                    storedValues.set('pro.proConfigs', {
                        alerts: [
                            {
                                event: 'LowDiskSpace',
                                action: { actionType: 'webhook' },
                            },
                        ],
                    })
                }

                await jest.advanceTimersByTimeAsync(day)
                expect(readStats).toHaveBeenCalledTimes(1)
                expect(request).not.toHaveBeenCalled()
            }
        )

        test('excludes low disk events even when anonymous analytics is enabled', () => {
            jest.replaceProperty(EnvVars, 'CAPROVER_DISABLE_ANALYTICS', false)
            const analytics = Object.create(
                AnalyticsLogger.prototype
            ) as AnalyticsLogger
            expect(
                analytics.isEventApplicable({
                    eventType: CapRoverEventType.LowDiskSpace,
                    eventMetadata: {},
                })
            ).toBe(false)
        })

        test('recovers on the next scheduled run after disk and reporting errors', async () => {
            readStats.mockResolvedValue(filesystemStats({ bavail: 50 }))
            readStats.mockRejectedValueOnce(new Error('Disk unavailable'))
            request.mockRejectedValueOnce(new Error('Pro API unavailable'))

            await jest.advanceTimersByTimeAsync(day)
            expect(request).not.toHaveBeenCalled()
            expect(Logger.e).toHaveBeenCalledWith(
                expect.any(Error),
                'Unable to check disk usage for Pro alerts'
            )
            await jest.advanceTimersByTimeAsync(day)
            expect(request).toHaveBeenCalledTimes(1)
            await jest.advanceTimersByTimeAsync(day)
            expect(request).toHaveBeenCalledTimes(2)
        })

        test('handles a failed subscription lookup in the background emitter', async () => {
            readStats.mockResolvedValue(filesystemStats({ bavail: 50 }))
            const error = new Error('Subscription lookup failed')
            jest.spyOn(proDataStore, 'getApiKey').mockRejectedValueOnce(error)

            await jest.advanceTimersByTimeAsync(day)
            expect(request).not.toHaveBeenCalled()
            expect(Logger.e).toHaveBeenCalledWith(error)

            await jest.advanceTimersByTimeAsync(day)
            expect(request).toHaveBeenCalledTimes(1)
        })

        test('skips a scheduled run while disk collection is still pending', async () => {
            let finishReading!: (stats: StatsFs) => void
            readStats.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        finishReading = resolve
                    })
            )

            await jest.advanceTimersByTimeAsync(day * 2)
            expect(readStats).toHaveBeenCalledTimes(1)
            expect(request).not.toHaveBeenCalled()

            finishReading(filesystemStats({ bavail: 50 }))
            await jest.advanceTimersByTimeAsync(day)
            expect(readStats).toHaveBeenCalledTimes(2)
            expect(request).toHaveBeenCalledTimes(1)
        })

        test('keeps the next disk check on schedule while Pro reporting is pending', async () => {
            readStats.mockResolvedValue(filesystemStats({ bavail: 50 }))
            request.mockImplementationOnce(() => new Promise(() => {}))

            await jest.advanceTimersByTimeAsync(day * 2)
            expect(readStats).toHaveBeenCalledTimes(2)
            expect(request).toHaveBeenCalledTimes(2)
        })
    })

    describe('GET /api/v2/user/system/diskusage', () => {
        let server: Server
        let url: string
        let authorized: boolean

        beforeEach(async () => {
            authorized = true
            jest.spyOn(CaptainManager, 'get').mockReturnValue(manager)
            const authenticator = new Authenticator(
                'disk-usage-test',
                CaptainConstants.rootNameSpace
            )
            jest.spyOn(authenticator, 'decodeAuthToken').mockRejectedValue(
                new Error('Missing auth token')
            )
            jest.spyOn(Authenticator, 'getAuthenticator').mockReturnValue(
                authenticator
            )

            const app = express()
            app.use((_req, res, next) => {
                if (authorized) {
                    res.locals.user = {
                        namespace: CaptainConstants.rootNameSpace,
                        initialized: true,
                    }
                }
                next()
            })
            app.use('/api/v2/user', UserRouter)
            server = await new Promise<Server>((resolve) => {
                const listening = app.listen(0, '127.0.0.1', () =>
                    resolve(listening)
                )
            })
            const address = server.address() as AddressInfo
            url = `http://127.0.0.1:${address.port}/api/v2/user/system/diskusage`
        })

        afterEach(async () => {
            await new Promise<void>((resolve, reject) => {
                server.close((error) => (error ? reject(error) : resolve()))
            })
        })

        test('returns the agreed response envelope and ignores caller-supplied paths', async () => {
            const response = await fetch(`${url}?path=/other-disk`)
            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({
                status: ApiStatusCodes.STATUS_OK,
                description: 'Disk usage retrieved',
                data: normalUsage,
            })
            expect(readStats).toHaveBeenCalledWith(
                CaptainConstants.captainDataDirectory
            )
        })

        test.each(['filesystem', 'node discovery'])(
            'returns a generic API error when %s collection fails',
            async (source) => {
                const error = new Error('internal collection details')
                if (source === 'filesystem') {
                    readStats.mockRejectedValue(error)
                } else {
                    getNodesInfo.mockRejectedValue(error)
                }

                const response = await fetch(url)
                expect(response.status).toBe(200)
                expect(await response.json()).toEqual({
                    status: ApiStatusCodes.STATUS_ERROR_GENERIC,
                    description: 'Unable to retrieve disk usage',
                    data: {},
                })
                expect(Logger.e).toHaveBeenCalledWith(
                    error,
                    'Unable to retrieve disk usage'
                )
            }
        )

        test('requires authentication before collecting disk usage', async () => {
            authorized = false
            const response = await fetch(url)
            expect(await response.json()).toMatchObject({
                status: ApiStatusCodes.STATUS_ERROR_NOT_AUTHORIZED,
            })
            expect(readStats).not.toHaveBeenCalled()
            expect(getNodesInfo).not.toHaveBeenCalled()
        })
    })
})

import ApiStatusCodes from '../src/api/ApiStatusCodes'
import AppsDataStore from '../src/datastore/AppsDataStore'
import type { StoreOperations } from '../src/datastore/ShadowConfigStore'
import ServiceManager from '../src/user/ServiceManager'

function createInMemoryStore(
    initialAppDefinitions: Record<string, any> = {}
): StoreOperations {
    const state: Record<string, any> = {
        appDefinitions: JSON.parse(JSON.stringify(initialAppDefinitions)),
    }

    return {
        get: jest.fn((key: string) => {
            return key
                .split('.')
                .reduce<any>(
                    (acc, part) =>
                        acc && typeof acc === 'object' ? acc[part] : undefined,
                    state
                )
        }),
        set: jest.fn((key: string | Record<string, any>, value?: any) => {
            if (typeof key !== 'string') {
                Object.assign(state, key)
                return
            }
            const parts = key.split('.')
            let curr = state
            for (let i = 0; i < parts.length - 1; i++) {
                if (!curr[parts[i]] || typeof curr[parts[i]] !== 'object') {
                    curr[parts[i]] = {}
                }
                curr = curr[parts[i]]
            }
            curr[parts[parts.length - 1]] = value
        }),
        delete: jest.fn((key: string) => {
            const parts = key.split('.')
            let curr = state
            for (let i = 0; i < parts.length - 1; i++) {
                if (!curr[parts[i]] || typeof curr[parts[i]] !== 'object') {
                    return
                }
                curr = curr[parts[i]]
            }
            delete curr[parts[parts.length - 1]]
        }),
    }
}

function createServiceManagerForRename(appsDataStore: AppsDataStore) {
    const serviceManager = Object.create(
        ServiceManager.prototype
    ) as ServiceManager
    ;(serviceManager as any).dataStore = {
        getAppsDataStore: () => appsDataStore,
    }
    ;(serviceManager as any).dockerApi = {
        isServiceRunningByName: jest.fn().mockResolvedValue(true),
        removeServiceByName: jest.fn().mockResolvedValue(undefined),
    }
    ;(serviceManager as any).authenticator = {}
    ;(serviceManager as any).ensureNotBuilding = jest
        .fn()
        .mockResolvedValue(undefined)
    ;(serviceManager as any).ensureServiceInitedAndUpdated = jest
        .fn()
        .mockResolvedValue(undefined)
    ;(serviceManager as any).enableSslForApp = jest
        .fn()
        .mockResolvedValue(undefined)
    return serviceManager
}

describe('app image repository reuse protection', () => {
    test('rejects registering an app when another app still references its local built image repository', async () => {
        const store = createInMemoryStore({
            'app-2': {
                deployedVersion: 1,
                versions: [
                    {
                        version: 1,
                        deployedImageName: 'img-captain-app-1:1',
                        timeStamp: '2026-01-01T00:00:00.000Z',
                    },
                ],
            },
        })
        const appsDataStore = new AppsDataStore(store, 'captain')

        await expect(
            appsDataStore.registerAppDefinition('app-1', undefined, false)
        ).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.STATUS_ERROR_ALREADY_EXIST,
        })
    })

    test('rejects registering an app when another app references a registry-prefixed, digest-qualified, or historical image', async () => {
        const cases = [
            'registry.example.com:996/captain/img-captain-app-1:2',
            'registry.example.com:5000/captain/img-captain-app-1:2@sha256:deadbeef',
        ]

        for (const deployedImageName of cases) {
            const store = createInMemoryStore({
                'app-2': {
                    deployedVersion: 2,
                    versions: [
                        {
                            version: 1,
                            deployedImageName,
                            timeStamp: '2026-01-01T00:00:00.000Z',
                        },
                        {
                            version: 2,
                            deployedImageName: 'nginx:latest',
                            timeStamp: '2026-01-02T00:00:00.000Z',
                        },
                    ],
                },
            })
            const appsDataStore = new AppsDataStore(store, 'captain')

            await expect(
                appsDataStore.registerAppDefinition('app-1', undefined, false)
            ).rejects.toMatchObject({
                captainErrorType: ApiStatusCodes.STATUS_ERROR_ALREADY_EXIST,
            })
        }
    })

    test('rejects One-Click name checks and renaming another app into a referenced image repository', async () => {
        const store = createInMemoryStore({
            'app-2': {
                deployedVersion: 1,
                versions: [
                    {
                        version: 1,
                        deployedImageName: 'img-captain-app-1:1',
                        timeStamp: '2026-01-01T00:00:00.000Z',
                    },
                ],
            },
            'app-3': {
                deployedVersion: 1,
                versions: [
                    {
                        version: 1,
                        deployedImageName: 'img-captain-app-3:1',
                        timeStamp: '2026-01-01T00:00:00.000Z',
                    },
                ],
            },
        })
        const appsDataStore = new AppsDataStore(store, 'captain')
        const serviceManager = createServiceManagerForRename(appsDataStore)

        expect(() => appsDataStore.nameAllowedOrThrow('app-1')).toThrow(
            expect.objectContaining({
                captainErrorType: ApiStatusCodes.STATUS_ERROR_ALREADY_EXIST,
            })
        )

        await expect(
            appsDataStore.renameApp({} as any, 'app-3', 'app-1')
        ).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.STATUS_ERROR_ALREADY_EXIST,
        })

        await expect(
            serviceManager.renameApp('app-3', 'app-1')
        ).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.STATUS_ERROR_ALREADY_EXIST,
        })
    })

    test('allows renaming an app back to its original name when it is the sole referencing app', async () => {
        const store = createInMemoryStore({
            'app-2': {
                deployedVersion: 1,
                hasDefaultSubDomainSsl: false,
                versions: [
                    {
                        version: 1,
                        deployedImageName: 'img-captain-app-1:1',
                        timeStamp: '2026-01-01T00:00:00.000Z',
                    },
                ],
            },
        })
        const appsDataStore = new AppsDataStore(store, 'captain')
        const serviceManager = createServiceManagerForRename(appsDataStore)

        await expect(
            appsDataStore.renameApp({} as any, 'app-2', 'app-1')
        ).resolves.toBeUndefined()

        expect(store.get('appDefinitions.app-1')).toBeDefined()
        expect(store.get('appDefinitions.app-2')).toBeUndefined()

        store.set('appDefinitions.app-2', store.get('appDefinitions.app-1'))
        store.delete('appDefinitions.app-1')

        await expect(
            serviceManager.renameApp('app-2', 'app-1')
        ).resolves.toBeUndefined()

        expect(store.get('appDefinitions.app-1')).toBeDefined()
        expect(store.get('appDefinitions.app-2')).toBeUndefined()
    }, 10000)

    test('allows external images, prefix-similar repository names, and deleted apps', async () => {
        const store = createInMemoryStore({
            'app-2': {
                deployedVersion: 1,
                versions: [
                    {
                        version: 1,
                        deployedImageName:
                            'caprover/caprover-placeholder-app:latest',
                        timeStamp: '2026-01-01T00:00:00.000Z',
                    },
                    {
                        version: 2,
                        deployedImageName: 'img-captain-app-10:1',
                        timeStamp: '2026-01-02T00:00:00.000Z',
                    },
                ],
            },
        })
        const appsDataStore = new AppsDataStore(store, 'captain')

        await expect(
            appsDataStore.registerAppDefinition('app-1', undefined, false)
        ).resolves.toBeUndefined()

        store.set('appDefinitions.app-3', {
            deployedVersion: 1,
            versions: [
                {
                    version: 1,
                    deployedImageName: 'img-captain-temp-app:1',
                    timeStamp: '2026-01-01T00:00:00.000Z',
                },
            ],
        })
        await expect(
            appsDataStore.registerAppDefinition('temp-app', undefined, false)
        ).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.STATUS_ERROR_ALREADY_EXIST,
        })

        await appsDataStore.deleteAppDefinition('app-3')

        await expect(
            appsDataStore.registerAppDefinition('temp-app', undefined, false)
        ).resolves.toBeUndefined()
    }, 10000)

    test('scopes repository checks to the configured namespace', async () => {
        const store = createInMemoryStore({
            'app-2': {
                deployedVersion: 1,
                versions: [
                    {
                        version: 1,
                        deployedImageName: 'img-customns-app-1:1',
                        timeStamp: '2026-01-01T00:00:00.000Z',
                    },
                ],
            },
        })
        const customNsStore = new AppsDataStore(store, 'customns')
        const captainNsStore = new AppsDataStore(store, 'captain')

        await expect(
            customNsStore.registerAppDefinition('app-1', undefined, false)
        ).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.STATUS_ERROR_ALREADY_EXIST,
        })

        await expect(
            captainNsStore.registerAppDefinition('app-1', undefined, false)
        ).resolves.toBeUndefined()
    })
})

import DockerApi from '../src/docker/DockerApi'
import ServiceManager from '../src/user/ServiceManager'

describe('service mode override', () => {
    test('createServiceOnNodeId sets Mode when serviceMode is provided and omits it otherwise', async () => {
        const dockerApi = new DockerApi({} as any)
        const createService = jest.fn().mockResolvedValue({})
        ;(dockerApi as any).dockerode = { createService }

        await dockerApi.createServiceOnNodeId(
            'caprover/captain-placeholder-app:latest',
            'srv-captain--global-app',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { Global: {} }
        )

        expect(createService).toHaveBeenLastCalledWith(
            expect.objectContaining({
                Mode: { Global: {} },
            })
        )

        await dockerApi.createServiceOnNodeId(
            'caprover/captain-placeholder-app:latest',
            'srv-captain--default-app',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined
        )

        expect(createService.mock.calls[1][0].Mode).toBeUndefined()

        await dockerApi.createServiceOnNodeId(
            'caprover/captain-placeholder-app:latest',
            'srv-captain--empty-mode-app',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            {}
        )

        expect(createService.mock.calls[2][0].Mode).toBeUndefined()
    })

    test('updateService replaces Replicated mode with Global when Replicated is null in override', async () => {
        jest.useFakeTimers()

        const dockerApi = new DockerApi({} as any)
        const update = jest.fn().mockResolvedValue({})
        const service = {
            inspect: jest.fn().mockResolvedValue({
                Version: { Index: 1 },
                Spec: {
                    TaskTemplate: {
                        ContainerSpec: {},
                        Placement: { Constraints: [] },
                    },
                    EndpointSpec: { Ports: [] },
                    Mode: { Replicated: { Replicas: 1 } },
                    Labels: {},
                },
            }),
            update,
        }
        ;(dockerApi as any).dockerode = {
            getService: jest.fn().mockReturnValue(service),
        }
        jest.spyOn(dockerApi, 'pruneContainers').mockResolvedValue(undefined)

        await dockerApi.updateService(
            'srv-captain--global-app',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            1,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { Mode: { Replicated: null, Global: {} } },
            undefined
        )

        expect(update).toHaveBeenCalledWith(
            expect.objectContaining({
                Mode: { Global: {} },
            })
        )
        expect(update.mock.calls[0][0].Mode.Replicated).toBeUndefined()

        jest.runOnlyPendingTimers()
        jest.useRealTimers()
    })

    test('updateService does not inject Replicated when inspected service is already Global', async () => {
        jest.useFakeTimers()

        const dockerApi = new DockerApi({} as any)
        const update = jest.fn().mockResolvedValue({})
        const service = {
            inspect: jest.fn().mockResolvedValue({
                Version: { Index: 2 },
                Spec: {
                    TaskTemplate: {
                        ContainerSpec: {},
                        Placement: { Constraints: [] },
                    },
                    EndpointSpec: { Ports: [] },
                    Mode: { Global: {} },
                    Labels: {},
                },
            }),
            update,
        }
        ;(dockerApi as any).dockerode = {
            getService: jest.fn().mockReturnValue(service),
        }
        jest.spyOn(dockerApi, 'pruneContainers').mockResolvedValue(undefined)

        await dockerApi.updateService(
            'srv-captain--global-app',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            2,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined
        )

        expect(update.mock.calls[0][0].Mode).toEqual({ Global: {} })

        jest.runOnlyPendingTimers()
        jest.useRealTimers()
    })

    test('ensureServiceInitedAndUpdated passes cleaned Mode to createServiceOnNodeId on initial creation', async () => {
        jest.useFakeTimers()

        const buildManager = (serviceUpdateOverride: string | undefined) => {
            const appsDataStore = {
                getAppDefinition: jest.fn().mockResolvedValue({
                    isLegacyAppName: false,
                    deployedVersion: 1,
                    versions: [
                        {
                            version: 1,
                            deployedImageName: 'img-captain-app:1',
                        },
                    ],
                    volumes: [],
                    networks: ['captain-overlay-network'],
                    envVars: [],
                    instanceCount: 1,
                    nodeId: '',
                    ports: [],
                    serviceUpdateOverride,
                }),
                getServiceName: jest
                    .fn()
                    .mockReturnValue('srv-captain--global-app'),
            }

            const dockerApi = {
                isServiceRunningByName: jest.fn().mockResolvedValue(false),
                createServiceOnNodeId: jest.fn().mockResolvedValue({}),
                updateService: jest.fn().mockResolvedValue({}),
            }

            const loadBalancerManager = {
                rePopulateNginxConfigFile: jest
                    .fn()
                    .mockResolvedValue(undefined),
            }

            const manager = new ServiceManager(
                {
                    getNameSpace: () => 'captain',
                    getAppsDataStore: () => appsDataStore,
                    getRegistriesDataStore: () => ({}),
                } as any,
                {} as any,
                dockerApi as any,
                loadBalancerManager as any,
                { trackEvent: jest.fn() } as any,
                {} as any
            )
            ;(manager as any).dockerRegistryHelper = {
                getDockerAuthObjectForImageName: jest
                    .fn()
                    .mockResolvedValue(undefined),
            }

            return { manager, dockerApi }
        }

        const withOverride = buildManager(
            'Mode:\n  Replicated: null\n  Global: {}\n'
        )
        const overridePromise =
            withOverride.manager.ensureServiceInitedAndUpdated('global-app')
        await jest.advanceTimersByTimeAsync(2000)
        await overridePromise

        expect(
            withOverride.dockerApi.createServiceOnNodeId
        ).toHaveBeenCalledWith(
            expect.any(String),
            'srv-captain--global-app',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { Global: {} }
        )

        const withoutOverride = buildManager(undefined)
        const plainPromise =
            withoutOverride.manager.ensureServiceInitedAndUpdated('plain-app')
        await jest.advanceTimersByTimeAsync(2000)
        await plainPromise

        expect(
            withoutOverride.dockerApi.createServiceOnNodeId
        ).toHaveBeenCalledWith(
            expect.any(String),
            'srv-captain--global-app',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined
        )

        jest.useRealTimers()
    })
})

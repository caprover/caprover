import Modem = require('docker-modem')
import DockerApi from '../src/docker/DockerApi'

describe('DockerApi container pruning age filter', () => {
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
})

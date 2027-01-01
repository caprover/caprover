import DockerRegistryHelper from '../src/user/DockerRegistryHelper'

describe('DockerRegistryHelper.getDockerAuthObjectForImageName', () => {
    const helper: DockerRegistryHelper = Object.create(
        DockerRegistryHelper.prototype
    )
    helper.getAllRegistries = async () => [
        {
            id: 'hub',
            registryType: 'REMOTE_REG',
            registryDomain: 'docker.io',
            registryImagePrefix: '',
            registryUser: 'hub-user',
            registryPassword: 'hub-password',
        },
        {
            id: 'local',
            registryType: 'LOCAL_REG',
            registryDomain: 'registry:5000',
            registryImagePrefix: '',
            registryUser: 'local-user',
            registryPassword: 'local-password',
        },
    ]

    test.each(['nginx:latest', 'my-team/app:v1', 'index.docker.io/team/app'])(
        'uses Docker Hub for %s',
        async (image) => {
            const auth = await helper.getDockerAuthObjectForImageName(image)
            expect(auth?.serveraddress).toBe('docker.io')
        }
    )

    test.each([
        'registry.example.com/app',
        'registry:5001/app',
        'localhost/app',
        'REGISTRY/app',
    ])('finds no configured registry for %s', async (image) => {
        const auth = await helper.getDockerAuthObjectForImageName(image)
        expect(auth).toBeUndefined()
    })

    test('matches a configured registry by host and port', async () => {
        const auth =
            await helper.getDockerAuthObjectForImageName('registry:5000/app')
        expect(auth?.serveraddress).toBe('registry:5000')
    })
})

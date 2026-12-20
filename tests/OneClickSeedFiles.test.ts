jest.mock('../src/docker/DockerApi', () => ({ get: jest.fn() }))
import DockerApi from '../src/docker/DockerApi'
import { IOneClickSeedFile } from '../src/models/IOneClickAppModels'
import OneClickAppDeploymentHelper, {
    buildSeedFilesContainerCommand,
} from '../src/user/oneclick/OneClickAppDeploymentHelper'

const files: IOneClickSeedFile[] = [
    {
        path: 'config/app.conf',
        content: 'app="$$cap_appname"\nline $two `tick` ; exit 1',
    },
    { path: 'init.sql', content: '', mode: '0600', uid: 1000, gid: '1000' },
]

describe('volume seed files command', () => {
    test('writes without clobbering and applies mode, uid and gid', () => {
        expect(buildSeedFilesContainerCommand('/data', files)).toEqual({
            command: [
                'sh',
                '-c',
                [
                    // Paths and contents travel as env vars, so they need no shell escaping.
                    'f="$CAP_SEED_PATH_0"; mkdir -p "$(dirname "$f")"',
                    '[ -e "$f" ] || { printf \'%s\' "$CAP_SEED_FILE_0" > "$f"; }',
                    'f="$CAP_SEED_PATH_1"; mkdir -p "$(dirname "$f")"',
                    '[ -e "$f" ] || { printf \'%s\' "$CAP_SEED_FILE_1" > "$f"; chmod 0600 "$f"; chown 1000:1000 "$f"; }',
                ].join('\n'),
            ],
            env: [
                { key: 'CAP_SEED_PATH_0', value: '/data/config/app.conf' },
                {
                    key: 'CAP_SEED_FILE_0',
                    value: 'app="$$cap_appname"\nline $two `tick` ; exit 1',
                },
                { key: 'CAP_SEED_PATH_1', value: '/data/init.sql' },
                { key: 'CAP_SEED_FILE_1', value: '' },
            ],
        })
    })

    test('seeds named volumes with the app image before deployment', async () => {
        const createContainer = jest.fn().mockResolvedValue(undefined)
        ;(DockerApi.get as jest.Mock).mockReturnValue({ createContainer })
        const appsDataStore = {
            getAppDefinitions: () => ({ app: {} }),
            getVolumeName: jest.fn(
                (volumeName: string, isLegacy: boolean) =>
                    `${isLegacy ? 'captain--' : ''}${volumeName}`
            ),
        }
        const helper = new OneClickAppDeploymentHelper(
            {
                getAppsDataStore: () => appsDataStore,
                getDefaultAppNginxConfig: () => '',
                getRootDomain: () => 'example.test',
            } as any,
            { isAppBuilding: () => false } as any
        )
        await helper.createSeedFilesPromise('app', {
            image: 'app:1',
            volumes: [
                {
                    type: 'volume',
                    source: 'data',
                    target: '/data',
                    seedFiles: files,
                },
                { type: 'volume', source: 'empty', target: '/empty' },
            ],
        })

        expect(createContainer).toHaveBeenCalledTimes(1)
        const params = createContainer.mock.calls[0][0]
        expect(params).toMatchObject({
            imageName: 'app:1',
            command: buildSeedFilesContainerCommand('/data', files).command,
            volumes: [{ volumeName: 'data', containerPath: '/data' }],
            sticky: false,
            wait: true,
        })
        expect(appsDataStore.getVolumeName).toHaveBeenCalledWith('data', false)
    })

    test('does nothing for volumes without seed files', async () => {
        const createContainer = jest.fn()
        ;(DockerApi.get as jest.Mock).mockReturnValue({ createContainer })
        const helper = new OneClickAppDeploymentHelper(
            {
                getAppsDataStore: () => ({}),
            } as any,
            {} as any
        )
        await helper.createSeedFilesPromise('app', {
            image: 'app:1',
            volumes: ['data:/data'],
        })
        expect(createContainer).not.toHaveBeenCalled()
    })

    test('rejects seed files when the service has no image', async () => {
        const helper = new OneClickAppDeploymentHelper(
            {
                getAppsDataStore: () => ({}),
            } as any,
            {} as any
        )
        await expect(
            helper.createSeedFilesPromise('app', {
                volumes: [
                    {
                        type: 'volume',
                        source: 'data',
                        target: '/data',
                        seedFiles: files,
                    },
                ],
            })
        ).rejects.toThrow('services.app.image')
    })
})

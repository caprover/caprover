import express = require('express')
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import tar = require('tar')
import ApiStatusCodes from '../src/api/ApiStatusCodes'
import DataStore from '../src/datastore/DataStore'
import DataStoreProvider from '../src/datastore/DataStoreProvider'
import DockerApi from '../src/docker/DockerApi'
import { ICaptainDefinition } from '../src/models/ICaptainDefinition'
import UserRouter from '../src/routes/user/UserRouter'
import Authenticator from '../src/user/Authenticator'
import { EventLogger } from '../src/user/events/EventLogger'
import OneClickAppDeploymentHelper from '../src/user/oneclick/OneClickAppDeploymentHelper'
import ServiceManager from '../src/user/ServiceManager'
import CaptainManager from '../src/user/system/CaptainManager'
import { UserManagerProvider } from '../src/user/UserManagerProvider'
import CaptainConstants from '../src/utils/CaptainConstants'
import GitHelper from '../src/utils/GitHelper'
import Logger from '../src/utils/Logger'

describe('registry credentials on Dockerfile builds', () => {
    const namespace = CaptainConstants.rootNameSpace
    const appHeaders = { 'x-captain-app-token': 'app-token' }
    const definition = { schemaVersion: 2, dockerfileLines: ['FROM scratch'] }
    const registry = {
        id: 'default',
        registryType: 'REMOTE_REG',
        registryDomain: 'registry.example.com',
        registryImagePrefix: 'team',
        registryUser: 'test-user',
        registryPassword: 'test-password',
    }
    const auth = {
        username: registry.registryUser,
        password: registry.registryPassword,
    }
    let directory: string
    let engine: Server
    let sessions: Duplex[]
    let server: Server
    let url: string
    let dataStore: DataStore
    let manager: ServiceManager
    let authenticator: Authenticator
    let builds: { config?: string; auth?: string }[]
    let pulls: string[]
    let pushes: string[]
    let failBuild: boolean

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), 'caprover-build-'))
        jest.replaceProperty(
            CaptainConstants,
            'captainRawSourceDirectoryBase',
            directory
        )
        jest.spyOn(Logger, 'e').mockImplementation()
        builds = []
        pulls = []
        pushes = []
        failBuild = false
        sessions = []
        engine = createServer((req, res) => {
            const resource = new URL(req.url!, 'http://localhost').pathname
                .split('/')
                .pop()
            req.resume()
            req.on('end', () => {
                res.setHeader('Content-Type', 'application/json')
                if (resource === 'build') {
                    builds.push({
                        config: req.headers['x-registry-config']?.toString(),
                        auth: req.headers['x-registry-auth']?.toString(),
                    })
                    if (failBuild) {
                        res.end(
                            JSON.stringify({ error: 'Build failed' }) + '\n'
                        )
                        return
                    }
                } else if (resource === 'tag') {
                    res.statusCode = 201
                } else if (resource === 'create') {
                    pulls.push(req.headers['x-registry-auth']?.toString() || '')
                } else if (resource === 'push') {
                    pushes.push(
                        req.headers['x-registry-auth']?.toString() || ''
                    )
                } else {
                    res.statusCode = 404
                }
                res.end('{}\n')
            })
        })
        // Accept dockerode's BuildKit session upgrade without running a builder.
        engine.on('upgrade', (_req, socket) => {
            sessions.push(socket)
            socket.write(
                'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n'
            )
            socket.resume()
        })
        await new Promise<void>((resolve) =>
            engine.listen(0, '127.0.0.1', resolve)
        )
        const docker = new DockerApi({
            host: '127.0.0.1',
            port: (engine.address() as AddressInfo).port,
            version: 'v1.47',
            timeout: 1000,
        })
        const apps = {
            getAppDefinition: async () => ({
                appDeployTokenConfig: {
                    enabled: true,
                    appDeployToken: 'app-token',
                },
                captainDefinitionRelativeFilePath: './captain-definition',
                appPushWebhook: {
                    tokenVersion: '1',
                    repoInfo: { branch: 'main' },
                },
            }),
            createNewVersion: async () => 1,
            setDeployedVersionAndImage: jest.fn(),
        }
        dataStore = Object.assign(Object.create(DataStore.prototype), {
            getNameSpace: () => namespace,
            getAppsDataStore: () => apps,
            getRegistriesDataStore: () => ({
                getAllRegistries: async () => [registry],
                getDefaultPushRegistryId: async () => registry.id,
            }),
        })
        authenticator = new Authenticator('test', namespace)
        const captain: CaptainManager = Object.create(CaptainManager.prototype)
        manager = new ServiceManager(
            dataStore,
            authenticator,
            docker,
            captain.getLoadBalanceManager(),
            new EventLogger([]),
            captain.getDomainResolveChecker()
        )
        jest.spyOn(manager, 'ensureServiceInitedAndUpdated').mockResolvedValue(
            undefined
        )
        jest.spyOn(ServiceManager, 'get').mockReturnValue(manager)
        jest.spyOn(DataStoreProvider, 'getDataStore').mockReturnValue(dataStore)
        jest.spyOn(Authenticator, 'getAuthenticator').mockReturnValue(
            authenticator
        )
        jest.spyOn(CaptainManager, 'get').mockReturnValue(captain)
        jest.spyOn(UserManagerProvider, 'get').mockReturnValue(
            Object.create(null)
        )

        const app = express()
        app.use(express.json())
        app.use((_req, res, next) => {
            res.locals.namespace = namespace
            next()
        })
        app.use('/user', UserRouter)
        server = createServer(app)
        await new Promise<void>((resolve) =>
            server.listen(0, '127.0.0.1', resolve)
        )
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/user/apps`
    })

    afterEach(async () => {
        jest.restoreAllMocks()
        sessions.forEach((socket) => socket.destroy())
        await Promise.all(
            [engine, server].map(
                (s) => new Promise<void>((resolve) => s.close(() => resolve()))
            )
        )
        await rm(directory, { recursive: true, force: true })
    })

    async function upload(
        headers: Record<string, string>,
        content: ICaptainDefinition = definition
    ) {
        const response = await fetch(`${url}/appData/demo`, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({
                captainDefinitionContent: JSON.stringify({
                    ...content,
                    useBuildRegistryCredentials: true,
                }),
                useBuildRegistryCredentials: true,
                isAdmin: true,
            }),
        })
        return (await response.json()).status
    }

    test.each(['1', '2'] as const)(
        'builder v%s omits app-token build credentials and authenticates the default push',
        async (version) => {
            jest.replaceProperty(
                CaptainConstants.configs,
                'defaultDockerBuildVersion',
                version
            )
            expect(await upload(appHeaders)).toBe(ApiStatusCodes.STATUS_OK)
            expect(builds).toStrictEqual([
                { config: undefined, auth: undefined },
            ])
            expect(pushes).toHaveLength(1)
            expect(
                JSON.parse(Buffer.from(pushes[0], 'base64').toString())
            ).toEqual({
                ...auth,
                serveraddress: registry.registryDomain,
            })
        }
    )

    test('prebuilt CI images retain their registry pull without a build', async () => {
        const status = await upload(appHeaders, {
            schemaVersion: 2,
            imageName: 'registry.example.com/team/demo:1',
        })
        expect(status).toBe(ApiStatusCodes.STATUS_OK)
        expect(builds).toEqual([])
        expect(pushes).toEqual([])
        expect(pulls).toHaveLength(1)
        expect(
            JSON.parse(Buffer.from(pulls[0], 'base64').toString())
        ).toMatchObject(auth)
    })

    test('app-token archive builds also omit registry credentials', async () => {
        const file = join(directory, 'upload.tar')
        await writeFile(join(directory, 'Dockerfile'), 'FROM scratch\n')
        await tar.create({ cwd: directory, file }, ['Dockerfile'])
        const form = new FormData()
        form.append(
            'sourceFile',
            new Blob([new Uint8Array(await readFile(file))]),
            'upload.tar'
        )
        const response = await fetch(`${url}/appData/demo`, {
            method: 'POST',
            headers: appHeaders,
            body: form,
        })
        expect((await response.json()).status).toBe(ApiStatusCodes.STATUS_OK)
        expect(builds).toStrictEqual([{ config: undefined, auth: undefined }])
    })

    test('webhook builds omit registry credentials', async () => {
        jest.spyOn(GitHelper, 'clone').mockImplementation(
            async (_user, _pass, _key, _repo, _branch, dest) => {
                await writeFile(join(dest, 'Dockerfile'), 'FROM scratch\n')
            }
        )
        jest.spyOn(GitHelper, 'getLastHash').mockResolvedValue('test')
        const schedule = jest.spyOn(manager, 'scheduleDeployNewVersion')
        const token = await authenticator.getAppPushWebhookToken('demo', '1')
        const response = await fetch(
            `${url}/webhooks/triggerbuild?namespace=${namespace}&token=${token}`,
            { method: 'POST' }
        )
        expect((await response.json()).status).toBe(ApiStatusCodes.STATUS_OK)
        expect(schedule).toHaveBeenCalledTimes(1)
        await schedule.mock.results[0].value
        expect(builds).toStrictEqual([{ config: undefined, auth: undefined }])
    })

    test('authenticated administrator and one-click builds retain registry credentials', async () => {
        jest.spyOn(authenticator, 'decodeAuthToken').mockResolvedValue({
            namespace,
            tokenVersion: '1',
        })
        expect(await upload({ 'x-captain-auth': 'admin' })).toBe(
            ApiStatusCodes.STATUS_OK
        )
        const oneClick = new OneClickAppDeploymentHelper(dataStore, manager)
        await oneClick.createDeploymentPromise('demo', {
            caproverExtra: {
                dockerfileLines: definition.dockerfileLines,
                containerHttpPort: 80,
                notExposeAsWebApp: false,
                websocketSupport: false,
            },
        })
        expect(builds).toHaveLength(2)
        for (const { config } of builds) {
            expect(
                JSON.parse(Buffer.from(config!, 'base64').toString())
            ).toEqual({
                [registry.registryDomain]: auth,
            })
        }
    })

    test('reports a failed app build without retrying with credentials or pushing', async () => {
        failBuild = true
        expect(await upload(appHeaders)).toBe(ApiStatusCodes.BUILD_ERROR)
        expect(builds).toStrictEqual([{ config: undefined, auth: undefined }])
        expect(pushes).toEqual([])
    })
})

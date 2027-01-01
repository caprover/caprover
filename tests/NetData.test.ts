import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ErrorRequestHandler, RequestHandler } from 'express'
import ApiStatusCodes from '../src/api/ApiStatusCodes'
import app from '../src/app'
import Authenticator from '../src/user/Authenticator'
import CaptainConstants from '../src/utils/CaptainConstants'
import Logger from '../src/utils/Logger'

jest.mock('../src/docker/DockerApi', () => ({
    __esModule: true,
    default: { get: () => ({}) },
}))

jest.mock('../src/datastore/DataStoreProvider', () => ({
    __esModule: true,
    default: { getDataStore: jest.fn() },
}))

jest.mock('../src/injection/Injector', () => ({
    ...jest.requireActual('../src/injection/Injector'),
    injectGlobal: (): RequestHandler => (_req, _res, next) => next(),
}))

const mockProxy = jest.fn((res: ServerResponse) => res.end('Netdata'))
jest.mock('http-proxy', () => ({
    createProxyServer: () => ({
        on: jest.fn(),
        web: (_req: IncomingMessage, res: ServerResponse) => mockProxy(res),
    }),
}))

describe('Netdata access', () => {
    const auth = new Authenticator('test', CaptainConstants.rootNameSpace)
    let server: Server
    let url: string
    let token: string

    beforeAll(async () => {
        jest.spyOn(Logger, 'e').mockImplementation()
        jest.spyOn(Authenticator, 'getAuthenticator').mockReturnValue(auth)
        jest.spyOn(auth, 'isPasswordCorrect').mockResolvedValue(true)
        token = await auth.getAuthTokenForCookies(
            {
                otpToken: '',
                otpAuthenticator: { isOtpTokenValid: async () => true },
            },
            'test',
            'test'
        )
        server = await new Promise<Server>((resolve) => {
            const listening = app.listen(0, '127.0.0.1', () =>
                resolve(listening)
            )
        })
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${CaptainConstants.netDataRelativePath}/`
    })

    afterAll(async () => {
        jest.restoreAllMocks()
        await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    beforeEach(() => mockProxy.mockClear())

    function request(cookie?: string, method = 'GET') {
        return fetch(url, {
            method,
            headers: cookie
                ? { Cookie: `${CaptainConstants.headerCookieAuth}=${cookie}` }
                : {},
        })
    }

    test.each([
        ['GET', undefined],
        ['GET', 'invalid'],
        ['GET', 'j:{}'],
        ['POST', 'j:{}'],
    ] as const)(
        'rejects an invalid cookie on %s (%p)',
        async (method, cookie) => {
            const response = await request(cookie, method)
            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({
                status: ApiStatusCodes.STATUS_AUTH_TOKEN_INVALID,
                description: 'Auth token corrupted',
                data: {},
            })
            expect(mockProxy).not.toHaveBeenCalled()
        }
    )

    test('requires a string even when a parsed cookie contains a valid token', async () => {
        await expect(
            auth.decodeAuthTokenFromCookies([token])
        ).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.STATUS_AUTH_TOKEN_INVALID,
        })
    })

    test('stops on unexpected authentication errors', async () => {
        jest.spyOn(auth, 'decodeAuthTokenFromCookies').mockRejectedValueOnce(
            new Error('Authentication unavailable')
        )
        expect((await request(token)).status).toBe(500)
        expect(mockProxy).not.toHaveBeenCalled()
    })

    test('requires a user before forwarding', async () => {
        jest.spyOn(auth, 'decodeAuthTokenFromCookies').mockImplementationOnce(
            jest.fn().mockResolvedValue(undefined)
        )
        expect((await request(token)).status).toBe(401)
        expect(mockProxy).not.toHaveBeenCalled()
    })

    test('rejects unsupported methods and continues serving authenticated reads', async () => {
        const denied = await request(token, 'POST')
        expect(denied.status).toBe(401)
        expect(await denied.text()).toBe('Demo mode is for viewing only')
        expect(mockProxy).not.toHaveBeenCalled()

        const allowed = await request(token)
        expect(allowed.status).toBe(200)
        expect(await allowed.text()).toBe('Netdata')
        expect(mockProxy).toHaveBeenCalledTimes(1)
    })

    test('forwards errors after headers have been sent without writing another response', async () => {
        const failure = new Error('Interrupted stream')
        const forwarded = jest.fn()
        const onError: ErrorRequestHandler = (err, _req, res, _next) => {
            forwarded(err)
            res.end()
        }
        app.use(onError)
        mockProxy.mockImplementationOnce((res) => {
            res.write('partial')
            throw failure
        })

        const response = await request(token)
        expect(await response.text()).toBe('partial')
        expect(forwarded).toHaveBeenCalledWith(failure)
    })
})

import bcrypt = require('bcryptjs')
import ApiStatusCodes from '../src/api/ApiStatusCodes'
import Authenticator from '../src/user/Authenticator'

test('Testing Authenticator 1', () => {
    const passwordStored =
        '5EXJbB3Ys4fSg8M7m8FFt8duVvej9oD93SfgXjNNn6EbXG9KU63CZhZbRZ79amRw'
    // const passwordEntered =
    //     '5EXJbB3Ys4fSg8M7m8FFt8duVvej9oD93SfgXjNNnaaaaaaaaaaaaaaaaaaaaaaaaaa6EbXG9KU63CZhZbRZ79amRw'
    const HASH = '2848d8c9-4719-4ad1-bc12-c405a78913c5captain'

    let hashed = bcrypt.hashSync(HASH + passwordStored, bcrypt.genSaltSync(10))

    hashed = '$2a$10$9pEXSGfCSiz/ZC49ucqHuOCiuCy2dK17uqQtXn8BQfx2jt8cYFA9K'

    expect(
        bcrypt.compareSync(
            HASH +
                '5EXJbB3Ys4fSg8M7m8FFt8duVvej9oD93SfgXjNNnaaaaaaaaaaaaaaaaaaaaaaaaaa6EbXG9KU63CZhZbRZ79amRw',
            hashed
        )
    ).toBe(true)
})

describe('Authenticator.changepass', () => {
    const secret = '2848d8c9-4719-4ad1-bc12-c405a78913c5'
    const namespace = 'captain'
    const otpValid = {
        otpToken: '',
        otpAuthenticator: {
            isOtpTokenValid: async () => true,
        },
    }

    function createAuthenticator() {
        return new Authenticator(secret, namespace)
    }

    test('rejects new passwords longer than 29 characters without rotating token version', async () => {
        const authenticator = createAuthenticator()
        const initialPass = 'current-pass-123'
        const savedHash = bcrypt.hashSync(
            secret + namespace + initialPass,
            bcrypt.genSaltSync(4)
        )
        const tokenBefore = await authenticator.getAuthToken(
            otpValid,
            initialPass,
            savedHash
        )

        await expect(
            authenticator.changepass(initialPass, 'a'.repeat(30), savedHash)
        ).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.STATUS_ERROR_GENERIC,
            apiMessage: expect.stringContaining('maximum 29 characters'),
        })

        await expect(
            authenticator.decodeAuthToken(tokenBefore)
        ).resolves.toMatchObject({
            namespace,
        })
    })

    test('accepts a 29-character password and invalidates prior auth tokens', async () => {
        const authenticator = createAuthenticator()
        const initialPass = 'current-pass-123'
        const initialHash = bcrypt.hashSync(
            secret + namespace + initialPass,
            bcrypt.genSaltSync(4)
        )
        const tokenBefore = await authenticator.getAuthToken(
            otpValid,
            initialPass,
            initialHash
        )
        const nextPass = 'b'.repeat(29)

        const newHash = await authenticator.changepass(
            initialPass,
            nextPass,
            initialHash
        )

        await expect(
            authenticator.isPasswordCorrect(nextPass, newHash)
        ).resolves.toBe(true)
        await expect(
            authenticator.decodeAuthToken(tokenBefore)
        ).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.STATUS_AUTH_TOKEN_INVALID,
        })
    })

    test('enforces minimum password length of 8 characters', async () => {
        const authenticator = createAuthenticator()
        const initialPass = 'current-pass-123'
        const savedHash = bcrypt.hashSync(
            secret + namespace + initialPass,
            bcrypt.genSaltSync(4)
        )

        await expect(
            authenticator.changepass(initialPass, 'c'.repeat(7), savedHash)
        ).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.STATUS_ERROR_GENERIC,
            apiMessage: 'Password is too small.',
        })

        const newHash = await authenticator.changepass(
            initialPass,
            'c'.repeat(8),
            savedHash
        )
        await expect(
            authenticator.isPasswordCorrect('c'.repeat(8), newHash)
        ).resolves.toBe(true)
    })

    test('rejects incorrect old password without rotating token version', async () => {
        const authenticator = createAuthenticator()
        const initialPass = 'current-pass-123'
        const savedHash = bcrypt.hashSync(
            secret + namespace + initialPass,
            bcrypt.genSaltSync(4)
        )
        const tokenBefore = await authenticator.getAuthToken(
            otpValid,
            initialPass,
            savedHash
        )

        await expect(
            authenticator.changepass(
                'wrong-password',
                'valid-new-pass',
                savedHash
            )
        ).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.STATUS_WRONG_PASSWORD,
        })

        await expect(
            authenticator.decodeAuthToken(tokenBefore)
        ).resolves.toMatchObject({
            namespace,
        })
    })

    test('allows legacy >29-character old passwords to change to a valid password', async () => {
        const legacyPass = 'L'.repeat(35)
        const legacyHash = bcrypt.hashSync(
            secret + namespace + legacyPass,
            bcrypt.genSaltSync(4)
        )

        const authWithFullOld = createAuthenticator()
        const hashFromFullOld = await authWithFullOld.changepass(
            legacyPass,
            'new-valid-pass',
            legacyHash
        )
        await expect(
            authWithFullOld.isPasswordCorrect('new-valid-pass', hashFromFullOld)
        ).resolves.toBe(true)

        const authWithTruncatedOld = createAuthenticator()
        const hashFromTruncatedOld = await authWithTruncatedOld.changepass(
            legacyPass.slice(0, 29),
            'another-valid-pass',
            legacyHash
        )
        await expect(
            authWithTruncatedOld.isPasswordCorrect(
                'another-valid-pass',
                hashFromTruncatedOld
            )
        ).resolves.toBe(true)
    })

    test('rejects multibyte UTF-8 passwords exceeding bcrypt 72-byte input limit without rotating token version', async () => {
        const authenticator = createAuthenticator()
        const initialPass = 'current-pass-123'
        const savedHash = bcrypt.hashSync(
            secret + namespace + initialPass,
            bcrypt.genSaltSync(4)
        )
        const tokenBefore = await authenticator.getAuthToken(
            otpValid,
            initialPass,
            savedHash
        )

        // 43-byte prefix + 15x 2-byte 'é' (30 bytes) + 1-byte 'A' = 74 UTF-8 bytes (> 72)
        const overByteLimitPass = 'é'.repeat(15) + 'A'
        expect(overByteLimitPass.length).toBeLessThanOrEqual(29)
        expect(
            Buffer.byteLength(secret + namespace + overByteLimitPass, 'utf8')
        ).toBe(74)

        await expect(
            authenticator.changepass(initialPass, overByteLimitPass, savedHash)
        ).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.STATUS_ERROR_GENERIC,
            apiMessage: expect.stringContaining('72-byte'),
        })

        await expect(
            authenticator.decodeAuthToken(tokenBefore)
        ).resolves.toMatchObject({
            namespace,
        })

        // 43-byte prefix + 14x 2-byte 'é' (28 bytes) + 1-byte 'A' = 72 UTF-8 bytes (exact limit)
        const exactByteLimitPass = 'é'.repeat(14) + 'A'
        expect(
            Buffer.byteLength(secret + namespace + exactByteLimitPass, 'utf8')
        ).toBe(72)

        const newHash = await authenticator.changepass(
            initialPass,
            exactByteLimitPass,
            savedHash
        )

        await expect(
            authenticator.isPasswordCorrect(exactByteLimitPass, newHash)
        ).resolves.toBe(true)
        await expect(
            authenticator.isPasswordCorrect('é'.repeat(14) + 'B', newHash)
        ).resolves.toBe(false)
    })
})

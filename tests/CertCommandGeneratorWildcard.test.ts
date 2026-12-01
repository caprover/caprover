import { CertCommandGenerator } from '../src/user/system/CertbotManager'

const defaultCommand = 'certbot certonly --domain ${domainName}'
const fakeWebroot = '/path/to/webroot'

describe('CertCommandGenerator wildcard and glob handling', () => {
    test('supports unquoted wildcard domain arguments in command rules', () => {
        const generator = new CertCommandGenerator(
            [
                {
                    domain: '*',
                    command:
                        'certbot certonly --dns-cloudflare --dns-cloudflare-credentials /etc/letsencrypt/captain-cloudflare.token -d ${domainName} -d *.${domainName}',
                },
            ],
            defaultCommand
        )

        expect(
            generator.getCertbotCertCommand('example.com', fakeWebroot)
        ).toEqual([
            'certbot',
            'certonly',
            '--dns-cloudflare',
            '--dns-cloudflare-credentials',
            '/etc/letsencrypt/captain-cloudflare.token',
            '-d',
            'example.com',
            '-d',
            '*.example.com',
        ])
    })

    test('supports quoted wildcard domain arguments identically', () => {
        const generator = new CertCommandGenerator(
            [
                {
                    domain: '*',
                    command:
                        'certbot certonly -d ${domainName} -d "*.${domainName}"',
                },
            ],
            defaultCommand
        )

        expect(
            generator.getCertbotCertCommand('example.com', fakeWebroot)
        ).toEqual([
            'certbot',
            'certonly',
            '-d',
            'example.com',
            '-d',
            '*.example.com',
        ])
    })

    test('supports unquoted question mark glob characters as literal arguments', () => {
        const generator = new CertCommandGenerator(
            [
                {
                    domain: '*',
                    command: 'certbot certonly -d ??.${domainName}',
                },
            ],
            defaultCommand
        )

        expect(
            generator.getCertbotCertCommand('example.com', fakeWebroot)
        ).toEqual(['certbot', 'certonly', '-d', '??.example.com'])
    })

    test('rejects shell control operators and comments in command rules', () => {
        const invalidCommands = [
            'certbot certonly -d ${domainName}; rm -rf /',
            'certbot certonly -d *.${domainName}; rm -rf /',
            'certbot certonly -d ${domainName} && echo ok',
            'certbot certonly -d ${domainName} | cat',
            'certbot certonly -d ${domainName} # trailing comment',
        ]

        for (const command of invalidCommands) {
            const generator = new CertCommandGenerator(
                [{ domain: '*', command }],
                defaultCommand
            )
            expect(() =>
                generator.getCertbotCertCommand('example.com', fakeWebroot)
            ).toThrow(`Invalid command: ${command}`)
        }
    })
})

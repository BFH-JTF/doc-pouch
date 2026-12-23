import {
    resolvePasskeyConfig,
    signHmacPayload,
    verifyHmacPayload,
} from '../../src/srv/PasskeyConfig.js';

// Unit coverage for the passkey configuration resolution and the HMAC
// payload helpers used for challenge cookies and login tokens.

describe('resolvePasskeyConfig', () => {
    test('derives RP ID and origin from OIDC_ISSUER', () => {
        const {config, warnings} = resolvePasskeyConfig({
            OIDC_ISSUER: 'http://localhost:3030/oidc',
            OIDC_COOKIE_KEY: 'test-key',
        } as NodeJS.ProcessEnv);
        expect(config).not.toBeNull();
        expect(config!.rpID).toBe('localhost');
        expect(config!.rpName).toBe('DocPouch');
        expect(config!.expectedOrigins).toEqual(['http://localhost:3030']);
        expect(config!.enabled).toBe(true);
        expect(warnings.some(w => w.includes('RP ID derived'))).toBe(true);
    });

    test('the OIDC_PASSKEY_RP_ID override wins and OIDC_PASSKEY_ORIGINS adds origins', () => {
        const {config} = resolvePasskeyConfig({
            OIDC_ISSUER: 'https://pouch.example.com',
            OIDC_PASSKEY_RP_ID: 'example.com',
            OIDC_PASSKEY_ORIGINS: 'https://pouch.example.com, https://alias.example.net',
            OIDC_COOKIE_KEY: 'test-key',
        } as NodeJS.ProcessEnv);
        expect(config!.rpID).toBe('example.com');
        expect(config!.expectedOrigins).toEqual([
            'https://pouch.example.com',
            'https://alias.example.net',
        ]);
    });

    test('disables with a warning when no RP ID can be derived (IP issuer)', () => {
        const {config, warnings} = resolvePasskeyConfig({
            OIDC_ISSUER: 'http://192.168.1.10:3030',
        } as NodeJS.ProcessEnv);
        expect(config).toBeNull();
        expect(warnings.some(w => w.includes('disabled'))).toBe(true);
    });

    test('explicit disable wins', () => {
        const {config, warnings} = resolvePasskeyConfig({
            OIDC_ISSUER: 'https://pouch.example.com',
            OIDC_PASSKEY_ENABLED: 'false',
            OIDC_COOKIE_KEY: 'test-key',
        } as NodeJS.ProcessEnv);
        expect(config).toBeNull();
        expect(warnings.some(w => w.includes('disabled'))).toBe(true);
    });

    test('cookie Secure flag follows OIDC_COOKIE_SECURE (mirror of #139)', () => {
        const forced = resolvePasskeyConfig({
            OIDC_ISSUER: 'https://pouch.example.com',
            NODE_ENV: 'production',
            OIDC_COOKIE_KEY: 'k',
            OIDC_COOKIE_SECURE: 'false',
        } as NodeJS.ProcessEnv);
        expect(forced.config!.cookieSecure).toBe(false);

        const optIn = resolvePasskeyConfig({
            OIDC_ISSUER: 'http://pouch.example.com',
            NODE_ENV: 'development',
            OIDC_COOKIE_KEY: 'k',
            OIDC_COOKIE_SECURE: 'true',
        } as NodeJS.ProcessEnv);
        expect(optIn.config!.cookieSecure).toBe(true);
    });

    test('user verification is validated against the spec enum', () => {
        const {config} = resolvePasskeyConfig({
            OIDC_ISSUER: 'https://pouch.example.com',
            OIDC_COOKIE_KEY: 'k',
            OIDC_PASSKEY_USER_VERIFICATION: 'REQUIRED',
        } as NodeJS.ProcessEnv);
        expect(config!.userVerification).toBe('required');
    });
});

describe('HMAC payloads', () => {
    const key = 'unit-test-key';

    test('a signed payload verifies and round-trips', () => {
        const token = signHmacPayload(key, {accountId: 'u1', exp: Date.now() + 1000});
        const payload = verifyHmacPayload(key, token);
        expect(payload).not.toBeNull();
        expect(payload!.accountId).toBe('u1');
    });

    test('a different key rejects the token', () => {
        const token = signHmacPayload(key, {accountId: 'u1', exp: Date.now() + 1000});
        expect(verifyHmacPayload('other-key', token)).toBeNull();
    });

    test('tampering with the payload rejects the token', () => {
        const token = signHmacPayload(key, {accountId: 'u1', exp: Date.now() + 1000});
        const [body, mac] = token.split('.');
        const forged = Buffer.from(JSON.stringify({accountId: 'admin', exp: Date.now() + 1000})).toString('base64url');
        expect(verifyHmacPayload(key, `${forged}.${mac}`)).toBeNull();
        expect(verifyHmacPayload(key, `${body}.${mac.slice(0, -1)}A`)).toBeNull();
    });

    test('expired payloads are rejected', () => {
        const token = signHmacPayload(key, {accountId: 'u1', exp: Date.now() - 1});
        expect(verifyHmacPayload(key, token)).toBeNull();
    });

    test('garbage input is rejected without throwing', () => {
        expect(verifyHmacPayload(key, undefined)).toBeNull();
        expect(verifyHmacPayload(key, null)).toBeNull();
        expect(verifyHmacPayload(key, '')).toBeNull();
        expect(verifyHmacPayload(key, 'no-separator')).toBeNull();
        expect(verifyHmacPayload(key, 'not-json.aGVsbG8')).toBeNull();
    });
});

import {resolveEmailBaseUrl, isLoopbackEmailBaseUrl} from '../../src/srv/EmailService.js';

// Regression tests for #167: the login URL in welcome and password-reset
// emails must point at the public deployment instead of the hardcoded
// http://localhost:<PORT> default. BASE_URL wins, the OIDC issuer origin
// is the natural fallback (trusted configuration that must be reachable),
// and the localhost default remains the last resort.

describe('resolveEmailBaseUrl', () => {
    const base = (env: Record<string, string>, port = 3030) => resolveEmailBaseUrl(env as NodeJS.ProcessEnv, port);

    test('uses BASE_URL when set, trimmed and without trailing slashes', () => {
        expect(base({BASE_URL: ' https://pouch.example.com '})).toBe('https://pouch.example.com');
        expect(base({BASE_URL: 'https://pouch.example.com/'})).toBe('https://pouch.example.com');
    });

    test('BASE_URL wins even over a configured issuer', () => {
        expect(base({BASE_URL: 'https://pouch.example.com', OIDC_ISSUER: 'https://oidc.example.com/oidc'}))
            .toBe('https://pouch.example.com');
    });

    test('derives the origin from OIDC_ISSUER when BASE_URL is unset', () => {
        expect(base({OIDC_ISSUER: 'https://pouch.example.com/oidc'})).toBe('https://pouch.example.com');
        expect(base({OIDC_ISSUER: 'http://pouch.example.com:8080'})).toBe('http://pouch.example.com:8080');
    });

    test('falls back to the localhost default when neither is usable', () => {
        expect(resolveEmailBaseUrl({} as NodeJS.ProcessEnv, 3030)).toBe('http://localhost:3030');
        expect(base({OIDC_ISSUER: 'not-a-url'}, 8080)).toBe('http://localhost:8080');
        expect(base({BASE_URL: '///', OIDC_ISSUER: 'not-a-url'}, 9090)).toBe('http://localhost:9090');
    });

    test('a localhost issuer is used as-is (warning territory, not silently rewritten)', () => {
        expect(base({OIDC_ISSUER: 'http://localhost:3030/oidc'})).toBe('http://localhost:3030');
    });
});

describe('isLoopbackEmailBaseUrl', () => {
    test('detects loopback URLs by hostname', () => {
        expect(isLoopbackEmailBaseUrl('http://localhost:3030')).toBe(true);
        expect(isLoopbackEmailBaseUrl('http://127.0.0.1:3030')).toBe(true);
        expect(isLoopbackEmailBaseUrl('http://[::1]:3030')).toBe(true);
    });

    test('accepts public URLs', () => {
        expect(isLoopbackEmailBaseUrl('https://pouch.example.com')).toBe(false);
        expect(isLoopbackEmailBaseUrl('http://pouch.example.com:8080')).toBe(false);
        expect(isLoopbackEmailBaseUrl('')).toBe(false);
    });
});

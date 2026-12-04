import {cspShouldUpgradeInsecureRequests} from '../../src/srv/NetworkManager.js';

// Regression tests for #164: 'upgrade-insecure-requests' must not be sent
// on plain-HTTP production deployments. NODE_ENV=production alone is not
// TLS evidence (the Docker images always run with NODE_ENV=production);
// the OIDC issuer scheme is, and operators get an explicit override.

describe('cspShouldUpgradeInsecureRequests', () => {
    test('sends the directive in production when the issuer uses HTTPS', () => {
        expect(cspShouldUpgradeInsecureRequests({
            NODE_ENV: 'production',
            OIDC_ISSUER: 'https://pouch.example.com/oidc',
        } as NodeJS.ProcessEnv)).toBe(true);
    });

    test('omits the directive in production when the issuer uses plain HTTP (#164)', () => {
        // The reported breakage: internal Docker deployments expose
        // NODE_ENV=production over plain HTTP with an http:// issuer.
        expect(cspShouldUpgradeInsecureRequests({
            NODE_ENV: 'production',
            OIDC_ISSUER: 'http://host:8080',
        } as NodeJS.ProcessEnv)).toBe(false);
    });

    test('omits the directive in production when no issuer is configured', () => {
        expect(cspShouldUpgradeInsecureRequests({
            NODE_ENV: 'production',
        } as NodeJS.ProcessEnv)).toBe(false);
    });

    test('omits the directive when the issuer is not a URL', () => {
        expect(cspShouldUpgradeInsecureRequests({
            NODE_ENV: 'production',
            OIDC_ISSUER: 'not-a-url',
        } as NodeJS.ProcessEnv)).toBe(false);
    });

    test('stays off outside production even with an HTTPS issuer', () => {
        expect(cspShouldUpgradeInsecureRequests({
            NODE_ENV: 'development',
            OIDC_ISSUER: 'https://pouch.example.com',
        } as NodeJS.ProcessEnv)).toBe(false);
        expect(cspShouldUpgradeInsecureRequests({
            NODE_ENV: 'test',
            OIDC_ISSUER: 'https://pouch.example.com',
        } as NodeJS.ProcessEnv)).toBe(false);
    });

    test('CSP_UPGRADE_INSECURE_REQUESTS=true forces the directive on', () => {
        expect(cspShouldUpgradeInsecureRequests({
            NODE_ENV: 'development',
            CSP_UPGRADE_INSECURE_REQUESTS: 'true',
        } as NodeJS.ProcessEnv)).toBe(true);
        expect(cspShouldUpgradeInsecureRequests({
            NODE_ENV: 'production',
            OIDC_ISSUER: 'http://host:8080',
            CSP_UPGRADE_INSECURE_REQUESTS: ' true ',
        } as NodeJS.ProcessEnv)).toBe(true);
    });

    test('CSP_UPGRADE_INSECURE_REQUESTS=false forces the directive off', () => {
        expect(cspShouldUpgradeInsecureRequests({
            NODE_ENV: 'production',
            OIDC_ISSUER: 'https://pouch.example.com',
            CSP_UPGRADE_INSECURE_REQUESTS: 'false',
        } as NodeJS.ProcessEnv)).toBe(false);
    });

    test('values other than true/false fall back to the automatic behaviour', () => {
        expect(cspShouldUpgradeInsecureRequests({
            NODE_ENV: 'production',
            OIDC_ISSUER: 'https://pouch.example.com',
            CSP_UPGRADE_INSECURE_REQUESTS: 'yes',
        } as NodeJS.ProcessEnv)).toBe(true);
        expect(cspShouldUpgradeInsecureRequests({
            NODE_ENV: 'production',
            OIDC_ISSUER: 'http://host:8080',
            CSP_UPGRADE_INSECURE_REQUESTS: '1',
        } as NodeJS.ProcessEnv)).toBe(false);
    });
});

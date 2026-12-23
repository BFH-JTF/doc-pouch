import {Server} from 'http';
import {
    setupOidcTestServer,
    cleanupOidcState,
    createTestUsers,
    cleanupTestDatabase,
    closeOidcTestServer,
} from '../setup/testSetup.js';
import {
    createAssertionResponse,
    createRegistrationResponse,
    generateVirtualCredential,
} from '../setup/virtualAuthenticator.js';
import NeDbWrapper from '../../src/srv/NeDbWrapper.js';

/**
 * Integration smoke test for the published `docpouch-client` package
 * (>= 1.5.0) against this server's passkey endpoints. The raw HTTP
 * contract is covered exhaustively in passkey.test.ts; this suite guards
 * against drift between the published client methods and the server —
 * wrong paths, auth flags or body shapes would fail here at runtime.
 *
 * The WebAuthn ceremonies are again performed by the software
 * authenticator, since a Node test has no platform authenticator.
 */

const ISSUER_ORIGIN = 'http://localhost:3032';

// The client package is ESM; import it dynamically so jest's module
// runtime can resolve it under --experimental-vm-modules. The
// `docpouch-client-real` mapping (jest.config.js) bypasses the
// docpouch-client mock so the REAL published package is exercised.
let DbPouchClient: any;
let client: any;

let dataManager: NeDbWrapper;
let server: Server;
let restoreEnv: () => void;
let adminToken: string;

// Node's fetch (undici) does not persist cookies, but the passkey
// ceremonies rely on the HttpOnly challenge cookie set by the options
// endpoints (in browsers this happens automatically for same-origin
// requests, which is the only place WebAuthn ceremonies can run anyway).
// This minimal cookie jar patches global fetch for the duration of the
// suite so the published client is exercised end-to-end from Node.
let realFetch: typeof globalThis.fetch | null = null;
const cookieJar = new Map<string, string>();

function installCookieJar(): void {
    realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any = {}) => {
        const url = typeof input === 'string' ? input : input?.url;
        const origin = new URL(url).origin;
        const headers = new Headers(init?.headers ?? input?.headers ?? {});
        const cookie = cookieJar.get(origin);
        if (cookie) {
            headers.set('cookie', cookie);
        }
        const response = await realFetch!(url, {...init, headers});
        for (const raw of response.headers.getSetCookie?.() ?? []) {
            const [pair] = raw.split(';');
            const separator = pair.indexOf('=');
            const name = pair.slice(0, separator).trim();
            const value = pair.slice(separator + 1).trim();
            const expired = /expires=Thu, 01 Jan 1970/i.test(raw) || value === '';
            if (expired) {
                cookieJar.delete(origin);
            } else {
                cookieJar.set(origin, `${name}=${value}`);
            }
        }
        return response;
    }) as typeof globalThis.fetch;
}

beforeAll(async () => {
    ({default: DbPouchClient} = await import('docpouch-client-real'));
    const setup = await setupOidcTestServer();
    dataManager = setup.dataManager;
    server = setup.server;
    restoreEnv = setup.restoreEnv;
    installCookieJar();
});

beforeEach(async () => {
    // Fresh users per test (the auto-created initial admin conflicts with
    // createTestUsers otherwise), exactly like the other HTTP suites.
    await cleanupTestDatabase(dataManager);
    const users = await createTestUsers(dataManager);
    adminToken = users.adminToken;

    client = new DbPouchClient('http://localhost:3032', 3032);
    client.setToken(adminToken);
});

afterAll(async () => {
    if (realFetch) {
        globalThis.fetch = realFetch;
        realFetch = null;
    }
    await cleanupTestDatabase(dataManager);
    await cleanupOidcState();
    await closeOidcTestServer(server);
    restoreEnv();
});

describe('docpouch-client passkey integration', () => {
    test('the full enrollment round-trip works through the published client', async () => {
        const credential = generateVirtualCredential();

        const options = await client.getPasskeyRegistrationOptions();
        expect(options.challenge).toBeDefined();

        const attestation = createRegistrationResponse({
            rpId: 'localhost',
            origin: ISSUER_ORIGIN,
            challenge: options.challenge,
        }, credential);
        const created = await client.createPasskey('Client Laptop', attestation);
        expect(created.name).toBe('Client Laptop');

        const list = await client.listPasskeys();
        expect(list).toHaveLength(1);
        expect(list[0]._id).toBe(created._id);
        expect(list[0].publicKey).toBeUndefined();

        const renamed = await client.renamePasskey(created._id, 'Renamed');
        expect(renamed.name).toBe('Renamed');

        const whoami = await client.getCurrentUser();
        expect(whoami?.passkeyCount).toBe(1);
    });

    test('sign-in via the client returns null options before the ceremony exchange', async () => {
        // Unknown account: NO_PASSKEYS maps to null.
        const none = await client.getPasskeyAuthenticationOptions('nobody-here');
        expect(none).toBeNull();
    });

    test('the client can verify an assertion and exchange the loginToken for a JWT session', async () => {
        const credential = generateVirtualCredential();
        const regOptions = await client.getPasskeyRegistrationOptions();
        const attestation = createRegistrationResponse({
            rpId: 'localhost',
            origin: ISSUER_ORIGIN,
            challenge: regOptions.challenge,
        }, credential);
        await client.createPasskey('Sign-in Key', attestation);

        const authOptions = await client.getPasskeyAuthenticationOptions();
        expect(authOptions?.challenge).toBeDefined();
        expect(authOptions?.rpId).toBe('localhost');

        const assertion = createAssertionResponse({
            rpId: 'localhost',
            origin: ISSUER_ORIGIN,
            challenge: authOptions.challenge,
            credential,
        });
        const verification = await client.verifyPasskey(assertion);
        expect(verification.ok).toBe(true);
        expect(verification.loginToken).toBeDefined();

        const login = await client.loginWithPasskeyToken(verification.loginToken);
        expect(login?.token).toBeDefined();
        expect(login?.userName).toBe('admin');

        // The client now holds a working JWT session.
        const whoami = await client.getCurrentUser();
        expect(whoami?.name).toBe('admin');
        expect(whoami?.passkeyCount).toBe(1);

        // Cleanup: the client's session token must still allow removal.
        const list = await client.listPasskeys();
        for (const passkey of list) {
            await client.removePasskey(passkey._id);
        }
        expect(await client.listPasskeys()).toHaveLength(0);
    });
});

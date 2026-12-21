import request from 'supertest';
import {Server} from 'http';
import NetworkManager from '../../src/srv/NetworkManager.js';
import NeDbWrapper from '../../src/srv/NeDbWrapper.js';
import OidcAdapter from '../../src/srv/OidcAdapter.js';
import {
    setupOidcTestServer,
    cleanupOidcState,
    createTestUsers,
    cleanupTestDatabase,
    closeOidcTestServer,
    OIDC_REGISTRATION_TOKEN,
    authenticatedRequest,
} from '../setup/testSetup.js';

// Tests for the admin-managed OIDC applications and registration tokens:
// administrators can register, review, update and revoke OIDC clients
// (redirect callbacks) through the API — the manual alternative to RFC 7591
// dynamic client registration — and can mint/revoke the initial access
// tokens accepted at POST /oidc/reg. The legacy static
// OIDC_REGISTRATION_TOKEN env var keeps working: it is seeded as an
// adapter-backed initial access token at startup.

describe('Admin OIDC client management', () => {
    let server: Server;
    let dataManager: NeDbWrapper;
    let networkManager: NetworkManager;
    let restoreEnv: () => void;
    let adminAuth: ReturnType<typeof authenticatedRequest>;
    let userAuth: ReturnType<typeof authenticatedRequest>;

    beforeAll(async () => {
        const setup = await setupOidcTestServer();
        server = setup.server;
        dataManager = setup.dataManager;
        networkManager = setup.networkManager;
        restoreEnv = setup.restoreEnv;
    });

    afterAll(async () => {
        await closeOidcTestServer(networkManager);
        restoreEnv();
    });

    beforeEach(async () => {
        await cleanupOidcState();
        await cleanupTestDatabase(dataManager);
        const users = await createTestUsers(dataManager);
        adminAuth = authenticatedRequest(server, users.adminToken);
        userAuth = authenticatedRequest(server, users.userToken);
    });

    test('unauthenticated and non-admin callers cannot manage OIDC clients', async () => {
        const anon = await request(server).get('/api/oidc-clients');
        expect(anon.status).toBe(401);

        // #186 follow-up: authenticated non-admins get 403 (authorization),
        // unauthenticated callers keep getting 401 (authentication).
        const nonAdminList = await userAuth.get('/api/oidc-clients');
        expect(nonAdminList.status).toBe(403);
        const nonAdminCreate = await userAuth.post('/api/oidc-clients', {
            clientName: 'Nope',
            redirectUris: ['http://localhost:3032/nope'],
        });
        expect(nonAdminCreate.status).toBe(403);
        const nonAdminDelete = await userAuth.delete('/api/oidc-clients/whatever');
        expect(nonAdminDelete.status).toBe(403);
        const nonAdminTokens = await userAuth.get('/api/oidc-registration-tokens');
        expect(nonAdminTokens.status).toBe(403);
        const nonAdminMint = await userAuth.post('/api/oidc-registration-tokens', {label: 'Nope'});
        expect(nonAdminMint.status).toBe(403);
        const nonAdminRevoke = await userAuth.delete('/api/oidc-registration-tokens/whatever');
        expect(nonAdminRevoke.status).toBe(403);
    });

    test('an admin can register a client manually and list it', async () => {
        const create = await adminAuth.post('/api/oidc-clients', {
            clientName: 'Planungstool',
            redirectUris: ['http://localhost:3032/planungstool/callback'],
            postLogoutRedirectUris: ['http://localhost:3032/'],
            allowOfflineAccess: true,
        });
        expect(create.status).toBe(201);
        expect(create.body.clientId).toBeTruthy();
        expect(create.body.clientName).toBe('Planungstool');
        expect(create.body.redirectUris).toEqual(['http://localhost:3032/planungstool/callback']);
        expect(create.body.builtin).toBe(false);

        const list = await adminAuth.get('/api/oidc-clients');
        expect(list.status).toBe(200);
        const listed = list.body.find((c: any) => c.clientId === create.body.clientId);
        expect(listed).toBeDefined();
        expect(listed.clientName).toBe('Planungstool');

        const single = await adminAuth.get(`/api/oidc-clients/${create.body.clientId}`);
        expect(single.status).toBe(200);
        expect(single.body.clientId).toBe(create.body.clientId);
    });

    test('a custom client_id and the offline-access opt-in are honored', async () => {
        const create = await adminAuth.post('/api/oidc-clients', {
            clientId: 'custom-tool-client',
            clientName: 'Custom Tool',
            redirectUris: ['http://localhost:3032/callback'],
            allowOfflineAccess: true,
        });
        expect(create.status).toBe(201);
        expect(create.body.clientId).toBe('custom-tool-client');
        // `groups` is requestable by default; consent is the gate.
        expect(create.body.allowedScopes).toBe('openid profile email offline_access groups');

        const noOffline = await adminAuth.post('/api/oidc-clients', {
            clientId: 'scoped-client',
            redirectUris: ['http://localhost:3032/callback'],
        });
        expect(noOffline.status).toBe(201);
        expect(noOffline.body.allowedScopes).toBe('openid profile email groups');
    });

    test('duplicate and reserved client_ids are rejected', async () => {
        const create = await adminAuth.post('/api/oidc-clients', {
            clientId: 'duplicate-me',
            redirectUris: ['http://localhost:3032/callback'],
        });
        expect(create.status).toBe(201);

        const duplicate = await adminAuth.post('/api/oidc-clients', {
            clientId: 'duplicate-me',
            redirectUris: ['http://localhost:3032/callback'],
        });
        expect(duplicate.status).toBe(409);

        const reserved = await adminAuth.post('/api/oidc-clients', {
            clientId: 'docpouch-admin-ui',
            redirectUris: ['http://localhost:3032/callback'],
        });
        expect(reserved.status).toBe(409);
    });

    test('redirect URI policy: https, or http on loopback only', async () => {
        const plainHttp = await adminAuth.post('/api/oidc-clients', {
            clientName: 'Evil App',
            redirectUris: ['http://attacker.example/callback'],
        });
        expect(plainHttp.status).toBe(400);

        const notAUrl = await adminAuth.post('/api/oidc-clients', {
            clientName: 'Broken App',
            redirectUris: ['not-a-url'],
        });
        expect(notAUrl.status).toBe(400);

        const empty = await adminAuth.post('/api/oidc-clients', {
            clientName: 'Empty App',
            redirectUris: [],
        });
        expect(empty.status).toBe(400);

        const loopback = await adminAuth.post('/api/oidc-clients', {
            clientName: 'Dev App',
            redirectUris: ['http://localhost:5173/callback'],
        });
        expect(loopback.status).toBe(201);

        const secure = await adminAuth.post('/api/oidc-clients', {
            clientName: 'Secure App',
            redirectUris: ['https://tool.example.edu/callback'],
        });
        expect(secure.status).toBe(201);
    });

    test('an admin can update a client and unknown clients 404', async () => {
        const create = await adminAuth.post('/api/oidc-clients', {
            clientName: 'Renamable App',
            redirectUris: ['http://localhost:3032/old/callback'],
        });
        expect(create.status).toBe(201);
        const clientId = create.body.clientId;

        const update = await adminAuth.patch(`/api/oidc-clients/${clientId}`, {
            clientName: 'Renamed App',
            redirectUris: ['http://localhost:3032/new/callback'],
        });
        expect(update.status).toBe(200);
        expect(update.body.clientName).toBe('Renamed App');
        expect(update.body.redirectUris).toEqual(['http://localhost:3032/new/callback']);

        const fetched = await adminAuth.get(`/api/oidc-clients/${clientId}`);
        expect(fetched.body.clientName).toBe('Renamed App');

        const missing = await adminAuth.patch('/api/oidc-clients/ghost-client', {clientName: 'Boo'});
        expect(missing.status).toBe(404);

        const badUpdate = await adminAuth.patch(`/api/oidc-clients/${clientId}`, {
            redirectUris: ['http://attacker.example/callback'],
        });
        expect(badUpdate.status).toBe(400);
    });

    test('revoke removes the client and its registration access token', async () => {
        // Register through DCR so a RegistrationAccessToken exists, then
        // revoke through the admin API and make sure the whole record set
        // is gone.
        const dcr = await request(server)
            .post('/oidc/reg')
            .set('Authorization', `Bearer ${OIDC_REGISTRATION_TOKEN}`)
            .send({
                client_name: 'Self Registered App',
                redirect_uris: ['http://localhost:3032/self/callback'],
                grant_types: ['authorization_code'],
                response_types: ['code'],
                token_endpoint_auth_method: 'none',
                application_type: 'web',
            });
        expect(dcr.status).toBe(201);
        const clientId = dcr.body.client_id as string;

        expect((await adminAuth.delete(`/api/oidc-clients/${clientId}`)).status).toBe(200);
        expect((await adminAuth.get(`/api/oidc-clients/${clientId}`)).status).toBe(404);

        const ratAdapter = new OidcAdapter('RegistrationAccessToken');
        const remainingRats = await ratAdapter.listAll();
        expect(remainingRats.some((rat: any) => rat.clientId === clientId)).toBe(false);

        // Deleting a missing client is a 404, not an error.
        expect((await adminAuth.delete(`/api/oidc-clients/${clientId}`)).status).toBe(404);
    });

    test('the built-in admin UI client is protected', async () => {
        // Persist the built-in client record first (it is stored lazily).
        const config = await request(server).get('/api/oidc-client-config');
        expect(config.status).toBe(200);

        const del = await adminAuth.delete('/api/oidc-clients/docpouch-admin-ui');
        expect(del.status).toBe(400);
        const patch = await adminAuth.patch('/api/oidc-clients/docpouch-admin-ui', {clientName: 'Mallory UI'});
        expect(patch.status).toBe(400);
    });
});

describe('Admin OIDC registration tokens', () => {
    let server: Server;
    let dataManager: NeDbWrapper;
    let networkManager: NetworkManager;
    let restoreEnv: () => void;
    let adminAuth: ReturnType<typeof authenticatedRequest>;

    beforeAll(async () => {
        const setup = await setupOidcTestServer();
        server = setup.server;
        dataManager = setup.dataManager;
        networkManager = setup.networkManager;
        restoreEnv = setup.restoreEnv;
    });

    afterAll(async () => {
        await closeOidcTestServer(networkManager);
        restoreEnv();
    });

    beforeEach(async () => {
        await cleanupOidcState();
        await cleanupTestDatabase(dataManager);
        const users = await createTestUsers(dataManager);
        adminAuth = authenticatedRequest(server, users.adminToken);
    });

    test('the bootstrap token seeded from the env var is listed and keeps working', async () => {
        const list = await adminAuth.get('/api/oidc-registration-tokens');
        expect(list.status).toBe(200);
        const bootstrap = list.body.find((t: any) => t.bootstrap);
        expect(bootstrap).toBeDefined();
        // The env token value must not leak through the listing.
        expect(bootstrap.token).not.toBe(OIDC_REGISTRATION_TOKEN);
        expect(bootstrap.token).toContain('…');

        const dcr = await request(server)
            .post('/oidc/reg')
            .set('Authorization', `Bearer ${OIDC_REGISTRATION_TOKEN}`)
            .send({
                client_name: 'Bootstrap Token App',
                redirect_uris: ['http://localhost:3032/bootstrap/callback'],
                grant_types: ['authorization_code'],
                response_types: ['code'],
                token_endpoint_auth_method: 'none',
                application_type: 'web',
            });
        expect(dcr.status).toBe(201);
    });

    test('an admin can mint, use and revoke a registration token', async () => {
        const mint = await adminAuth.post('/api/oidc-registration-tokens', {
            label: 'toolchain-registration',
            expiresInDays: 30,
        });
        expect(mint.status).toBe(201);
        expect(mint.body.label).toBe('toolchain-registration');
        expect(typeof mint.body.token).toBe('string');
        expect(mint.body.expiresAt).toBeDefined();

        // The freshly minted token works at the registration endpoint.
        const dcr = await request(server)
            .post('/oidc/reg')
            .set('Authorization', `Bearer ${mint.body.token}`)
            .send({
                client_name: 'Minted Token App',
                redirect_uris: ['http://localhost:3032/minted/callback'],
                grant_types: ['authorization_code'],
                response_types: ['code'],
                token_endpoint_auth_method: 'none',
                application_type: 'web',
            });
        expect(dcr.status).toBe(201);

        // Subsequent listings show only a masked value.
        const list = await adminAuth.get('/api/oidc-registration-tokens');
        expect(JSON.stringify(list.body)).not.toContain(mint.body.token);
        const listed = list.body.find((t: any) => t.label === 'toolchain-registration');
        expect(listed).toBeDefined();
        expect(listed.token).not.toBe(mint.body.token);

        const revoke = await adminAuth.delete(`/api/oidc-registration-tokens/${mint.body.token}`);
        expect(revoke.status).toBe(200);

        const rejected = await request(server)
            .post('/oidc/reg')
            .set('Authorization', `Bearer ${mint.body.token}`)
            .send({
                client_name: 'Revoked Token App',
                redirect_uris: ['http://localhost:3032/revoked/callback'],
                grant_types: ['authorization_code'],
                response_types: ['code'],
                token_endpoint_auth_method: 'none',
                application_type: 'web',
            });
        expect(rejected.status).toBe(401);

        expect((await adminAuth.delete(`/api/oidc-registration-tokens/${mint.body.token}`)).status).toBe(404);
    });

    test('tokens without expiry are possible and invalid payloads are rejected', async () => {
        const mint = await adminAuth.post('/api/oidc-registration-tokens', {});
        expect(mint.status).toBe(201);
        expect(mint.body.expiresAt).toBeUndefined();

        const zeroDays = await adminAuth.post('/api/oidc-registration-tokens', {expiresInDays: 0});
        expect(zeroDays.status).toBe(400);

        const tooLongLabel = await adminAuth.post('/api/oidc-registration-tokens', {label: 'x'.repeat(101)});
        expect(tooLongLabel.status).toBe(400);
    });

    test('deleting the bootstrap token closes registration until re-seeded', async () => {
        const revoke = await adminAuth.delete(`/api/oidc-registration-tokens/${OIDC_REGISTRATION_TOKEN}`);
        expect(revoke.status).toBe(200);

        const dcr = await request(server)
            .post('/oidc/reg')
            .set('Authorization', `Bearer ${OIDC_REGISTRATION_TOKEN}`)
            .send({
                client_name: 'Closed Registration App',
                redirect_uris: ['http://localhost:3032/closed/callback'],
                grant_types: ['authorization_code'],
                response_types: ['code'],
                token_endpoint_auth_method: 'none',
                application_type: 'web',
            });
        expect(dcr.status).toBe(401);
    });
});

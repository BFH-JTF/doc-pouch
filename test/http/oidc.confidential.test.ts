import request from 'supertest';
import {Server} from 'http';
import crypto from 'crypto';
import type {SuperAgentTest} from 'supertest';
import NetworkManager from '../../src/srv/NetworkManager.js';
import NeDbWrapper from '../../src/srv/NeDbWrapper.js';
import {
    setupOidcTestServer,
    cleanupOidcState,
    createTestUsers,
    cleanupTestDatabase,
    closeOidcTestServer,
} from '../setup/testSetup.js';

// Tests for confidential OIDC clients registered through the admin API.
// Public clients (PKCE, token_endpoint_auth_method: 'none') remain the
// default; confidential clients (client_secret_basic / client_secret_post)
// are opt-in, get a server-generated secret shown exactly once, and must
// authenticate at the token endpoint. Secrets are never readable again —
// only rotatable.

const CLIENT_REDIRECT_URI = 'http://localhost:3032/confidential-callback';

type PkcePair = {
    codeVerifier: string;
    codeChallenge: string;
};

function generatePkce(): PkcePair {
    const codeVerifier = crypto.randomBytes(48).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    return {codeVerifier, codeChallenge};
}

async function createAdminClient(
    server: Server,
    adminToken: string,
    payload: Record<string, unknown>,
): Promise<{status: number; body: any}> {
    const res = await request(server)
        .post('/api/oidc-clients')
        .set('Authorization', `Bearer ${adminToken}`)
        .send(payload);
    return {status: res.status, body: res.body};
}

async function startAuthorization(agent: SuperAgentTest, clientId: string, pkce: PkcePair): Promise<string> {
    const res = await agent
        .get('/oidc/auth')
        .query({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: CLIENT_REDIRECT_URI,
            scope: 'openid profile email',
            state: 'confidential-test-state',
            nonce: 'confidential-test-nonce',
            code_challenge: pkce.codeChallenge,
            code_challenge_method: 'S256',
        })
        .redirects(0);

    expect(res.status).toBe(303);
    const location = res.headers.location as string;
    expect(location).toMatch(/^\/interaction\//);
    return location;
}

// Full interactive round for the admin-created client: login, consent
// (Allow), code exchange with the given client credentials. Each call
// starts a fresh browser session (own cookie agent) so the login and
// consent interactions actually run. Returns the token endpoint response.
async function runFlow(
    srv: Server,
    clientId: string,
    clientSecret: string | undefined,
    credentials: {name: string; password: string},
): Promise<any> {
    const agent = request.agent(srv);
    const pkce = generatePkce();
    const interactionPath = await startAuthorization(agent, clientId, pkce);

    const loginRes = await agent
        .post(interactionPath)
        .type('form')
        .send({name: credentials.name, password: credentials.password})
        .redirects(0);
    expect(loginRes.status).toBe(303);

    const url = new URL(loginRes.headers.location as string, 'http://localhost:3032');
    const resume = await agent
        .get(url.pathname + (url.search || ''))
        .redirects(0);
    expect(resume.status).toBe(303);
    const consentPath = resume.headers.location as string;
    expect(consentPath).toMatch(/^\/interaction\//);

    const consentRes = await agent
        .post(consentPath)
        .type('form')
        .send({consent: 'yes'})
        .redirects(0);
    expect(consentRes.status).toBe(303);

    const codeStep = await agent
        .get(new URL(consentRes.headers.location as string, 'http://localhost:3032').pathname)
        .redirects(0);
    expect(codeStep.status).toBe(303);
    const callbackUrl = new URL(codeStep.headers.location as string, 'http://localhost:3032/');
    const code = callbackUrl.searchParams.get('code');
    expect(code).toBeTruthy();

    const tokenReq = agent
        .post('/oidc/token')
        .type('form')
        .send({
            grant_type: 'authorization_code',
            code,
            client_id: clientId,
            redirect_uri: CLIENT_REDIRECT_URI,
            code_verifier: pkce.codeVerifier,
        });
    if (clientSecret !== undefined) {
        tokenReq.auth(clientId, clientSecret);
    }
    const tokenRes = await tokenReq;
    return {status: tokenRes.status, body: tokenRes.body};
}

describe('OIDC confidential clients (admin-managed client secrets)', () => {
    let server: Server;
    let dataManager: NeDbWrapper;
    let networkManager: NetworkManager;
    let restoreEnv: () => void;
    let adminToken: string;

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
        adminToken = users.adminToken;
    });

    describe('admin client management', () => {
        test('creating a confidential client returns the secret exactly once', async () => {
            const created = await createAdminClient(server, adminToken, {
                clientId: 'confidential-basic',
                clientName: 'Confidential Basic App',
                redirectUris: [CLIENT_REDIRECT_URI],
                tokenEndpointAuthMethod: 'client_secret_basic',
            });

            expect(created.status).toBe(201);
            expect(created.body.clientId).toBe('confidential-basic');
            expect(created.body.tokenEndpointAuthMethod).toBe('client_secret_basic');
            expect(typeof created.body.clientSecret).toBe('string');
            expect(created.body.clientSecret.length).toBeGreaterThan(20);

            // The secret must never appear in any subsequent listing.
            const list = await request(server)
                .get('/api/oidc-clients')
                .set('Authorization', `Bearer ${adminToken}`);
            expect(list.status).toBe(200);
            const entry = list.body.find((c: any) => c.clientId === 'confidential-basic');
            expect(entry).toBeDefined();
            expect(entry.tokenEndpointAuthMethod).toBe('client_secret_basic');
            expect(entry).not.toHaveProperty('clientSecret');
            expect(JSON.stringify(list.body)).not.toContain(created.body.clientSecret);

            const single = await request(server)
                .get('/api/oidc-clients/confidential-basic')
                .set('Authorization', `Bearer ${adminToken}`);
            expect(single.status).toBe(200);
            expect(single.body).not.toHaveProperty('clientSecret');
        });

        test('default is a public client and secret methods are validated', async () => {
            const pub = await createAdminClient(server, adminToken, {
                clientId: 'plain-public',
                redirectUris: [CLIENT_REDIRECT_URI],
            });
            expect(pub.status).toBe(201);
            expect(pub.body.tokenEndpointAuthMethod).toBe('none');
            expect(pub.body).not.toHaveProperty('clientSecret');

            const bad = await createAdminClient(server, adminToken, {
                clientId: 'bad-method',
                redirectUris: [CLIENT_REDIRECT_URI],
                tokenEndpointAuthMethod: 'client_secret_something_else',
            });
            expect(bad.status).toBe(400);
        });

        test('client_secret_post is a supported confidential method', async () => {
            const created = await createAdminClient(server, adminToken, {
                clientId: 'confidential-post',
                redirectUris: [CLIENT_REDIRECT_URI],
                tokenEndpointAuthMethod: 'client_secret_post',
            });
            expect(created.status).toBe(201);
            expect(created.body.tokenEndpointAuthMethod).toBe('client_secret_post');
            expect(typeof created.body.clientSecret).toBe('string');
        });
    });

    describe('token endpoint authentication', () => {
        test('client_secret_basic: correct secret completes the code flow, wrong secret is rejected', async () => {
            const created = await createAdminClient(server, adminToken, {
                clientId: 'flow-basic',
                redirectUris: [CLIENT_REDIRECT_URI],
                tokenEndpointAuthMethod: 'client_secret_basic',
            });
            const secret: string = created.body.clientSecret;

            const good = await runFlow(server, 'flow-basic', secret, {name: 'user', password: 'userpassword'});
            expect(good.status).toBe(200);
            expect(good.body).toHaveProperty('access_token');
            expect(good.body).toHaveProperty('id_token');

            // A wrong secret must fail the client authentication.
            const bad = await runFlow(server, 'flow-basic', 'not-the-real-secret', {name: 'user', password: 'userpassword'});
            expect(bad.status).toBe(401);
            expect(bad.body.error).toBe('invalid_client');

            // And the request must not succeed without any secret either.
            const missing = await runFlow(server, 'flow-basic', undefined, {name: 'user', password: 'userpassword'});
            expect(missing.status).toBe(401);
            expect(missing.body.error).toBe('invalid_client');
        });

        test('client_secret_post: the secret authenticates via the request body', async () => {
            const created = await createAdminClient(server, adminToken, {
                clientId: 'flow-post',
                redirectUris: [CLIENT_REDIRECT_URI],
                tokenEndpointAuthMethod: 'client_secret_post',
            });
            const secret: string = created.body.clientSecret;

            const agent = request.agent(server);
            const pkce = generatePkce();
            const interactionPath = await startAuthorization(agent, 'flow-post', pkce);
            const loginRes = await agent
                .post(interactionPath)
                .type('form')
                .send({name: 'user', password: 'userpassword'})
                .redirects(0);
            expect(loginRes.status).toBe(303);
            const url = new URL(loginRes.headers.location as string, 'http://localhost:3032');
            const resume = await agent.get(url.pathname + (url.search || '')).redirects(0);
            const consentPath = resume.headers.location as string;
            const consentRes = await agent
                .post(consentPath)
                .type('form')
                .send({consent: 'yes'})
                .redirects(0);
            const codeStep = await agent
                .get(new URL(consentRes.headers.location as string, 'http://localhost:3032').pathname)
                .redirects(0);
            const code = new URL(codeStep.headers.location as string, 'http://localhost:3032/').searchParams.get('code');
            expect(code).toBeTruthy();

            const tokenRes = await request(server)
                .post('/oidc/token')
                .type('form')
                .send({
                    grant_type: 'authorization_code',
                    code,
                    client_id: 'flow-post',
                    client_secret: secret,
                    redirect_uri: CLIENT_REDIRECT_URI,
                    code_verifier: pkce.codeVerifier,
                });
            expect(tokenRes.status).toBe(200);
            expect(tokenRes.body).toHaveProperty('access_token');
        });
    });

    describe('secret rotation', () => {
        test('rotation invalidates the old secret and issues a new one', async () => {
            const created = await createAdminClient(server, adminToken, {
                clientId: 'rotate-me',
                redirectUris: [CLIENT_REDIRECT_URI],
                tokenEndpointAuthMethod: 'client_secret_basic',
            });
            const oldSecret: string = created.body.clientSecret;

            const rotate = await request(server)
                .post('/api/oidc-clients/rotate-me/rotate-secret')
                .set('Authorization', `Bearer ${adminToken}`);
            expect(rotate.status).toBe(200);
            expect(typeof rotate.body.clientSecret).toBe('string');
            expect(rotate.body.clientSecret).not.toBe(oldSecret);

            // The stored record never exposes the secret.
            const check = await request(server)
                .get('/api/oidc-clients/rotate-me')
                .set('Authorization', `Bearer ${adminToken}`);
            expect(check.body).not.toHaveProperty('clientSecret');

            const withOld = await runFlow(server, 'rotate-me', oldSecret, {name: 'user', password: 'userpassword'});
            expect(withOld.status).toBe(401);

            const withNew = await runFlow(server, 'rotate-me', rotate.body.clientSecret, {name: 'user', password: 'userpassword'});
            expect(withNew.status).toBe(200);
        });

        test('public clients have no secret to rotate', async () => {
            const created = await createAdminClient(server, adminToken, {
                clientId: 'plain-pkce',
                redirectUris: [CLIENT_REDIRECT_URI],
            });
            expect(created.status).toBe(201);

            const rotate = await request(server)
                .post('/api/oidc-clients/plain-pkce/rotate-secret')
                .set('Authorization', `Bearer ${adminToken}`);
            expect(rotate.status).toBe(400);
        });

        test('unknown client returns 404, built-in client is protected', async () => {
            const missing = await request(server)
                .post('/api/oidc-clients/no-such-client/rotate-secret')
                .set('Authorization', `Bearer ${adminToken}`);
            expect(missing.status).toBe(404);

            // Materialize the built-in admin UI client first (it is created
            // lazily by the client-config endpoint).
            await request(server).get('/api/oidc-client-config');
            const builtin = await request(server)
                .post('/api/oidc-clients/docpouch-admin-ui/rotate-secret')
                .set('Authorization', `Bearer ${adminToken}`);
            expect(builtin.status).toBe(400);
        });
    });

    describe('auth method switches via PATCH', () => {
        test('switching public to confidential mints a secret; back to none clears it', async () => {
            await createAdminClient(server, adminToken, {
                clientId: 'switcher',
                redirectUris: [CLIENT_REDIRECT_URI],
            });

            const toConfidential = await request(server)
                .patch('/api/oidc-clients/switcher')
                .set('Authorization', `Bearer ${adminToken}`)
                .send({tokenEndpointAuthMethod: 'client_secret_basic'});
            expect(toConfidential.status).toBe(200);
            expect(toConfidential.body.tokenEndpointAuthMethod).toBe('client_secret_basic');
            expect(typeof toConfidential.body.clientSecret).toBe('string');
            const confidentialSecret: string = toConfidential.body.clientSecret;

            // Confidential client authenticates with the minted secret.
            const asConfidential = await runFlow(server, 'switcher', confidentialSecret, {name: 'user', password: 'userpassword'});
            expect(asConfidential.status).toBe(200);

            const toPublic = await request(server)
                .patch('/api/oidc-clients/switcher')
                .set('Authorization', `Bearer ${adminToken}`)
                .send({tokenEndpointAuthMethod: 'none'});
            expect(toPublic.status).toBe(200);
            expect(toPublic.body.tokenEndpointAuthMethod).toBe('none');
            expect(toPublic.body).not.toHaveProperty('clientSecret');

            // The old secret no longer authenticates (the client is public
            // again and the stored secret was cleared).
            const withStaleSecret = await runFlow(server, 'switcher', confidentialSecret, {name: 'user', password: 'userpassword'});
            expect(withStaleSecret.status).toBe(401);

            // A public client completes the flow without any secret.
            const asPublic = await runFlow(server, 'switcher', undefined, {name: 'user', password: 'userpassword'});
            expect(asPublic.status).toBe(200);
        });

        test('PATCH with the same auth method does not rotate the secret', async () => {
            const created = await createAdminClient(server, adminToken, {
                clientId: 'no-op-patch',
                redirectUris: [CLIENT_REDIRECT_URI],
                tokenEndpointAuthMethod: 'client_secret_basic',
            });
            const originalSecret: string = created.body.clientSecret;

            const patched = await request(server)
                .patch('/api/oidc-clients/no-op-patch')
                .set('Authorization', `Bearer ${adminToken}`)
                .send({clientName: 'Renamed', tokenEndpointAuthMethod: 'client_secret_basic'});
            expect(patched.status).toBe(200);
            expect(patched.body.clientName).toBe('Renamed');
            expect(patched.body).not.toHaveProperty('clientSecret');

            // The original secret still authenticates.
            const flow = await runFlow(server, 'no-op-patch', originalSecret, {name: 'user', password: 'userpassword'});
            expect(flow.status).toBe(200);
        });
    });
});

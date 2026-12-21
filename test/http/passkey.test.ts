import request from 'supertest';
import crypto from 'crypto';
import {Server} from 'http';
import type {SuperAgentTest} from 'supertest';
import {
    setupOidcTestServer,
    cleanupOidcState,
    createTestUsers,
    cleanupTestDatabase,
    closeOidcTestServer,
    OIDC_CLIENT_ID,
    OIDC_REDIRECT_URI,
} from '../setup/testSetup.js';
import {
    createAssertionResponse,
    createRegistrationResponse,
    generateVirtualCredential,
    type VirtualCredential,
} from '../setup/virtualAuthenticator.js';
import NetworkManager from '../../src/srv/NetworkManager.js';
import NeDbWrapper from '../../src/srv/NeDbWrapper.js';

/**
 * Passkey (WebAuthn) HTTP tests. The WebAuthn ceremonies are performed by a
 * software authenticator (test/setup/virtualAuthenticator.ts) that produces
 * real, cryptographically verifiable registration/assertion responses, so
 * the server's own @simplewebauthn verification runs unmocked.
 *
 * The test server uses OIDC_ISSUER=http://localhost:<port>/oidc, so the
 * derived RP ID is "localhost" and the expected ceremony origin is
 * http://localhost:<port>.
 */

const ISSUER_ORIGIN = 'http://localhost:3032';

let networkManager: NetworkManager;
let dataManager: NeDbWrapper;
let server: Server;
let restoreEnv: () => void;

let adminToken: string;
let userToken: string;
let adminUserId: string;
let regularUserId: string;

// The challenge is delivered via an HttpOnly cookie, so every ceremony runs
// through a supertest agent that persists cookies between requests.
function newAgent(): SuperAgentTest {
    return request.agent(server);
}

async function enrollPasskey(agent: SuperAgentTest, token: string, name: string): Promise<{ passkey: any; credential: VirtualCredential }> {
    const credential = generateVirtualCredential();
    const optionsRes = await agent
        .post('/auth/passkey/register/options')
        .set('Authorization', `Bearer ${token}`)
        .send({});
    expect(optionsRes.status).toBe(200);
    expect(optionsRes.body.rp.id).toBe('localhost');
    expect(optionsRes.body.user.name).toBeDefined();

    const attestation = createRegistrationResponse({
        rpId: 'localhost',
        origin: ISSUER_ORIGIN,
        challenge: optionsRes.body.challenge,
    }, credential);

    const verifyRes = await agent
        .post('/auth/passkey/register/verify')
        .set('Authorization', `Bearer ${token}`)
        .send({name, attResp: attestation});
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.ok).toBe(true);
    expect(verifyRes.body.passkey.name).toBe(name);
    return {passkey: verifyRes.body.passkey, credential};
}

async function passkeyLoginToken(agent: SuperAgentTest, credential: VirtualCredential, options: {
    username?: string;
} = {}): Promise<any> {
    const optionsRes = await agent
        .post('/auth/passkey/authn/options')
        .send(options.username ? {username: options.username} : {});
    expect(optionsRes.status).toBe(200);
    const assertion = createAssertionResponse({
        rpId: 'localhost',
        origin: ISSUER_ORIGIN,
        challenge: optionsRes.body.challenge,
        credential,
    });
    const verifyRes = await agent
        .post('/auth/passkey/authn/verify')
        .send(options.username ? {username: options.username, assertion} : {assertion});
    return verifyRes;
}

beforeAll(async () => {
    const setup = await setupOidcTestServer();
    networkManager = setup.networkManager;
    dataManager = setup.dataManager;
    server = setup.server;
    restoreEnv = setup.restoreEnv;
});

beforeEach(async () => {
    // Fresh users per test (the auto-created initial admin conflicts with
    // createTestUsers otherwise), exactly like the other HTTP suites.
    await cleanupTestDatabase(dataManager);
    const users = await createTestUsers(dataManager);
    adminUserId = users.adminUser._id!;
    regularUserId = users.regularUser._id!;
    adminToken = users.adminToken;
    userToken = users.userToken;
});

afterAll(async () => {
    await cleanupTestDatabase(dataManager);
    await cleanupOidcState();
    await closeOidcTestServer(server);
    restoreEnv();
});

describe('Passkey support', () => {
    test('the browser client bundle is served for the OIDC login page', async () => {
        const response = await request(server).get('/auth/passkey/client.js');
        expect(response.status).toBe(200);
        expect(response.headers['content-type']).toContain('javascript');
        expect(response.text).toContain('SimpleWebAuthnBrowser');
    });

    test('authentication options report the derived RP ID and a challenge', async () => {
        const response = await newAgent().post('/auth/passkey/authn/options').send({});
        expect(response.status).toBe(200);
        expect(response.body.rpId).toBe('localhost');
        expect(response.body.challenge).toBeDefined();
    });

    test('authentication options answer 404 NO_PASSKEYS for unknown users', async () => {
        const response = await newAgent().post('/auth/passkey/authn/options').send({username: 'nobody-here'});
        expect(response.status).toBe(404);
        expect(response.body.error).toBe('NO_PASSKEYS');
    });

    test('registration options require authentication', async () => {
        const response = await request(server).post('/auth/passkey/register/options').send({});
        expect(response.status).toBe(401);
    });

    test('a user can enroll a passkey, see it in the list and in whoami', async () => {
        const agent = newAgent();
        const {passkey} = await enrollPasskey(agent, adminToken, 'Admin Laptop');

        const listRes = await agent.get('/auth/passkey/list').set('Authorization', `Bearer ${adminToken}`);
        expect(listRes.status).toBe(200);
        expect(listRes.body).toHaveLength(1);
        expect(listRes.body[0]._id).toBe(passkey._id);
        expect(listRes.body[0].name).toBe('Admin Laptop');
        // No key material crosses the API boundary.
        expect(listRes.body[0].publicKey).toBeUndefined();
        expect(listRes.body[0].credentialID).toBeUndefined();

        const whoami = await agent.get('/users/whoami').set('Authorization', `Bearer ${adminToken}`);
        expect(whoami.status).toBe(200);
        expect(whoami.body.passkeyCount).toBe(1);
    });

    test('duplicate credential enrollment is rejected', async () => {
        const agent = newAgent();
        const {credential} = await enrollPasskey(agent, userToken, 'First');
        const optionsRes = await agent
            .post('/auth/passkey/register/options')
            .set('Authorization', `Bearer ${userToken}`)
            .send({});
        const attestation = createRegistrationResponse({
            rpId: 'localhost',
            origin: ISSUER_ORIGIN,
            challenge: optionsRes.body.challenge,
        }, credential);
        const verifyRes = await agent
            .post('/auth/passkey/register/verify')
            .set('Authorization', `Bearer ${userToken}`)
            .send({name: 'Second', attResp: attestation});
        expect(verifyRes.status).toBe(409);
    });

    test('passkeys can be renamed by their owner only', async () => {
        const agent = newAgent();
        const {passkey} = await enrollPasskey(agent, userToken, 'Before');

        const foreign = await request(server)
            .patch(`/auth/passkey/${passkey._id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({name: 'Hijacked'});
        expect(foreign.status).toBe(404);

        const own = await agent
            .patch(`/auth/passkey/${passkey._id}`)
            .set('Authorization', `Bearer ${userToken}`)
            .send({name: 'After'});
        expect(own.status).toBe(200);
        expect(own.body.passkey.name).toBe('After');
    });

    test('passkeys can be deleted by their owner only', async () => {
        const agent = newAgent();
        const {passkey} = await enrollPasskey(agent, userToken, 'Doomed');

        const foreign = await request(server)
            .delete(`/auth/passkey/${passkey._id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(foreign.status).toBe(404);

        const own = await agent
            .delete(`/auth/passkey/${passkey._id}`)
            .set('Authorization', `Bearer ${userToken}`);
        expect(own.status).toBe(200);
        const listRes = await agent.get('/auth/passkey/list').set('Authorization', `Bearer ${userToken}`);
        expect(listRes.body).toHaveLength(0);
    });

    test('a successful ceremony issues a loginToken that exchanges for a JWT session', async () => {
        const agent = newAgent();
        const {credential} = await enrollPasskey(agent, userToken, 'Phone');

        const verifyRes = await passkeyLoginToken(agent, credential);
        expect(verifyRes.status).toBe(200);
        expect(verifyRes.body.ok).toBe(true);
        expect(verifyRes.body.accountId).toBe(regularUserId);
        expect(verifyRes.body.userName).toBe('user');
        expect(typeof verifyRes.body.loginToken).toBe('string');

        const loginRes = await request(server)
            .post('/users/login')
            .send({passkeyLoginToken: verifyRes.body.loginToken});
        expect(loginRes.status).toBe(200);
        expect(loginRes.body.token).toBeDefined();
        expect(loginRes.body._id).toBe(regularUserId);
        expect(loginRes.body.userName).toBe('user');

        const whoami = await request(server)
            .get('/users/whoami')
            .set('Authorization', `Bearer ${loginRes.body.token}`);
        expect(whoami.status).toBe(200);
        expect(whoami.body._id).toBe(regularUserId);
    });

    test('a tampered loginToken is rejected on the JWT path', async () => {
        const agent = newAgent();
        const {credential} = await enrollPasskey(agent, userToken, 'Tamper');
        const verifyRes = await passkeyLoginToken(agent, credential);
        const parts = verifyRes.body.loginToken.split('.');
        parts[0] = Buffer.from(JSON.stringify({accountId: adminUserId, exp: Date.now() + 60000})).toString('base64url');
        const tampered = parts.join('.');

        const loginRes = await request(server)
            .post('/users/login')
            .send({passkeyLoginToken: tampered});
        expect(loginRes.status).toBe(401);
    });

    test('the non-discoverable path binds the named account to the credential owner', async () => {
        const agent = newAgent();
        const {credential: adminCredential} = await enrollPasskey(agent, adminToken, 'Admin Key');

        // The admin credential must not sign in as "user": the named
        // account is bound to the credential's owner.
        const adminOptions = await agent
            .post('/auth/passkey/authn/options')
            .send({username: 'admin'});
        const adminAssertion = createAssertionResponse({
            rpId: 'localhost',
            origin: ISSUER_ORIGIN,
            challenge: adminOptions.body.challenge,
            credential: adminCredential,
        });
        const wrongUser = await agent
            .post('/auth/passkey/authn/verify')
            .send({username: 'user', assertion: adminAssertion});
        expect(wrongUser.status).toBe(401);
        expect(wrongUser.body.error).toBe('Passkey sign-in failed');

        // The correct pairing still works.
        const correctOptions = await agent
            .post('/auth/passkey/authn/options')
            .send({username: 'admin'});
        const correctAssertion = createAssertionResponse({
            rpId: 'localhost',
            origin: ISSUER_ORIGIN,
            challenge: correctOptions.body.challenge,
            credential: adminCredential,
        });
        const correct = await agent
            .post('/auth/passkey/authn/verify')
            .send({username: 'admin', assertion: correctAssertion});
        expect(correct.status).toBe(200);
    });

    test('a challenge can only be redeemed once', async () => {
        const agent = newAgent();
        const {credential} = await enrollPasskey(agent, userToken, 'SingleUse');

        const optionsRes = await agent.post('/auth/passkey/authn/options').send({});
        const assertion = createAssertionResponse({
            rpId: 'localhost',
            origin: ISSUER_ORIGIN,
            challenge: optionsRes.body.challenge,
            credential,
        });
        const first = await agent.post('/auth/passkey/authn/verify').send({assertion});
        expect(first.status).toBe(200);
        const second = await agent.post('/auth/passkey/authn/verify').send({assertion});
        expect(second.status).toBe(400);
    });

    test('a signature counter rollback is rejected', async () => {
        const agent = newAgent();
        const {credential} = await enrollPasskey(agent, userToken, 'Counter');

        const first = await passkeyLoginToken(agent, credential);
        expect(first.status).toBe(200);

        // Replay with a stale (rolled back) counter.
        const optionsRes = await agent.post('/auth/passkey/authn/options').send({});
        const staleAssertion = createAssertionResponse({
            rpId: 'localhost',
            origin: ISSUER_ORIGIN,
            challenge: optionsRes.body.challenge,
            credential,
            signCount: 1,
        });
        const stale = await agent.post('/auth/passkey/authn/verify').send({assertion: staleAssertion});
        expect(stale.status).toBe(401);

        // A fresh assertion (advanced counter) still succeeds.
        const next = await passkeyLoginToken(agent, credential);
        expect(next.status).toBe(200);
    });

    test('an unknown credential id is rejected without detail', async () => {
        const agent = newAgent();
        const optionsRes = await agent.post('/auth/passkey/authn/options').send({});
        const stranger = generateVirtualCredential();
        const assertion = createAssertionResponse({
            rpId: 'localhost',
            origin: ISSUER_ORIGIN,
            challenge: optionsRes.body.challenge,
            credential: stranger,
        });
        const verifyRes = await agent.post('/auth/passkey/authn/verify').send({assertion});
        expect(verifyRes.status).toBe(401);
        expect(verifyRes.body.error).toBe('Passkey sign-in failed');
    });

    test('the full OIDC flow completes via passkey sign-in', async () => {
        // Enroll for a dedicated user via the JWT session.
        const agent = newAgent();
        const {credential} = await enrollPasskey(agent, adminToken, 'OIDC Key');

        const state = 'passkey-state';
        const nonce = 'passkey-nonce';
        const codeVerifier = crypto.randomBytes(48).toString('base64url');
        const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

        const authRes = await agent
            .get('/oidc/auth')
            .query({
                response_type: 'code',
                client_id: OIDC_CLIENT_ID,
                redirect_uri: OIDC_REDIRECT_URI,
                scope: 'openid profile email',
                state,
                nonce,
                code_challenge: codeChallenge,
                code_challenge_method: 'S256',
            })
            .redirects(0);
        expect(authRes.status).toBe(303);
        const interactionLocation = authRes.headers.location as string;

        // The login page offers the passkey section and the RP configuration.
        const pageRes = await agent.get(interactionLocation);
        expect(pageRes.status).toBe(200);
        expect(pageRes.text).toContain('Sign in with a passkey');
        expect(pageRes.text).toContain("const PASSKEY_RP_ID = 'localhost'");
        expect(pageRes.text).toContain('/auth/passkey/client.js');

        // Run the ceremony against the same agent (challenge cookie).
        const optionsRes = await agent.post('/auth/passkey/authn/options').send({});
        expect(optionsRes.status).toBe(200);
        const assertion = createAssertionResponse({
            rpId: 'localhost',
            origin: ISSUER_ORIGIN,
            challenge: optionsRes.body.challenge,
            credential,
        });
        const verifyRes = await agent.post('/auth/passkey/authn/verify').send({assertion});
        expect(verifyRes.status).toBe(200);
        const loginToken = verifyRes.body.loginToken;

        // Redeem the token through the interaction form POST.
        const loginRes = await agent
            .post(interactionLocation)
            .type('form')
            .send({__passkey_login: loginToken})
            .redirects(0);
        expect(loginRes.status).toBe(303);
        const resumeLocation = loginRes.headers.location as string;
        const resumeUrl = new URL(resumeLocation, OIDC_REDIRECT_URI);
        const resumeRes = await agent.get(resumeUrl.pathname + resumeUrl.search).redirects(0);
        expect(resumeRes.status).toBe(303);
        const callbackParams = new URL(resumeRes.headers.location as string, OIDC_REDIRECT_URI).searchParams;
        const code = callbackParams.get('code');
        expect(code).toBeTruthy();

        const tokenRes = await agent
            .post('/oidc/token')
            .type('form')
            .send({
                grant_type: 'authorization_code',
                code,
                client_id: OIDC_CLIENT_ID,
                redirect_uri: OIDC_REDIRECT_URI,
                code_verifier: codeVerifier,
            });
        expect(tokenRes.status).toBe(200);
        expect(tokenRes.body.access_token).toBeDefined();

        const userinfo = await agent
            .get('/oidc/userinfo')
            .set('Authorization', `Bearer ${tokenRes.body.access_token}`);
        expect(userinfo.status).toBe(200);
        expect(userinfo.body.sub).toBe(adminUserId);
    });

    test('a tampered loginToken is rejected by the OIDC interaction endpoint', async () => {
        const agent = newAgent();
        const {credential} = await enrollPasskey(agent, adminToken, 'Interaction Tamper');

        const authRes = await agent
            .get('/oidc/auth')
            .query({
                response_type: 'code',
                client_id: OIDC_CLIENT_ID,
                redirect_uri: OIDC_REDIRECT_URI,
                scope: 'openid profile',
                state: 'tamper-state',
                code_challenge: crypto.createHash('sha256').update('tamper-verifier-0000000000').digest('base64url'),
                code_challenge_method: 'S256',
            })
            .redirects(0);
        const interactionLocation = authRes.headers.location as string;

        const optionsRes = await agent.post('/auth/passkey/authn/options').send({});
        const assertion = createAssertionResponse({
            rpId: 'localhost',
            origin: ISSUER_ORIGIN,
            challenge: optionsRes.body.challenge,
            credential,
        });
        const verifyRes = await agent.post('/auth/passkey/authn/verify').send({assertion});

        const forged = Buffer.from(JSON.stringify({accountId: regularUserId, exp: Date.now() + 60000})).toString('base64url')
            + '.' + verifyRes.body.loginToken.split('.')[1];
        const loginRes = await agent
            .post(interactionLocation)
            .type('form')
            .send({__passkey_login: forged})
            .redirects(0);
        // Redirects back to the interaction with an error message.
        expect(loginRes.status).toBe(302);
        expect(loginRes.headers.location).toContain('error=');
    });

    test('password login still works when passkey endpoints are hit first (regression)', async () => {
        const loginRes = await request(server)
            .post('/users/login')
            .send({name: 'user', password: 'userpassword'});
        expect(loginRes.status).toBe(200);
        expect(loginRes.body.token).toBeDefined();
    });
});

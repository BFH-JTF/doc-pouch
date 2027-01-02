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
    OIDC_REGISTRATION_TOKEN,
} from '../setup/testSetup.js';
import type {I_UserEntry} from 'docpouch-client';

// Tests for the RP-facing group memberships (`oidcGroups` user field) and
// the `groups` OIDC scope. These memberships are deliberately separate from
// the document-sharing `group`/`department` fields, which are never emitted
// to relying parties. The `groups` claim must be present exactly when the
// scope was granted (always an array), and manageable only by super-admins.

const CLIENT_REDIRECT_URI = 'http://localhost:3032/groups-callback';

type PkcePair = {
    codeVerifier: string;
    codeChallenge: string;
};

function generatePkce(): PkcePair {
    const codeVerifier = crypto.randomBytes(48).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    return {codeVerifier, codeChallenge};
}

function decodeJwt(token: string): Record<string, any> {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}

async function registerThirdPartyClient(server: Server): Promise<string> {
    const res = await request(server)
        .post('/oidc/reg')
        .set('Authorization', `Bearer ${OIDC_REGISTRATION_TOKEN}`)
        .send({
            client_name: 'Groups Test App',
            redirect_uris: [CLIENT_REDIRECT_URI],
            post_logout_redirect_uris: [CLIENT_REDIRECT_URI],
            grant_types: ['authorization_code'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
            application_type: 'web',
        });

    expect(res.status).toBe(201);
    return res.body.client_id as string;
}

async function startAuthorization(agent: SuperAgentTest, clientId: string, scope: string, pkce: PkcePair): Promise<string> {
    const res = await agent
        .get('/oidc/auth')
        .query({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: CLIENT_REDIRECT_URI,
            scope,
            state: 'groups-test-state',
            nonce: 'groups-test-nonce',
            code_challenge: pkce.codeChallenge,
            code_challenge_method: 'S256',
        })
        .redirects(0);

    expect(res.status).toBe(303);
    const location = res.headers.location as string;
    expect(location).toMatch(/^\/interaction\//);
    return location;
}

// Full interactive round for the dynamic client: login, consent (Allow),
// code exchange. Returns the token endpoint response body.
//
// The provider is configured with conformIdTokenClaims: false, so scope-
// mapped claims (sub/name/email/groups/...) are served twice: by
// /oidc/userinfo and duplicated into the ID token. Tests assert both.
async function runFlow(
    agent: SuperAgentTest,
    clientId: string,
    scope: string,
    credentials: {name: string; password: string}
): Promise<any> {
    const pkce = generatePkce();
    const interactionPath = await startAuthorization(agent, clientId, scope, pkce);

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

    // Consent screen must describe the groups scope in plain language.
    const consentPage = await agent.get(consentPath).redirects(0);
    expect(consentPage.status).toBe(200);
    if (scope.includes('groups')) {
        expect(consentPage.text).toContain('Receive your group memberships');
    }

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

    const tokenRes = await agent
        .post('/oidc/token')
        .type('form')
        .send({
            grant_type: 'authorization_code',
            code,
            client_id: clientId,
            redirect_uri: CLIENT_REDIRECT_URI,
            code_verifier: pkce.codeVerifier,
        });
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.body).toHaveProperty('access_token');
    expect(tokenRes.body).toHaveProperty('id_token');
    return tokenRes.body;
}

describe('OIDC groups scope (RP-facing group memberships)', () => {
    let server: Server;
    let dataManager: NeDbWrapper;
    let networkManager: NetworkManager;
    let restoreEnv: () => void;
    let regularUser: I_UserEntry;
    let adminUser: I_UserEntry;
    let adminToken: string;
    let userToken: string;
    let thirdPartyClientId: string;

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
        regularUser = users.regularUser;
        adminUser = users.adminUser;
        adminToken = users.adminToken;
        userToken = users.userToken;
        thirdPartyClientId = await registerThirdPartyClient(server);
    });

    describe('claim emission', () => {
        test('groups scope granted: memberships appear in userinfo and the id_token', async () => {
            await dataManager.updateUser(regularUser._id as string, {
                oidcGroups: ['toolchain-editors', 'lab-data-users'],
            } as any);

            const agent = request.agent(server);
            const tokens = await runFlow(agent, thirdPartyClientId, 'openid groups', {
                name: 'user',
                password: 'userpassword',
            });

            // conformIdTokenClaims: false: the claims for granted scopes are
            // served both at userinfo and in the id_token.
            const idClaims = decodeJwt(tokens.id_token);
            expect(idClaims.sub).toBe(regularUser?._id);
            expect(idClaims.groups).toEqual(['toolchain-editors', 'lab-data-users']);

            const userinfoRes = await agent
                .get('/oidc/userinfo')
                .set('Authorization', `Bearer ${tokens.access_token}`);
            expect(userinfoRes.status).toBe(200);
            expect(userinfoRes.body.sub).toBe(regularUser?._id);
            expect(userinfoRes.body.groups).toEqual(['toolchain-editors', 'lab-data-users']);
        });

        test('profile and email scopes emit the standard claims (userinfo and id_token)', async () => {
            const agent = request.agent(server);
            const tokens = await runFlow(agent, thirdPartyClientId, 'openid profile email', {
                name: 'user',
                password: 'userpassword',
            });

            const idClaims = decodeJwt(tokens.id_token);
            const userinfoRes = await agent
                .get('/oidc/userinfo')
                .set('Authorization', `Bearer ${tokens.access_token}`);
            expect(userinfoRes.status).toBe(200);

            for (const claims of [idClaims, userinfoRes.body]) {
                // The login username is DocPouch's only name concept, so it
                // feeds both `name` and `preferred_username`.
                expect(claims.name).toBe('user');
                expect(claims.preferred_username).toBe('user');
                expect(claims.email).toBe('user@example.com');
                // Mailbox reachability is enforced at user creation, so the
                // address is emitted as verified.
                expect(claims.email_verified).toBe(true);
                // The users store stamps updatedAt on every create/update;
                // the claim mirrors it as a UNIX-seconds number.
                expect(typeof claims.updated_at).toBe('number');
                expect(claims.updated_at).toBeGreaterThan(0);
            }
        });

        test('profile scope granted without email scope: email claims are absent', async () => {
            const agent = request.agent(server);
            const tokens = await runFlow(agent, thirdPartyClientId, 'openid profile', {
                name: 'user',
                password: 'userpassword',
            });

            const idClaims = decodeJwt(tokens.id_token);
            const userinfoRes = await agent
                .get('/oidc/userinfo')
                .set('Authorization', `Bearer ${tokens.access_token}`);
            expect(userinfoRes.status).toBe(200);

            expect(idClaims.preferred_username).toBe('user');
            expect(userinfoRes.body.preferred_username).toBe('user');
            expect(idClaims.email).toBeUndefined();
            expect(idClaims.email_verified).toBeUndefined();
            expect(userinfoRes.body.email).toBeUndefined();
            expect(userinfoRes.body.email_verified).toBeUndefined();
        });

        test('groups scope not requested: no groups claim on userinfo', async () => {
            await dataManager.updateUser(regularUser._id as string, {
                oidcGroups: ['toolchain-editors'],
            } as any);

            const agent = request.agent(server);
            const tokens = await runFlow(agent, thirdPartyClientId, 'openid profile email', {
                name: 'user',
                password: 'userpassword',
            });

            const userinfoRes = await agent
                .get('/oidc/userinfo')
                .set('Authorization', `Bearer ${tokens.access_token}`);
            expect(userinfoRes.status).toBe(200);
            expect(userinfoRes.body.groups).toBeUndefined();
        });

        test('empty memberships: groups claim is present with an empty array', async () => {
            const agent = request.agent(server);
            const tokens = await runFlow(agent, thirdPartyClientId, 'openid groups', {
                name: 'user',
                password: 'userpassword',
            });

            const userinfoRes = await agent
                .get('/oidc/userinfo')
                .set('Authorization', `Bearer ${tokens.access_token}`);
            expect(userinfoRes.status).toBe(200);
            expect(userinfoRes.body.groups).toEqual([]);
        });

        test('document-sharing group/department values are never emitted', async () => {
            // The test user shares group "Users" and department "IT" with the
            // document-sharing concept; those must never surface.
            await dataManager.updateUser(regularUser._id as string, {
                oidcGroups: ['toolchain-editors'],
            } as any);

            const agent = request.agent(server);
            const tokens = await runFlow(agent, thirdPartyClientId, 'openid groups', {
                name: 'user',
                password: 'userpassword',
            });

            const idClaims = decodeJwt(tokens.id_token);
            const serialized = JSON.stringify(idClaims);
            expect(idClaims).not.toHaveProperty('department');
            expect(idClaims).not.toHaveProperty('group');
            expect(serialized).not.toContain('"Users"');
            expect(serialized).not.toContain('"IT"');

            const userinfoRes = await agent
                .get('/oidc/userinfo')
                .set('Authorization', `Bearer ${tokens.access_token}`);
            expect(userinfoRes.status).toBe(200);
            expect(userinfoRes.body).not.toHaveProperty('department');
            expect(userinfoRes.body).not.toHaveProperty('group');
        });
    });

    describe('membership management via the users API', () => {
        test('whoami returns the own memberships', async () => {
            await dataManager.updateUser(regularUser._id as string, {
                oidcGroups: ['toolchain-editors'],
            } as any);

            const response = await request(server)
                .get('/users/whoami')
                .set('Authorization', `Bearer ${userToken}`);

            expect(response.status).toBe(200);
            expect(response.body.oidcGroups).toEqual(['toolchain-editors']);
        });

        test('whoami returns an empty list when no memberships were stored', async () => {
            const response = await request(server)
                .get('/users/whoami')
                .set('Authorization', `Bearer ${userToken}`);

            expect(response.status).toBe(200);
            expect(response.body.oidcGroups).toEqual([]);
        });

        test('user creation with oidcGroups persists the list', async () => {
            const response = await request(server)
                .post('/users/create')
                .set('Authorization', `Bearer ${adminToken}`)
                .send({
                    name: 'memberly',
                    password: 'password123',
                    email: 'memberly@example.com',
                    department: 'IT',
                    group: 'Users',
                    isAdmin: false,
                    oidcGroups: ['toolchain-editors', ' lab-data-users '],
                });

            expect(response.status).toBe(200);

            const list = await request(server)
                .get('/users/list')
                .set('Authorization', `Bearer ${adminToken}`);
            const created = list.body.find((u: any) => u.name === 'memberly');
            expect(created).toBeDefined();
            // Entries are trimmed; duplicates are dropped.
            expect(created.oidcGroups).toEqual(['toolchain-editors', 'lab-data-users']);
        });

        test('super-admin update replaces the whole list; empty array clears it', async () => {
            await dataManager.updateUser(regularUser._id as string, {
                oidcGroups: ['one', 'two'],
            } as any);

            const replace = await request(server)
                .patch(`/users/update/${regularUser._id}`)
                .set('Authorization', `Bearer ${adminToken}`)
                .send({oidcGroups: ['three']});
            expect(replace.status).toBe(200);

            let who = await request(server)
                .get('/users/whoami')
                .set('Authorization', `Bearer ${userToken}`);
            expect(who.body.oidcGroups).toEqual(['three']);

            const clear = await request(server)
                .patch(`/users/update/${regularUser._id}`)
                .set('Authorization', `Bearer ${adminToken}`)
                .send({oidcGroups: []});
            expect(clear.status).toBe(200);

            who = await request(server)
                .get('/users/whoami')
                .set('Authorization', `Bearer ${userToken}`);
            expect(who.body.oidcGroups).toEqual([]);
        });

        test('self-update with oidcGroups is rejected even for the own account', async () => {
            const response = await request(server)
                .patch(`/users/update/${regularUser._id}`)
                .set('Authorization', `Bearer ${userToken}`)
                .send({oidcGroups: ['self-promoted']});

            // #186 follow-up: authenticated privilege-change denial → 403.
            expect(response.status).toBe(403);

            const who = await request(server)
                .get('/users/whoami')
                .set('Authorization', `Bearer ${userToken}`);
            expect(who.body.oidcGroups).toEqual([]);
        });

        test('regular user cannot set memberships on another account', async () => {
            const response = await request(server)
                .patch(`/users/update/${adminUser._id}`)
                .set('Authorization', `Bearer ${userToken}`)
                .send({oidcGroups: ['nope']});

            // #186 follow-up: authenticated privilege-change denial → 403.
            expect(response.status).toBe(403);
        });
    });
});

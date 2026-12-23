import request from 'supertest';
import {Server} from 'http';
import {
    setupOidcTestServer,
    createTestUsers,
    cleanupTestDatabase,
    closeOidcTestServer,
} from '../setup/testSetup.js';
import NeDbWrapper from '../../src/srv/NeDbWrapper.js';

/**
 * Rate-limit budget regression tests for the passkey endpoints (found in
 * production testing: /auth/passkey/authn/options shared the 5/15m login
 * budget, so a handful of UI clicks 429'd the ceremony preparation).
 *
 * These tests run with rate limiting ENABLED (the file toggles
 * RATE_LIMIT_DISABLED itself and restores it afterwards — the global
 * jestSetup default disables limiting for the other suites). Each Jest
 * test file gets a fresh module registry, so the limiter counters start
 * at zero here.
 *
 * Expected budgets (defaults, no RATE_LIMIT_MAX override):
 *   - /auth/passkey/authn/options: 20/15m (dedicated)
 *   - /auth/passkey/authn/verify:  15/15m (dedicated) + 30/15m IP-wide auth cap
 */

let dataManager: NeDbWrapper;
let server: Server;
let restoreEnv: () => void;

beforeAll(async () => {
    // Enable rate limiting for THIS suite only; skip is evaluated per
    // request, and jestSetup.cts re-arms 'true' for the following files
    // (we restore it in afterAll regardless).
    process.env.RATE_LIMIT_DISABLED = 'false';
    const setup = await setupOidcTestServer();
    dataManager = setup.dataManager;
    server = setup.server;
    restoreEnv = setup.restoreEnv;
});

beforeEach(async () => {
    // Fresh users per test (the auto-created initial admin conflicts with
    // createTestUsers otherwise), exactly like the other HTTP suites.
    await cleanupTestDatabase(dataManager);
    await createTestUsers(dataManager);
});

afterAll(async () => {
    await cleanupTestDatabase(dataManager);
    await closeOidcTestServer(server);
    restoreEnv();
    process.env.RATE_LIMIT_DISABLED = 'true';
});

describe('passkey endpoint rate-limit budgets', () => {
    test('challenge preparation stays available beyond the login budget (20/15m, was 5/15m)', async () => {
        // 8 ceremonies' worth of preparation: under the old wiring the
        // shared authRateLimiter (max 5, IP-keyed for usernameless bodies)
        // would 429 request #6. With the dedicated budget all succeed.
        for (let attempt = 1; attempt <= 8; attempt++) {
            const response = await request(server).post('/auth/passkey/authn/options').send({});
            expect(response.status).toBe(200);
        }
    });

    test('verification keeps a dedicated brute-force budget (15/15m)', async () => {
        // Malformed bodies: the limiter counts every request regardless of
        // the handler outcome, so the first 15 attempts answer 400 (bad
        // body) and #16 trips the dedicated limiter with 429.
        for (let attempt = 1; attempt <= 15; attempt++) {
            const response = await request(server).post('/auth/passkey/authn/verify').send({assertion: {garbage: true}});
            expect(response.status).toBe(400);
        }
        const exhausted = await request(server).post('/auth/passkey/authn/verify').send({assertion: {garbage: true}});
        expect(exhausted.status).toBe(429);
    });
});

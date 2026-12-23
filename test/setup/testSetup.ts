import {Server} from 'http';
import NetworkManager from '../../src/srv/NetworkManager.js';
import NeDbWrapper from '../../src/srv/NeDbWrapper.js';
import EmailService from '../../src/srv/EmailService.js';
import {clearAllOidcData, initOidcDatabases, closeOidcDatabases, seedInitialAccessToken} from '../../src/srv/OidcAdapter.js';
import winston from 'winston';
import {Writable} from 'stream';
import type {I_CorsOption} from '../../src/types.js';
import type {I_UserCreation, I_UserEntry, I_WsMessage} from 'docpouch-client';
import {JWTOptions} from '../../src/srv/webTokenStuff.js';
import path from 'path';
import fs from 'fs';
import os from 'os';
import jwt from 'jsonwebtoken';
import request from "supertest";
import type {Socket} from "socket.io-client";

const testLogger = winston.createLogger({
    level: 'debug',
    transports: [
        new winston.transports.File({filename: path.join('log', 'test.log')}),
        new winston.transports.Console()
    ]
});

if (!fs.existsSync('log')) {
    fs.mkdirSync('log', {recursive: true});
}

const TEST_PORT = 3031;
const OIDC_TEST_PORT = 3032;
const OIDC_TEST_ISSUER = `http://localhost:${OIDC_TEST_PORT}/oidc`;
const OIDC_TEST_CLIENT_ID = 'docpouch-admin-ui';
const OIDC_TEST_REDIRECT_URI = `http://localhost:${OIDC_TEST_PORT}/`;
const OIDC_TEST_POST_LOGOUT_URI = `http://localhost:${OIDC_TEST_PORT}/`;
const OIDC_TEST_REGISTRATION_TOKEN = 'docpouch-oidc-test-registration-token';
const OIDC_TEST_COOKIE_KEY = 'docpouch-oidc-test-cookie-key';

/**
 * Creates a dedicated winston logger backed by an in-memory buffer of
 * `{level, message, ...meta}` entries. Tests use this to assert that
 * specific log lines were emitted at a specific level.
 */
export function createMemoryTestLogger(level: string = 'debug'): { logger: winston.Logger, entries: any[] } {
    const entries: any[] = [];
    const memoryStream = new Writable({
        write(chunk: Buffer | string, _encoding: string, callback: (error?: Error | null) => void) {
            const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
            for (const line of text.split(/\r?\n/)) {
                if (line.length === 0) continue;
                try {
                    entries.push(JSON.parse(line));
                } catch {
                    entries.push({level, message: line});
                }
            }
            callback();
        }
    });
    const memoryTransport = new winston.transports.Stream({
        stream: memoryStream
    });
    const logger = winston.createLogger({
        level,
        format: winston.format.combine(
            winston.format.timestamp(),
            winston.format.json()
        ),
        transports: [memoryTransport]
    });
    return {logger, entries};
}

/**
 * Creates a test server instance
 * @returns {Promise<{networkManager: NetworkManager, dataManager: NeDbWrapper, server: Server}>}
 */
export async function setupTestServer(options: { anonymousDocumentsEnabled?: boolean } = {}) {
    const dataManager = new NeDbWrapper(testLogger, {inMemoryOnly: true}, {anonymousDocumentsEnabled: options.anonymousDocumentsEnabled});

    // Wait for database initialization to complete before starting tests
    await dataManager.waitForInitialization();

    const emailService = new EmailService(null, testLogger, 'http://localhost:3031');
    dataManager.setEmailService(emailService);

    // Let NetworkManager create and listen on its own server instance
    const corsOptions = {
        origin: `http://localhost:${TEST_PORT}`,
        credentials: true
    };
    const networkManager = new NetworkManager(testLogger, dataManager, TEST_PORT, corsOptions, {anonymousDocumentsEnabled: options.anonymousDocumentsEnabled}, emailService);

    // Wait briefly to let the server start
    await new Promise(resolve => setTimeout(resolve, 100));
    // Return the server that NetworkManager created
    return {networkManager, dataManager, server: networkManager.webServer};
}

// Secret key for JWT generation — matches the deterministic secret pinned
// in jestSetup.cts (the server reads the same environment variable).
const JWT_SECRET = process.env.JWT_SECRET as string;

/**
 * Creates test users for testing
 * @param {NeDbWrapper} dataManager - The database manager
 * @returns {Promise<{adminUser: any, regularUser: any, adminToken: string, userToken: string}>}
 */
export async function createTestUsers(dataManager: NeDbWrapper) {
    const adminUser: I_UserCreation = {
        name: 'admin',
        password: 'adminpassword',
        email: 'admin@example.com',
        department: 'IT',
        group: 'Admins',
        isAdmin: true
    };

    const regularUser: I_UserCreation = {
        name: 'user',
        password: 'userpassword',
        email: 'user@example.com',
        department: 'IT',
        group: 'Users',
        isAdmin: false
    };

    const createdAdminUser = await dataManager.createUser(adminUser);
    const createdRegularUser = await dataManager.createUser(regularUser);

    // Tokens are signed exactly the way the server signs them (algorithm
    // and issuer are pinned by the verify options — see #119).
    const adminToken = jwt.sign({id: createdAdminUser._id, isAdmin: true}, JWT_SECRET, {...JWTOptions.settings});
    const userToken = jwt.sign({id: createdRegularUser._id, isAdmin: false}, JWT_SECRET, {...JWTOptions.settings});

    return {
        adminUser: createdAdminUser,
        regularUser: createdRegularUser,
        adminToken,
        userToken
    };
}

export function generateToken(user: I_UserEntry) {
    return jwt.sign({id: user._id, isAdmin: false}, JWT_SECRET, {...JWTOptions.settings})
}

/**
 * Cleans up the test database
 * @param {NeDbWrapper} dataManager - The database manager
 */
export async function cleanupTestDatabase(dataManager: NeDbWrapper) {
    // Remove all records from NeDB collections
    await dataManager.users.remove({});
    await dataManager.documents.remove({});
    await dataManager.structures.remove({});
    await dataManager.types.remove({});
    await dataManager.passkeys.remove({});
}

export const authenticatedRequest = (server: Server, token: string) => {
    return {
        get: (url: string) => request(server).get(url).set('Authorization', `Bearer ${token}`),
        post: (url: string, body?: any) => {
            const req = request(server).post(url).set('Authorization', `Bearer ${token}`);
            return body !== undefined ? req.send(body) : req;
        },
        patch: (url: string, body?: any) => {
            const req = request(server).patch(url).set('Authorization', `Bearer ${token}`);
            return body !== undefined ? req.send(body) : req;
        },
        delete: (url: string) => request(server).delete(url).set('Authorization', `Bearer ${token}`),
    };
};

export const waitForEvent = (socket: Socket, eventName: string, timeout = 5000) => {
    return new Promise<I_WsMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`Timeout waiting for event: ${eventName}`));
        }, timeout);

        socket.once(eventName, (data) => {
            clearTimeout(timer);
            resolve(data);
        });
    });
};

/**
 * Closes the test server and cleans up OIDC databases
 */
export async function closeOidcTestServer(target: NetworkManager | Server): Promise<void> {
    await closeTestServer(target);
    await closeOidcDatabases();
}

/**
 * Closes the test server
 */
export function closeTestServer(target: NetworkManager | Server) {
    return new Promise<void>((resolve) => {
        if (target instanceof NetworkManager) {
            target.stop().then(() => resolve());
        } else {
            target.close(() => resolve());
        }
    });
}

export const API_BASE_URL = `http://localhost:${TEST_PORT}`;

export const OIDC_ISSUER_URL = OIDC_TEST_ISSUER;
export const OIDC_CLIENT_ID = OIDC_TEST_CLIENT_ID;
export const OIDC_REDIRECT_URI = OIDC_TEST_REDIRECT_URI;
export const OIDC_POST_LOGOUT_URI = OIDC_TEST_POST_LOGOUT_URI;
export const OIDC_REGISTRATION_TOKEN = OIDC_TEST_REGISTRATION_TOKEN;

/**
 * Snapshot of OIDC-related environment variables so a test can temporarily
 * override them and restore the originals afterwards.
 */
type OidcEnvSnapshot = {
    OIDC_ISSUER?: string;
    OIDC_REDIRECT_URI?: string;
    OIDC_POST_LOGOUT_REDIRECT_URI?: string;
    OIDC_REGISTRATION_TOKEN?: string;
    OIDC_COOKIE_KEY?: string;
    OIDC_COOKIE_SECURE?: string;
};

function snapshotOidcEnv(): OidcEnvSnapshot {
    return {
        OIDC_ISSUER: process.env.OIDC_ISSUER,
        OIDC_REDIRECT_URI: process.env.OIDC_REDIRECT_URI,
        OIDC_POST_LOGOUT_REDIRECT_URI: process.env.OIDC_POST_LOGOUT_REDIRECT_URI,
        OIDC_REGISTRATION_TOKEN: process.env.OIDC_REGISTRATION_TOKEN,
        OIDC_COOKIE_KEY: process.env.OIDC_COOKIE_KEY,
        OIDC_COOKIE_SECURE: process.env.OIDC_COOKIE_SECURE,
    };
}

function restoreOidcEnv(snapshot: OidcEnvSnapshot): void {
    for (const [key, value] of Object.entries(snapshot)) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }
}

function applyOidcTestEnv(): void {
    process.env.OIDC_ISSUER = OIDC_TEST_ISSUER;
    process.env.OIDC_REDIRECT_URI = OIDC_TEST_REDIRECT_URI;
    process.env.OIDC_POST_LOGOUT_REDIRECT_URI = OIDC_TEST_POST_LOGOUT_URI;
    process.env.OIDC_REGISTRATION_TOKEN = OIDC_TEST_REGISTRATION_TOKEN;
    process.env.OIDC_COOKIE_KEY = OIDC_TEST_COOKIE_KEY;
    process.env.OIDC_COOKIE_SECURE = 'false';
}

/**
 * Creates a test server instance preconfigured for OIDC interactive-flow tests.
 * The OIDC adapter is initialized in-memory so it never touches disk and
 * starts from a clean state. The OIDC-related environment variables are
 * temporarily overridden to point at the test port and a `restoreEnv` helper
 * is returned to undo the override.
 */
export async function setupOidcTestServer() {
    const envSnapshot = snapshotOidcEnv();
    applyOidcTestEnv();

    initOidcDatabases(path.join(os.tmpdir(), `docpouch-oidc-test-${process.pid}-${Date.now()}`), true);
    await clearAllOidcData();

    const dataManager = new NeDbWrapper(testLogger, {inMemoryOnly: true});
    await dataManager.waitForInitialization();

    const emailService = new EmailService(null, testLogger, `http://localhost:${OIDC_TEST_PORT}`);
    dataManager.setEmailService(emailService);

    const corsOptions: I_CorsOption = {
        origin: `http://localhost:${OIDC_TEST_PORT}`,
        allowedHeaders: 'Content-Type, Authorization, X-Socket-ID'
    };
    const networkManager = new NetworkManager(testLogger, dataManager, OIDC_TEST_PORT, corsOptions, {}, emailService);
    await new Promise(resolve => setTimeout(resolve, 100));

    return {
        networkManager,
        dataManager,
        server: networkManager.webServer,
        issuer: OIDC_TEST_ISSUER,
        clientId: OIDC_TEST_CLIENT_ID,
        redirectUri: OIDC_TEST_REDIRECT_URI,
        postLogoutRedirectUri: OIDC_TEST_POST_LOGOUT_URI,
        registrationToken: OIDC_TEST_REGISTRATION_TOKEN,
        restoreEnv: () => restoreOidcEnv(envSnapshot)
    };
}

/**
 * Wipes the OIDC state (sessions, grants, dynamic clients, etc.) without
 * tearing down the server. The static admin UI client is re-seeded by the
 * OIDC provider on the next call to `/api/oidc-client-config`. The bootstrap
 * dynamic-registration token (oidc-provider runs in adapter-backed
 * initialAccessToken mode) is restored right away so `POST /oidc/reg` keeps
 * accepting it, exactly as the Server does at startup.
 */
export async function cleanupOidcState(): Promise<void> {
    await clearAllOidcData();
    const bootstrapToken = process.env.OIDC_REGISTRATION_TOKEN?.trim();
    if (bootstrapToken) {
        await seedInitialAccessToken(bootstrapToken);
    }
}
/**
 * MCP over streamable HTTP requires the client to accept both
 * application/json and text/event-stream, and the transport may answer
 * tools/call as an SSE stream. These helpers send the required Accept
 * header and unwrap the JSON-RPC message, so MCP assertions actually
 * exercise the server instead of passing vacuously on a 406 response.
 */
export function mcpRequest(server: Server, method: string, params: any, token: string) {
    return request(server)
        .post('/mcp')
        .send({
            jsonrpc: '2.0',
            id: 1,
            method,
            params,
        })
        .set('Authorization', `Bearer ${token}`)
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json');
}

export function parseMcpBody(response: any): any {
    const text = typeof response?.text === 'string' ? response.text : '';
    if (text.includes('data:')) {
        const dataLine = text.split('\n')
            .map((line: string) => line.trim())
            .filter((line: string) => line.startsWith('data:'))
            .pop();
        return JSON.parse(dataLine!.slice('data:'.length).trim());
    }
    return typeof response?.body === 'object' && response?.body !== null ? response.body : JSON.parse(text);
}

export async function mcpToolCall(server: Server, token: string, name: string, args: any): Promise<{text: string, isError: boolean}> {
    const response = await mcpRequest(server, 'tools/call', {name, arguments: args}, token);
    expect(response.status).toBe(200);
    const body = parseMcpBody(response);
    if (!body?.result) {
        throw new Error(`MCP ${name} response lacked result: ${JSON.stringify(body).slice(0, 300)}`);
    }
    return {text: body.result?.content?.[0]?.text ?? '', isError: Boolean(body.result.isError)};
}

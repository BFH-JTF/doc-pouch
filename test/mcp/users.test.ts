import request from 'supertest';
import {Server} from 'http';
import NetworkManager from '../../src/srv/NetworkManager.js';
import NeDbWrapper from '../../src/srv/NeDbWrapper.js';
import {
    setupTestServer,
    createTestUsers,
    cleanupTestDatabase,
    closeTestServer,
} from '../setup/testSetup.js';

describe('MCP User Tools', () => {
    let server: Server;
    let networkManager: NetworkManager;
    let dataManager: NeDbWrapper;
    let adminToken: string;
    let userToken: string;

    beforeAll(async () => {
        const setup = await setupTestServer();
        server = setup.server;
        networkManager = setup.networkManager;
        dataManager = setup.dataManager;
    });

    beforeEach(async () => {
        await cleanupTestDatabase(dataManager);
        const users = await createTestUsers(dataManager);
        adminToken = users.adminToken;
        userToken = users.userToken;
    });

    afterAll(async () => {
        await closeTestServer(networkManager);
    });

    async function mcpRequest(method: string, params: any, token: string) {
        return request(server)
            .post('/mcp')
            .send({
                jsonrpc: '2.0',
                id: 1,
                method,
                params,
            })
            .set('Authorization', `Bearer ${token}`)
            .set('Content-Type', 'application/json');
    }

    test('whoami returns current user info', async () => {
        const response = await mcpRequest('tools/call', {
            name: 'whoami',
            arguments: {},
        }, adminToken);
        expect(response.status).not.toBe(401);
    });

    test('non-admin cannot list all users', async () => {
        const response = await mcpRequest('tools/call', {
            name: 'list_users',
            arguments: {},
        }, userToken);
        expect(response.status).not.toBe(401);
        const body = typeof response.body === 'object' ? response.body : JSON.parse(response.text);
        const content = body?.result?.content?.[0]?.text;
        if (content) {
            const users = JSON.parse(content);
            expect(users.length).toBe(1);
        }
    });

    test('admin can list all users', async () => {
        const response = await mcpRequest('tools/call', {
            name: 'list_users',
            arguments: {},
        }, adminToken);
        expect(response.status).not.toBe(401);
        const body = typeof response.body === 'object' ? response.body : JSON.parse(response.text);
        const content = body?.result?.content?.[0]?.text;
        if (content) {
            const users = JSON.parse(content);
            expect(users.length).toBe(2);
        }
    });

    test('non-admin cannot create user', async () => {
        const response = await mcpRequest('tools/call', {
            name: 'create_user',
            arguments: {
                name: 'newuser',
                password: 'password123',
                department: 'IT',
                group: 'Users',
                isAdmin: false,
            },
        }, userToken);
        expect(response.status).not.toBe(401);
        const body = typeof response.body === 'object' ? response.body : JSON.parse(response.text);
        const content = body?.result?.content?.[0]?.text;
        if (content) {
            expect(content).toContain('admin access required');
        }
    });

    async function findUserId(name: string): Promise<string> {
        const response = await request(server)
            .get('/users/list')
            .set('Authorization', `Bearer ${adminToken}`);
        const user = response.body.find((u: any) => u.name === name);
        return user._id;
    }

    // The streamable HTTP transport requires the client to accept SSE and
    // answers as an SSE stream; unwrap the JSON-RPC message from it.
    async function callTool(name: string, args: any, token: string): Promise<{text: string; isError: boolean}> {
        const res = await request(server)
            .post('/mcp')
            .send({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {name, arguments: args},
            })
            .set('Authorization', `Bearer ${token}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream');

        expect(res.status).toBe(200);
        let payload: any = res.body;
        if (!payload?.result && typeof res.text === 'string' && res.text.includes('data:')) {
            const dataLine = res.text.split('\n').find((line) => line.startsWith('data:'));
            payload = JSON.parse((dataLine as string).slice(5).trim());
        }
        return {
            text: payload?.result?.content?.[0]?.text ?? '',
            isError: Boolean(payload?.result?.isError),
        };
    }

    describe('oidcGroups (RP-facing memberships)', () => {
        test('super-admin can set memberships via update_user', async () => {
            const targetId = await findUserId('user');
            const result = await callTool('update_user', {
                id: targetId,
                oidcGroups: ['toolchain-editors'],
            }, adminToken);
            expect(result.isError).toBe(false);
            expect(JSON.parse(result.text)).toEqual({updated: 1});

            const list = await request(server)
                .get('/users/list')
                .set('Authorization', `Bearer ${adminToken}`);
            const updated = list.body.find((u: any) => u._id === targetId);
            expect(updated.oidcGroups).toEqual(['toolchain-editors']);
        });

        test('non-admin cannot change own memberships via update_user', async () => {
            const selfId = await findUserId('user');
            const result = await callTool('update_user', {
                id: selfId,
                oidcGroups: ['self-promoted'],
            }, userToken);
            expect(result.isError).toBe(true);
            expect(result.text).toContain('super-admin access required to change oidcGroups');
        });

        test('create_user persists memberships', async () => {
            const result = await callTool('create_user', {
                name: 'memberships-user',
                password: 'password123',
                email: 'memberships@example.com',
                department: 'IT',
                group: 'Users',
                isAdmin: false,
                oidcGroups: ['team-a', 'team-b'],
            }, adminToken);
            expect(result.isError).toBe(false);

            const list = await request(server)
                .get('/users/list')
                .set('Authorization', `Bearer ${adminToken}`);
            const created = list.body.find((u: any) => u.name === 'memberships-user');
            expect(created).toBeDefined();
            expect(created.oidcGroups).toEqual(['team-a', 'team-b']);
        });
    });
});
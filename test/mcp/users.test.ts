import request from 'supertest';
import {Server} from 'http';
import NetworkManager from '../../src/srv/NetworkManager.js';
import NeDbWrapper from '../../src/srv/NeDbWrapper.js';
import {
    setupTestServer,
    createTestUsers,
    cleanupTestDatabase,
    closeTestServer,
    mcpToolCall,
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
        const {text, isError} = await mcpToolCall(server, adminToken, 'whoami', {});
        expect(isError).toBe(false);
        expect(JSON.parse(text).name).toBe('admin');
    });

    test('non-admin cannot list all users', async () => {
        const {text, isError} = await mcpToolCall(server, userToken, 'list_users', {});
        expect(isError).toBe(false);
        const users = JSON.parse(text);
        expect(users.length).toBe(1);
        expect(users[0].name).toBe('user');
    });

    test('admin can list all users', async () => {
        const {text, isError} = await mcpToolCall(server, adminToken, 'list_users', {});
        expect(isError).toBe(false);
        const users = JSON.parse(text);
        expect(users.length).toBe(2);
    });

    test('non-admin cannot create user', async () => {
        const {text, isError} = await mcpToolCall(server, userToken, 'create_user', {
            name: 'newuser',
            password: 'password123',
            email: 'newuser@example.com',
            department: 'IT',
            group: 'Users',
            isAdmin: false,
        });
        expect(isError).toBe(true);
        expect(text).toContain('admin access required');
    });

    async function findUserId(name: string): Promise<string> {
        const response = await request(server)
            .get('/users/list')
            .set('Authorization', `Bearer ${adminToken}`);
        const user = response.body.find((u: any) => u.name === name);
        return user._id;
    }

    describe('oidcGroups (RP-facing memberships)', () => {
        test('super-admin can set memberships via update_user', async () => {
            const targetId = await findUserId('user');
            const result = await mcpToolCall(server, adminToken, 'update_user', {
                id: targetId,
                oidcGroups: ['toolchain-editors'],
            });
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
            const result = await mcpToolCall(server, userToken, 'update_user', {
                id: selfId,
                oidcGroups: ['self-promoted'],
            });
            expect(result.isError).toBe(true);
            expect(result.text).toContain('super-admin access required to change oidcGroups');
        });

        test('create_user persists memberships', async () => {
            const result = await mcpToolCall(server, adminToken, 'create_user', {
                name: 'memberships-user',
                password: 'password123',
                email: 'memberships@example.com',
                department: 'IT',
                group: 'Users',
                isAdmin: false,
                oidcGroups: ['team-a', 'team-b'],
            });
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
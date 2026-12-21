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

describe('MCP Structure Tools', () => {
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

    test('list_structures returns empty list initially', async () => {
        const {text, isError} = await mcpToolCall(server, adminToken, 'list_structures', {});
        expect(isError).toBe(false);
        expect(JSON.parse(text)).toEqual([]);
    });

    test('non-admin cannot create structure', async () => {
        const {text, isError} = await mcpToolCall(server, userToken, 'create_structure', {
            name: 'Forbidden',
            type: 60,
            subType: 0,
            fields: [{name: 'f1', type: 'text'}],
        });
        expect(isError).toBe(true);
        expect(text).toContain('admin access required');
    });
});

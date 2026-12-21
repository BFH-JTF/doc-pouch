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

describe('MCP Anonymous Documents', () => {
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

    test('create_document with anonymous=true returns ANONYMOUS_DOCUMENTS_DISABLED when disabled', async () => {
        const {text, isError} = await mcpToolCall(server, adminToken, 'create_document', {
            type: 10,
            subType: 20,
            title: 'Anon Doc',
            content: {text: 'secret'},
            public: false,
            shareWithGroup: false,
            shareWithDepartment: false,
            anonymous: true,
        });
        expect(isError).toBe(true);
        expect(text).toContain('ANONYMOUS_DOCUMENTS_DISABLED');
    });
});

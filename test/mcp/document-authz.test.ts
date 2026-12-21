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

// #186: authorization failures surfaced through the MCP document tools must
// be reported as authorization problems (403 semantics) with an actionable
// message — not as the opaque "Error: Error code: 401" that leaked from the
// data layer's numeric rejections.
describe('MCP Document Authorization Errors (#186)', () => {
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

        await dataManager.structures.add({
            type: 10,
            subType: 20,
            name: 'Test Structure',
            description: 'Test',
            fields: [],
        });
    });

    afterAll(async () => {
        await closeTestServer(networkManager);
    });

    async function createPublicAdminDocument(): Promise<string> {
        const {text, isError} = await mcpToolCall(server, adminToken, 'create_document', {
            type: 10,
            subType: 20,
            title: 'Admin-owned document',
            content: {text: 'hello'},
            public: true,
            shareWithGroup: false,
            shareWithDepartment: false,
        });
        if (isError) {
            throw new Error(`create_document failed: ${text}`);
        }
        expect(isError).toBe(false);
        const doc = JSON.parse(text);
        expect(doc._id).toBeDefined();
        return doc._id;
    }

    test('delete_document as non-owner reports an authorization failure, not 401', async () => {
        const documentId = await createPublicAdminDocument();

        const {text, isError} = await mcpToolCall(server, userToken, 'delete_document', {id: documentId});

        expect(isError).toBe(true);
        expect(text).toContain('Not authorized to delete this document');
        expect(text).not.toContain('Error code');
    });

    test('delete_document as admin succeeds', async () => {
        const documentId = await createPublicAdminDocument();

        const {text, isError} = await mcpToolCall(server, adminToken, 'delete_document', {id: documentId});

        expect(isError).toBe(false);
        expect(JSON.parse(text).deleted).toBeGreaterThan(0);
    });

    test('update_document as non-owner reports an authorization failure', async () => {
        const documentId = await createPublicAdminDocument();

        const {text, isError} = await mcpToolCall(server, userToken, 'update_document', {id: documentId, title: 'Hijacked'});

        expect(isError).toBe(true);
        expect(text).toContain('Not authorized to update this document');
        expect(text).not.toContain('Error code');
    });
});

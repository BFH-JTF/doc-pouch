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
            .set('Accept', 'application/json, text/event-stream')
            .set('Content-Type', 'application/json');
    }

    function parseMcpBody(response: any): any {
        const text = String(response.text ?? '');
        if (text.includes('data:')) {
            // The transport may answer with SSE frames even for JSON-mode
            // requests; extract the last data line's JSON-RPC payload.
            const dataLine = text.split('\n')
                .map(line => line.trim())
                .filter(line => line.startsWith('data:'))
                .pop();
            return JSON.parse(dataLine!.slice('data:'.length).trim());
        }
        return typeof response.body === 'object' && response.body !== null ? response.body : JSON.parse(text);
    }

    async function toolText(token: string, name: string, args: any): Promise<{text: string, isError: boolean}> {
        const response = await mcpRequest('tools/call', {name, arguments: args}, token);
        expect(response.status).not.toBe(401);
        const body = parseMcpBody(response);
        const result = body?.result;
        if (!result) {
            throw new Error(`MCP response lacked result. status=${response.status} text=${String(response.text).slice(0, 500)}`);
        }
        return {text: result?.content?.[0]?.text ?? '', isError: Boolean(result?.isError)};
    }

    async function createPublicAdminDocument(): Promise<string> {
        const {text, isError} = await toolText(adminToken, 'create_document', {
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

        const {text, isError} = await toolText(userToken, 'delete_document', {id: documentId});

        expect(isError).toBe(true);
        expect(text).toContain('Not authorized to delete this document');
        expect(text).not.toContain('Error code');
    });

    test('delete_document as admin succeeds', async () => {
        const documentId = await createPublicAdminDocument();

        const {text, isError} = await toolText(adminToken, 'delete_document', {id: documentId});

        expect(isError).toBe(false);
        expect(JSON.parse(text).deleted).toBeGreaterThan(0);
    });

    test('update_document as non-owner reports an authorization failure', async () => {
        const documentId = await createPublicAdminDocument();

        const {text, isError} = await toolText(userToken, 'update_document', {id: documentId, title: 'Hijacked'});

        expect(isError).toBe(true);
        expect(text).toContain('Not authorized to update this document');
        expect(text).not.toContain('Error code');
    });
});

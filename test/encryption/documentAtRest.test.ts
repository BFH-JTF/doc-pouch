import NeDbWrapper from '../../src/srv/NeDbWrapper.js';
import {isEncryptedDocument, generateMasterKey, decodeMasterKey} from '../../src/srv/DocumentEncryption.js';
import winston from 'winston';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Wrapper-level tests for document at-rest encryption: with the flag
// enabled, no document payload (title, description, content) may ever be
// persisted in plaintext, while the API keeps returning plaintext.

const KEY_A = generateMasterKey();
const KEY_B = generateMasterKey();

function makeLogger(): winston.Logger {
    return winston.createLogger({silent: true, transports: []});
}

interface WrapperOptions {
    dbPath?: string;
    key?: string;
}

async function makeWrapper(options: WrapperOptions = {}): Promise<NeDbWrapper> {
    const dbOptions = options.dbPath !== undefined ? {dbPath: options.dbPath} : {inMemoryOnly: true};
    const runtimeOptions = options.key !== undefined
        ? {documentEncryption: {enabled: true, key: options.key}}
        : {};
    const wrapper = new NeDbWrapper(makeLogger(), dbOptions, runtimeOptions);
    await wrapper.waitForInitialization();
    return wrapper;
}

async function seedAdminAndDocument(wrapper: NeDbWrapper, marker: string): Promise<{adminId: string, documentId: string}> {
    // The wrapper bootstraps its own 'admin' account when the users
    // collection is empty (#108), so tests must use distinct usernames.
    const admin = await wrapper.createUser({
        name: `encadmin-${marker}`,
        password: 'adminpassword',
        email: 'admin@example.com',
        department: 'IT',
        group: 'Admins',
        isAdmin: true,
    });
    const document = await wrapper.createDocument({
        title: `SECRET-${marker}-title`,
        description: `SECRET-${marker}-description`,
        type: 1,
        subType: 1,
        content: {note: `SECRET-${marker}-content`},
        shareWithGroup: false,
        shareWithDepartment: false,
        public: false,
    }, admin._id!);
    return {adminId: admin._id!, documentId: document._id!};
}

/** Forces a full rewrite + flush of the documents datafile. */
async function flushDocumentsStore(wrapper: NeDbWrapper): Promise<void> {
    const datastore = wrapper.documents.datastore as any;
    if (datastore.inMemoryOnly) {
        return;
    }
    await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
            datastore.removeListener('compaction.done', onDone);
            resolve();
        }, 10000);
        const onDone = () => {
            clearTimeout(timeout);
            resolve();
        };
        datastore.once('compaction.done', onDone);
        datastore.compactDatafileAsync();
    });
}

describe('document encryption disabled (default)', () => {
    test('stores documents in plaintext as before', async () => {
        const wrapper = await makeWrapper();
        const {adminId} = await seedAdminAndDocument(wrapper, 'plain');
        const raw = await wrapper.documents.findRaw({});
        expect(raw).toHaveLength(1);
        expect(isEncryptedDocument(raw[0])).toBe(false);
        expect(raw[0].title).toContain('SECRET-plain');
        expect(raw[0].owner).toBe(adminId);
        wrapper.stop();
    });
});

describe('document encryption enabled', () => {
    test('no plaintext payload is stored; API still returns plaintext', async () => {
        const wrapper = await makeWrapper({key: KEY_A});
        const {adminId, documentId} = await seedAdminAndDocument(wrapper, 'roundtrip');

        const raw = await wrapper.documents.findRaw({});
        expect(raw).toHaveLength(1);
        expect(isEncryptedDocument(raw[0])).toBe(true);
        expect(JSON.stringify(raw[0])).not.toContain('SECRET-roundtrip');
        expect(raw[0].owner).toBe(adminId);
        expect(raw[0].type).toBe(1);

        const docs = await wrapper.getAllDocuments(adminId);
        const stored = docs.find(d => d._id === documentId);
        expect(stored).toBeDefined();
        expect(stored!.title).toBe('SECRET-roundtrip-title');
        expect(stored!.description).toBe('SECRET-roundtrip-description');
        expect(stored!.content).toEqual({note: 'SECRET-roundtrip-content'});
        wrapper.stop();
    });

    test('updates keep the stored record encrypted', async () => {
        const wrapper = await makeWrapper({key: KEY_A});
        const {adminId, documentId} = await seedAdminAndDocument(wrapper, 'update');

        const numUpdated = await wrapper.updateDocument(documentId, {
            title: 'SECRET-update-new-title',
            content: {note: 'SECRET-update-new-content'},
        }, adminId);
        expect(numUpdated).toBe(1);

        const raw = await wrapper.documents.findRaw({});
        expect(JSON.stringify(raw[0])).not.toContain('SECRET-update');
        expect(isEncryptedDocument(raw[0])).toBe(true);

        const docs = await wrapper.getAllDocuments(adminId);
        const stored = docs.find(d => d._id === documentId);
        expect(stored!.title).toBe('SECRET-update-new-title');
        expect(stored!.content).toEqual({note: 'SECRET-update-new-content'});
        expect(stored!.description).toBe('SECRET-update-description');
        wrapper.stop();
    });

    test('admin owner reassignment keeps the record decryptable', async () => {
        const wrapper = await makeWrapper({key: KEY_A});
        const {adminId, documentId} = await seedAdminAndDocument(wrapper, 'owner');
        const other = await wrapper.createUser({
            name: 'encother-owner',
            password: 'otherpassword',
            email: 'other@example.com',
            department: 'IT',
            group: 'Users',
            isAdmin: false,
        });

        const numUpdated = await wrapper.updateDocument(documentId, {owner: other._id!}, adminId);
        expect(numUpdated).toBe(1);

        const raw = await wrapper.documents.findRaw({});
        expect(raw[0].owner).toBe(other._id);
        expect(isEncryptedDocument(raw[0])).toBe(true);
        expect(JSON.stringify(raw[0])).not.toContain('SECRET-owner');

        const docs = await wrapper.getAllDocuments(other._id!);
        expect(docs.some(d => d._id === documentId && d.title === 'SECRET-owner-title')).toBe(true);
        wrapper.stop();
    });

    test('imported documents are stored encrypted; exports are plaintext', async () => {
        const wrapper = await makeWrapper({key: KEY_A});
        const admin = await wrapper.createUser({
            name: 'encadmin-import',
            password: 'adminpassword',
            email: 'admin@example.com',
            department: 'IT',
            group: 'Admins',
            isAdmin: true,
        });

        await wrapper.importCollections({
            documents: [{
                _id: 'importdoc0000001',
                title: 'SECRET-import-title',
                description: 'SECRET-import-description',
                content: {note: 'SECRET-import-content'},
                type: 1,
                subType: 1,
                owner: admin._id,
                shareWithGroup: false,
                shareWithDepartment: false,
                public: false,
            }],
        }, 'replace');

        const raw = await wrapper.documents.findRaw({});
        expect(raw).toHaveLength(1);
        expect(isEncryptedDocument(raw[0])).toBe(true);
        expect(JSON.stringify(raw[0])).not.toContain('SECRET-import');

        const exported = await wrapper.exportAllData();
        expect(exported.documents).toHaveLength(1);
        expect(exported.documents[0].title).toBe('SECRET-import-title');
        expect(exported.documents[0].enc).toBeUndefined();
        wrapper.stop();
    });

    test('in-memory mode without a key falls back to an ephemeral key', async () => {
        const wrapper = new NeDbWrapper(makeLogger(), {inMemoryOnly: true}, {documentEncryption: {enabled: true}});
        await wrapper.waitForInitialization();
        await seedAdminAndDocument(wrapper, 'ephemeral');
        const raw = await wrapper.documents.findRaw({});
        expect(isEncryptedDocument(raw[0])).toBe(true);
        wrapper.stop();
    });

    test('file-based mode without a key fails closed', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docpouch-enc-nokey-'));
        try {
            expect(() => new NeDbWrapper(makeLogger(), {dbPath: dir}, {documentEncryption: {enabled: true}}))
                .toThrow(/no master key/);
        } finally {
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });
});

describe('file-based persistence', () => {
    test('the documents database file contains no plaintext payload', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docpouch-enc-file-'));
        try {
            const wrapper = await makeWrapper({dbPath: dir, key: KEY_A});
            await seedAdminAndDocument(wrapper, 'ondisk');
            await flushDocumentsStore(wrapper);

            const fileContent = fs.readFileSync(path.join(dir, 'docpouch-documents.db'), 'utf8');
            expect(fileContent).not.toContain('SECRET-ondisk');
            expect(fileContent).toContain('"enc"');

            const raw = await wrapper.documents.findRaw({});
            expect(isEncryptedDocument(raw[0])).toBe(true);
            wrapper.stop();
        } finally {
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });

    test('users collection is never encrypted', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docpouch-enc-users-'));
        try {
            const wrapper = await makeWrapper({dbPath: dir, key: KEY_A});
            await seedAdminAndDocument(wrapper, 'users');
            await flushDocumentsStore(wrapper);

            const userRaw = await wrapper.users.findRaw({});
            const createdAdmin = userRaw.find(u => u.name === 'encadmin-users');
            expect(createdAdmin).toBeDefined();
            expect(isEncryptedDocument(createdAdmin)).toBe(false);
            expect(createdAdmin!.name).toBe('encadmin-users');
            wrapper.stop();
        } finally {
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });
});

describe('migration and key validation at startup', () => {
    test('existing plaintext documents are migrated and purged from the file', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docpouch-enc-migr-'));
        try {
            // Phase 1: create plaintext data with the flag disabled.
            const plainWrapper = await makeWrapper({dbPath: dir});
            await seedAdminAndDocument(plainWrapper, 'migrate-1');
            await seedAdminAndDocument(plainWrapper, 'migrate-2');
            await flushDocumentsStore(plainWrapper);
            const before = fs.readFileSync(path.join(dir, 'docpouch-documents.db'), 'utf8');
            expect(before).toContain('SECRET-migrate-1');
            plainWrapper.stop();

            // Phase 2: enable the flag — migration must encrypt everything.
            const encryptedWrapper = new NeDbWrapper(makeLogger(), {dbPath: dir}, {documentEncryption: {enabled: true, key: KEY_A}});
            await encryptedWrapper.waitForInitialization();

            const raw = await encryptedWrapper.documents.findRaw({});
            expect(raw).toHaveLength(2);
            for (const record of raw) {
                expect(isEncryptedDocument(record)).toBe(true);
            }
            expect(JSON.stringify(raw)).not.toContain('SECRET-migrate');

            const docs = await encryptedWrapper.getAllDocuments(raw[0].owner);
            expect(docs.some(d => d.title === 'SECRET-migrate-1-title')).toBe(true);
            expect(docs.some(d => d.title === 'SECRET-migrate-2-title')).toBe(true);

            await flushDocumentsStore(encryptedWrapper);
            const after = fs.readFileSync(path.join(dir, 'docpouch-documents.db'), 'utf8');
            expect(after).not.toContain('SECRET-migrate');
            encryptedWrapper.stop();
        } finally {
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });

    test('startup fails fast when the key cannot decrypt existing data', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docpouch-enc-key-'));
        try {
            const wrapper = await makeWrapper({dbPath: dir, key: KEY_A});
            await seedAdminAndDocument(wrapper, 'wrongkey');
            await flushDocumentsStore(wrapper);
            wrapper.stop();

            const wrongKeyWrapper = new NeDbWrapper(makeLogger(), {dbPath: dir}, {documentEncryption: {enabled: true, key: KEY_B}});
            await expect(wrongKeyWrapper.waitForInitialization()).rejects.toThrow(/cannot be decrypted/);
        } finally {
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });

    test('restart with the same key keeps documents readable', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docpouch-enc-restart-'));
        try {
            const first = await makeWrapper({dbPath: dir, key: KEY_A});
            const {adminId, documentId} = await seedAdminAndDocument(first, 'restart');
            await flushDocumentsStore(first);
            first.stop();

            const second = await makeWrapper({dbPath: dir, key: KEY_A});
            const docs = await second.getAllDocuments(adminId);
            const stored = docs.find(d => d._id === documentId);
            expect(stored!.title).toBe('SECRET-restart-title');
            expect(stored!.content).toEqual({note: 'SECRET-restart-content'});
            second.stop();
        } finally {
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });

    test('a valid 32-byte base64 key is accepted as provided', () => {
        expect(decodeMasterKey(KEY_A).length).toBe(32);
    });
});

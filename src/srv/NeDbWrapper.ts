import Nedb from "@seald-io/nedb";
import winston from "winston";
import fs from "fs";
import bcrypt from "bcrypt"
import crypto from "crypto";
import {
    type I_UserEntry,
    type I_DocumentEntry,
    type I_UserCreation,
    type I_DocumentCreation,
    type I_StructureCreation,
    type I_DocumentCreationOwned,
    type I_DocumentQuery,
    type I_DocumentUpdate,
    type I_DataStructure,
    type I_AnonymousStructureEntry,
    type I_ProtectedStructureEntry,
} from "docpouch-client";
import ApiKeyManager from "./ApiKeyManager.js";
import EmailService from "./EmailService.js";
import {stripUserPasswords, normalizeOidcGroups} from "./userSanitizer.js";
import {type Role, effectiveRole, hasRole, isAssignableRole} from "./roles.js";
import {
    type EncryptedPayload,
    type I_EncryptionEnvelope,
    DocumentDecryptionError,
    ENCRYPTED_FIELDS,
    decodeMasterKey,
    decryptDocumentEnvelope,
    encryptDocumentPayload,
    isEncryptedDocument,
} from "./DocumentEncryption.js";


// Type declaration to help TypeScript understand Nedb constructor
declare const NedbConstructor: new (options?: any) => any;
type NedbInstance = InstanceType<typeof NedbConstructor>;

export interface INeDbOptions {
    inMemoryOnly?: boolean;
    filenamePrefix?: string;
    dbPath?: string;
    anonymousDocumentsEnabled?: boolean;
}

export type DatabaseCollection = "users" | "documents" | "structures";
export type ImportMode = "replace" | "add" | "skip";

/**
 * Pre-computed bcrypt hash used to equalize the timing of login attempts
 * for unknown usernames. Without it, an unknown user fails noticeably
 * faster than a wrong password for a real user, which leaks which
 * usernames exist (#113).
 */
const DUMMY_PASSWORD_HASH = bcrypt.hashSync("docpouch-invalid-credentials", 10);

export interface IDatabaseExportData {
    users: any[];
    documents: any[];
    structures: any[];
    anonymousStructures?: any[];
    protectedStructures?: any[];
}

/**
 * Summary of what `importCollections` actually inserted or modified,
 * grouped by collection. Used by the HTTP import handler to emit
 * websocket events so connected clients refresh their views.
 */
export interface IImportResult {
    users: { created: any[]; updated: any[] };
    documents: { created: any[]; updated: any[] };
    structures: { created: any[]; updated: any[] };
}

export default class NeDbWrapper {
    users: CustomStore
    structures: CustomStore
    documents: CustomStore
    types: CustomStore // only for backwards compatibility pre 1.9.0
    anonymousStructures: CustomStore
    protectedStructures: CustomStore
    apiKeys: any
    passwordResetTokens: CustomStore
    logger: winston.Logger
    saltRounds: number = 10;
    emailService: EmailService;
    private readonly inMemoryOnly: boolean;
    private readonly filenamePrefix: string | undefined;
    private readonly dbPath: string | undefined;
    private readonly _anonymousDocumentsEnabled: boolean;
    private readonly _documentEncryptionEnabled: boolean;
    private readonly documentEncryptionKey: Buffer | undefined;
    private readonly initializationPromise: Promise<void>;

    constructor(winstonLogger: winston.Logger, options: INeDbOptions = {}, runtimeOptions: {
        anonymousDocumentsEnabled?: boolean,
        documentEncryption?: {enabled?: boolean, key?: string},
    } = {}) {
        this.logger = winstonLogger;
        this.inMemoryOnly = options.inMemoryOnly ?? false;
        this.filenamePrefix = options.filenamePrefix ?? undefined;
        this.dbPath = options.dbPath ?? "./db";
        this._anonymousDocumentsEnabled = runtimeOptions.anonymousDocumentsEnabled ?? false;
        this._documentEncryptionEnabled = runtimeOptions.documentEncryption?.enabled ?? false;

        let encryptionKey: Buffer | undefined;
        if (this._documentEncryptionEnabled) {
            const providedKey = runtimeOptions.documentEncryption?.key;
            if (providedKey !== undefined && providedKey.trim().length > 0) {
                encryptionKey = decodeMasterKey(providedKey);
            } else if (this.inMemoryOnly) {
                encryptionKey = crypto.randomBytes(32);
                this.logger.warn("Document encryption enabled without a key: using an ephemeral random key. Encrypted data becomes unreadable when this process exits.");
            } else {
                throw new Error("Document encryption is enabled but no master key was provided (DOCUMENT_ENCRYPTION_KEY).");
            }
        }
        this.documentEncryptionKey = encryptionKey;
        this.emailService = new EmailService(null, winstonLogger, "", {suppressWarning: true}); // placeholder; will be set via setEmailService
        if (!fs.existsSync(this.dbPath)) {
            fs.mkdirSync(this.dbPath);
        }
        if (options.inMemoryOnly) {
            this.logger.info("Using in-memory database");
            this.users = new CustomStore(undefined,
                "System Users", "Collection of documents describing system users - handle with care")
            this.users.datastore.setAutocompactionInterval(1000 * 60 * 5);
            this.structures = new CustomStore(undefined,
                "Data Structures", "Collection of documents describing data structures")
            this.structures.datastore.setAutocompactionInterval(1000 * 60 * 30);
            this.documents = this.createDocumentsStore(undefined,
                "User Documents", "Collection of user documents")
            this.documents.datastore.setAutocompactionInterval(1000 * 60 * 60);
            this.types = new CustomStore(undefined,
                "Document Types", "Collection of document types")
            this.types.datastore.setAutocompactionInterval(1000 * 60 * 60);
            this.anonymousStructures = new CustomStore(undefined,
                "Anonymous Structures", "Collection of structure type/subType pairs that allow anonymous document creation")
            this.anonymousStructures.datastore.setAutocompactionInterval(1000 * 60 * 30);
            this.apiKeys = new ApiKeyManager(undefined);
            this.passwordResetTokens = new CustomStore(undefined,
                "Password Reset Tokens", "Collection of password reset tokens")
            this.passwordResetTokens.datastore.setAutocompactionInterval(1000 * 60 * 5);
            this.protectedStructures = new CustomStore(undefined,
                "Protected Structures", "Structure type/subType pairs whose documents require a minimum role")
            this.protectedStructures.datastore.setAutocompactionInterval(1000 * 60 * 30);
        } else {
            this.logger.info("Using database files in " + this.dbPath);
            if (this.filenamePrefix === undefined)
                this.filenamePrefix = "docpouch-"
            this.logger.info(`Using database files in ${this.dbPath}/${this.filenamePrefix}users.db, ${this.dbPath}/${this.filenamePrefix}structures.db, ${this.dbPath}/${this.filenamePrefix}documents.db, ${this.dbPath}/${this.filenamePrefix}types.db, ${this.dbPath}/${this.filenamePrefix}apikeys.db`)
            this.users = new CustomStore(`${this.dbPath}/${this.filenamePrefix}users.db`,
                "System Users", "Collection of documents describing system users - handle with care")
            this.users.datastore.setAutocompactionInterval(1000 * 60 * 5);
            this.structures = new CustomStore(`${this.dbPath}/${this.filenamePrefix}structures.db`,
                "Data Structures", "Collection of documents describing data structures")
            this.structures.datastore.setAutocompactionInterval(1000 * 60 * 30);
            this.documents = this.createDocumentsStore(`${this.dbPath}/${this.filenamePrefix}documents.db`,
                "User Documents", "Collection of user documents")
            this.documents.datastore.setAutocompactionInterval(1000 * 60 * 60);
            this.types = new CustomStore(`${this.dbPath}/${this.filenamePrefix}types.db`,
                "Document Types", "Collection of document types")
            this.types.datastore.setAutocompactionInterval(1000 * 60 * 60);
            this.anonymousStructures = new CustomStore(`${this.dbPath}/${this.filenamePrefix}anonymous-structures.db`,
                "Anonymous Structures", "Collection of structure type/subType pairs that allow anonymous document creation")
            this.anonymousStructures.datastore.setAutocompactionInterval(1000 * 60 * 30);
            this.apiKeys = new ApiKeyManager(`${this.dbPath}/${this.filenamePrefix}apikeys.db`);
            this.passwordResetTokens = new CustomStore(`${this.dbPath}/${this.filenamePrefix}reset-tokens.db`,
                "Password Reset Tokens", "Collection of password reset tokens")
            this.passwordResetTokens.datastore.setAutocompactionInterval(1000 * 60 * 5);
            this.protectedStructures = new CustomStore(`${this.dbPath}/${this.filenamePrefix}protected-structures.db`,
                "Protected Structures", "Structure type/subType pairs whose documents require a minimum role")
            this.protectedStructures.datastore.setAutocompactionInterval(1000 * 60 * 30);
        }
        this.initializationPromise = this.initializeDatabase();
    }

    setEmailService(emailService: EmailService) {
        this.emailService = emailService;
    }

    get anonymousDocumentsEnabled(): boolean {
        return this._anonymousDocumentsEnabled;
    }

    get documentEncryptionEnabled(): boolean {
        return this._documentEncryptionEnabled;
    }

    /**
     * Creates the documents store. When document encryption is enabled the
     * store transparently encrypts the sensitive payload fields at rest
     * (see DocumentEncryption.ts); every other collection stays plaintext.
     */
    private createDocumentsStore(filename: string | undefined, name: string, description: string): CustomStore {
        if (this.documentEncryptionKey !== undefined) {
            return new EncryptedDocumentStore(filename, name, description, this.documentEncryptionKey);
        }
        return new CustomStore(filename, name, description);
    }

    public async waitForInitialization(): Promise<void> {
        return this.initializationPromise;
    }

    async exportAllData(): Promise<IDatabaseExportData> {
        const [users, documents, structures, anonymousStructures, protectedStructures] = await Promise.all([
            this.users.query({}),
            this.documents.query({}),
            this.structures.query({}),
            this.anonymousStructures.query({}),
            this.protectedStructures.query({}),
        ]);

        return {
            users,
            documents,
            structures,
            anonymousStructures,
            protectedStructures,
        };
    }

    public stop() {
        this.users.datastore.stopAutocompaction();
        this.structures.datastore.stopAutocompaction();
        this.documents.datastore.stopAutocompaction();
        this.types.datastore.stopAutocompaction();
        this.anonymousStructures.datastore.stopAutocompaction();
        this.protectedStructures.datastore.stopAutocompaction();
        this.apiKeys.stopAutocompaction();
        this.passwordResetTokens.datastore.stopAutocompaction();
    }

    isInMemoryOnly(): boolean {
        return this.inMemoryOnly;
    }

    async importCollections(data: Partial<IDatabaseExportData>, mode: ImportMode = "replace"): Promise<IImportResult> {
        const collections: DatabaseCollection[] = ["users", "documents", "structures"];

        const result: IImportResult = {
            users: {created: [], updated: []},
            documents: {created: [], updated: []},
            structures: {created: [], updated: []},
        };

        // Phase 1: insert every record and, for mode === "add", capture an
        // oldId -> newId map per collection so cross-collection references
        // (documents.owner -> users._id, structure field.items ->
        // structures._id, document content doclinks -> documents._id /
        // structures._id) can be rewritten in phase 2.
        const idMaps: Record<DatabaseCollection, Map<string, string>> = {
            users: new Map(),
            documents: new Map(),
            structures: new Map(),
        };
        // Track which (collection, newId) we actually inserted in phase 1 so
        // that phase 2 only updates records that we created, not records that
        // pre-existed on the target instance.
        const insertedNewIds: Record<DatabaseCollection, Set<string>> = {
            users: new Set(),
            documents: new Set(),
            structures: new Set(),
        };
        // Track ids that were updated in place (mode=replace collision) so
        // we can re-query the post-update state for the result snapshot.
        const updatedIds: Record<DatabaseCollection, Set<string>> = {
            users: new Set(),
            documents: new Set(),
            structures: new Set(),
        };

        for (const collection of collections) {
            const collectionData = data[collection];
            if (collectionData === undefined) {
                continue;
            }

            if (!Array.isArray(collectionData)) {
                throw new Error(`Invalid payload for '${collection}'. Expected a JSON array.`);
            }

            const store = this.getCollectionStore(collection);

            for (const doc of collectionData) {
                const oldId = typeof doc?._id === "string" ? doc._id : undefined;

                if (mode === "add") {
                    const docToAdd = {...doc};
                    delete docToAdd._id;
                    const inserted = await store.add(docToAdd) as { _id: string };
                    if (inserted && inserted._id) {
                        if (oldId) {
                            idMaps[collection].set(oldId, inserted._id);
                            insertedNewIds[collection].add(inserted._id);
                        }
                        result[collection].created.push(inserted);
                    }
                } else if (mode === "skip") {
                    if (oldId) {
                        const existing = await store.query({_id: oldId});
                        if (existing.length === 0) {
                            const inserted = await store.add(doc) as { _id: string };
                            if (inserted && inserted._id) {
                                idMaps[collection].set(oldId, inserted._id);
                                insertedNewIds[collection].add(inserted._id);
                                result[collection].created.push(inserted);
                            }
                        } else {
                            idMaps[collection].set(oldId, oldId);
                        }
                    } else {
                        const inserted = await store.add(doc) as { _id: string };
                        if (inserted && inserted._id) {
                            insertedNewIds[collection].add(inserted._id);
                            result[collection].created.push(inserted);
                        }
                    }
                } else if (mode === "replace") {
                    if (oldId) {
                        const existing = await store.query({_id: oldId});
                        if (existing.length > 0) {
                            // Local record already exists: in-place update.
                            const cleanDoc = {...doc};
                            delete cleanDoc._id;
                            await store.replaceWholeRecord(oldId, cleanDoc);
                            updatedIds[collection].add(oldId);
                        } else {
                            // Cross-instance import: no local record yet.
                            // NeDB's update-upsert inserts the UPDATE
                            // document as-is (without the query's _id), so
                            // we must insert with an explicit _id to keep
                            // the source id stable.
                            const newDoc = {...doc, _id: oldId};
                            const inserted = await store.add(newDoc) as { _id: string };
                            if (inserted && inserted._id) {
                                result[collection].created.push(inserted);
                            }
                        }
                        idMaps[collection].set(oldId, oldId);
                        insertedNewIds[collection].add(oldId);
                    } else {
                        const inserted = await store.add(doc) as { _id: string };
                        if (inserted && inserted._id) {
                            insertedNewIds[collection].add(inserted._id);
                            result[collection].created.push(inserted);
                        }
                    }
                }
            }
        }

        // Phase 2: rewrite cross-collection references on the records we
        // inserted in phase 1.
        await this.rewriteImportedReferences(idMaps, insertedNewIds);

        // Refresh the result snapshot so callers (the HTTP import handler)
        // emit websocket events with the post-rewrite / post-update state
        // rather than the stale snapshot taken during phase 1.
        for (const collection of collections as DatabaseCollection[]) {
            if (insertedNewIds[collection].size > 0) {
                const refreshed: any[] = [];
                for (const id of insertedNewIds[collection]) {
                    const found = await this.getCollectionStore(collection).query({_id: id}) as any[];
                    if (found.length > 0) refreshed.push(found[0]);
                }
                result[collection].created = refreshed;
            }
            if (updatedIds[collection].size > 0) {
                const refreshed: any[] = [];
                for (const id of updatedIds[collection]) {
                    const found = await this.getCollectionStore(collection).query({_id: id}) as any[];
                    if (found.length > 0) refreshed.push(found[0]);
                }
                result[collection].updated = refreshed;
            }
        }

        return result;
    }

    updateDocument(documentID: string, updateData: I_DocumentUpdate, requestingUserID: string): Promise<number> {
        return new Promise(async (resolve, reject) => {
            try {
                // First, get all documents the user has access to
                const accessibleDocs = await this.listDocAccess(requestingUserID);

                // Find the specific document
                const document = accessibleDocs.find(doc => doc._id === documentID);

                if (!document) {
                    reject(404);
                    return;
                }

                // Protected structures: the old and (if changed) the new structure must allow the user
                try {
                    await this.assertStructureWriteAllowed(document.type, document.subType, requestingUserID);
                    const newType = (updateData as any).type ?? document.type;
                    const newSubType = (updateData as any).subType ?? document.subType;
                    if (newType !== document.type || newSubType !== document.subType) {
                        await this.assertStructureWriteAllowed(newType, newSubType, requestingUserID);
                    }
                } catch {
                    reject(403);
                    return;
                }

                const isAdmin = await this.isAdmin(requestingUserID);

                // Capture a possible owner change so we can route it through
                // the raw update path below. CustomStore.update refuses
                // owner changes by design; the admin-only reassignment path
                // is the one place we explicitly want to allow it.
                const ownerChange = (updateData.owner !== undefined && updateData.owner !== document.owner)
                    ? updateData.owner
                    : undefined;

                if (ownerChange !== undefined) {
                    if (!isAdmin) {
                        reject(403);
                        return;
                    }
                    try {
                        await this.getUserByID(ownerChange as string);
                    } catch {
                        reject(400);
                        return;
                    }
                }

                // Strip the owner field from the regular update payload;
                // we'll apply it separately via the raw update path so that
                // it does not collide with CustomStore.update's guard.
                delete updateData.owner;

                // Check update permissions based on user's relationship to the document
                if (isAdmin || document.owner === requestingUserID) {
                    // Admin or owner can update all fields. If we are also
                    // applying an owner reassignment, the raw update below
                    // performs it; otherwise the regular update handles
                    // everything.
                    if (Object.keys(updateData).length > 0) {
                        this.documents.update(documentID, updateData).then(async (numUpdated) => {
                            if (ownerChange !== undefined) {
                                await this.rawUpdateDocument(documentID, {owner: ownerChange});
                            }
                            resolve(numUpdated);
                        }).catch(reject);
                    } else if (ownerChange !== undefined) {
                        this.rawUpdateDocument(documentID, {owner: ownerChange}).then((numUpdated) => {
                            resolve(numUpdated);
                        }).catch(reject);
                    } else {
                        // Nothing to update and no owner change: treat as a
                        // no-op so callers don't get a 400 for a benign
                        // request.
                        resolve(1);
                    }
                } else {
                    // Readers (private-shared, group, department or public
                    // visibility) have read-only access: only the owner and
                    // admins may update a document, not even its content.
                    reject(403);
                }
            } catch (error) {
                reject(error);
            }
        });
    }

    /**
     * Walks every record that was inserted by `importCollections` and rewrites
     * any cross-collection _id reference to the new (target-instance) value.
     * No-op for records that did not change id (e.g. mode === "replace" where
     * the imported id already matched a local id, or records we did not
     * create).
     */
    private async rewriteImportedReferences(
        idMaps: Record<DatabaseCollection, Map<string, string>>,
        insertedNewIds: Record<DatabaseCollection, Set<string>>,
    ): Promise<void> {
        const usersMap = idMaps.users;
        const structuresMap = idMaps.structures;
        const documentsMap = idMaps.documents;

        // --- Structures: rewrite field.items when it references another
        //     structure by its old _id.
        if (insertedNewIds.structures.size > 0) {
            const structureRecords = await this.structures.query({}) as any[];
            for (const record of structureRecords) {
                if (!insertedNewIds.structures.has(record._id)) continue;
                const fields = Array.isArray(record.fields) ? record.fields : [];
                let changed = false;
                const newFields = fields.map((field: any) => {
                    if (field && typeof field.items === "string" && structuresMap.has(field.items)) {
                        changed = true;
                        return {...field, items: structuresMap.get(field.items)};
                    }
                    return field;
                });
                if (changed) {
                    await this.structures.update(record._id, {fields: newFields});
                }
            }
        }

        // --- Documents: rewrite owner + content doclinks.
        if (insertedNewIds.documents.size > 0) {
            const documentRecords = await this.documents.query({}) as any[];
            for (const record of documentRecords) {
                if (!insertedNewIds.documents.has(record._id)) continue;

                const update: Record<string, unknown> = {};

                if (typeof record.owner === "string" && usersMap.has(record.owner)) {
                    update.owner = usersMap.get(record.owner);
                }

                if (record.content !== undefined) {
                    const rewritten = remapDocLinkStrings(record.content, documentsMap, structuresMap, record._id);
                    if (rewritten.changed) {
                        update.content = rewritten.value;
                    }
                }

                if (Object.keys(update).length > 0) {
                    // We bypass CustomStore.update because it refuses owner
                    // changes; during import remap we are explicitly
                    // rewriting owner to the matching target-instance id.
                    await this.rawUpdateDocument(record._id, update);
                }
            }
        }
    }

    async exportCollection(collection: DatabaseCollection): Promise<any[]> {
        return this.getCollectionStore(collection).query({}) as Promise<any[]>;
    }

    async importAnonymousStructures(data: any[], mode: ImportMode = "replace"): Promise<{
        created: number,
        removed: number
    }> {
        if (mode === "replace") {
            await this.anonymousStructures.remove({});
        }
        let created = 0;
        for (const entry of data) {
            if (typeof entry.type !== "number" || typeof entry.subType !== "number") {
                continue;
            }
            if (mode === "add" || mode === "replace") {
                const existing = await this.anonymousStructures.query({type: entry.type, subType: entry.subType});
                if (existing.length === 0) {
                    await this.anonymousStructures.add({type: entry.type, subType: entry.subType});
                    created++;
                }
            } else if (mode === "skip") {
                const existing = await this.anonymousStructures.query({type: entry.type, subType: entry.subType});
                if (existing.length === 0) {
                    await this.anonymousStructures.add({type: entry.type, subType: entry.subType});
                    created++;
                }
            }
        }
        const removed = mode === "replace" ? (data.length === 0 ? 0 : 0) : 0;
        return {created, removed};
    }

    async importProtectedStructures(data: any[], mode: ImportMode = "replace"): Promise<{ created: number }> {
        if (mode === "replace") {
            await this.protectedStructures.remove({});
        }
        let created = 0;
        for (const entry of data) {
            if (typeof entry.type !== "number" || typeof entry.subType !== "number" || !isProtectionRole(entry.minRole)) {
                continue;
            }
            const existing = await this.protectedStructures.query({type: entry.type, subType: entry.subType});
            if (existing.length === 0) {
                await this.protectedStructures.add({type: entry.type, subType: entry.subType, minRole: entry.minRole});
                created++;
            }
        }
        return {created};
    }

    // Structure methods with access control
    getStructures(): Promise<I_DataStructure[]> {
        return new Promise((resolve, reject) => {
            // Structures are visible to anyone
            this.structures.query({}).then((result) => {
                resolve(result as I_DataStructure[]);
            }).catch(reject);
        });
    }

    private getCollectionStore(collection: DatabaseCollection): CustomStore {
        switch (collection) {
            case "users":
                return this.users;
            case "documents":
                return this.documents;
            case "structures":
                return this.structures;
            default:
                throw new Error(`Unsupported collection '${collection}'`);
        }
    }

    getUsers(requestingUserID?: string): Promise<I_UserEntry[]> {
        return new Promise((resolve, reject) => {
            if (requestingUserID !== undefined) {
                this.isAdmin(requestingUserID).then((isAdmin) => {
                    if (isAdmin) {
                        // Admin can see all users
                        this.users.query({}).then((result) => {
                            // #112: never leak bcrypt password hashes
                            // across the API boundary.
                            resolve(stripUserPasswords(result as I_UserEntry[]));
                        });
                    } else {
                        // Normal user can only see themselves
                        this.users.query({_id: requestingUserID}).then((result) => {
                            resolve(stripUserPasswords(result as I_UserEntry[]));
                        });
                    }
                });
            } else {
                reject(new Error("Requesting user ID is undefined"));
            }
        })
    }

    getUsersByGroupName(groupName: string, departmentName: string): Promise<I_UserEntry[]> {
        return new Promise((resolve, reject) => {
            this.users.query({group: groupName, department: departmentName})
                .then((result) => {
                    if (result.length > 0)
                        resolve(result as I_UserEntry[]);
                    else
                        reject(new Error("User not found"));
                })
        })
    }

    getUsersByDepartmentName(departmentName: string): Promise<I_UserEntry[]> {
        return new Promise((resolve, reject) => {
            this.users.query({department: departmentName})
                .then((result) => {
                    if (result.length > 0)
                        resolve(result as I_UserEntry[]);
                    else
                        reject(new Error("User not found"));
                })
        })
    }

    getUserByEmail(email: string): Promise<I_UserEntry | null> {
        return new Promise((resolve) => {
            this.users.query({email: email})
                .then((result) => {
                    if (result.length > 0)
                        resolve(result[0] as I_UserEntry);
                    else
                        resolve(null);
                })
                .catch(() => resolve(null));
        });
    }

    async createPasswordResetToken(userId: string): Promise<string> {
        const token = crypto.randomBytes(32).toString('hex');
        const expiresAt = Date.now() + 60 * 60 * 1000; // 1 hour
        // #119: only a hash of the token is stored, so a leaked database
        // file does not reveal usable reset tokens. bcrypt (slow, salted)
        // is used because the token is presented as a credential by
        // clients, and the presentation endpoints are rate-limited, so
        // the ~100ms hash cost is negligible.
        const tokenHash = await bcrypt.hash(token, this.saltRounds);
        await new Promise((resolve, reject) => {
            this.passwordResetTokens.datastore.insert({tokenHash, userId, expiresAt}, (err: Error | null) => {
                if (err) reject(err);
                else resolve(undefined);
            });
        });
        return token;
    }

    async consumePasswordResetToken(token: string): Promise<string | null> {
        // Salted hashes cannot be matched with an equality query, so the
        // (small) store of outstanding tokens is scanned with a bcrypt
        // compare each. The presentation endpoint is rate-limited, which
        // bounds the cost of this loop.
        const records = await new Promise<any[]>((resolve) => {
            this.passwordResetTokens.datastore.find({}, (err: Error | null, docs: any[]) => {
                resolve(err || !docs ? [] : docs);
            });
        });
        let matched: any = null;
        for (const record of records) {
            if (await bcrypt.compare(token, record.tokenHash)) {
                matched = record;
                break;
            }
        }
        if (!matched) {
            return null;
        }
        if (matched.expiresAt < Date.now()) {
            await new Promise<void>((resolve) => {
                this.passwordResetTokens.datastore.remove({_id: matched._id}, {multi: false}, () => resolve());
            });
            return null;
        }
        // #119: the remove is the single-use gate — of two racing
        // requests only the one that actually removed the record
        // proceeds.
        const numRemoved = await new Promise<number>((resolve) => {
            this.passwordResetTokens.datastore.remove({_id: matched._id}, {multi: false}, (err: Error | null, n: number) => {
                resolve(err ? 0 : n);
            });
        });
        if (numRemoved < 1) {
            return null;
        }
        return matched.userId;
    }

    createUser(newUser: I_UserCreation): Promise<I_UserEntry> {
        return new Promise((resolve, reject) => {
            if (!newUser.password || newUser.password.length < 8) {
                reject(new Error("Password must be at least 8 characters long"));
                return;
            }
            if (!newUser.name || newUser.name.length < 1) {
                reject(new Error("User must have a name"));
                return;
            }
            this.users.count({name: newUser.name})
                .then((count) => {
                    if (count > 0)
                        reject(new Error("User name already exists"));
                    else {
                        bcrypt.hash(newUser.password, this.saltRounds).then((hash: string) => {
                            this.users.add({
                                email: newUser.email,
                                department: newUser.department,
                                group: newUser.group,
                                name: newUser.name,
                                password: hash,
                                isAdmin: newUser.isAdmin,
                                role: isAssignableRole(newUser.role) ? newUser.role : "member",
                                // RP-facing group memberships (the OIDC `groups`
                                // scope). Distinct from the document-sharing
                                // `group`/`department` pair above: these are
                                // only ever published to relying parties and
                                // never used for document access.
                                oidcGroups: normalizeOidcGroups(newUser.oidcGroups) ?? [],
                            })
                                .then(async (result) => {
                                    // TOCTOU defense: if a concurrent
                                    // create raced past the pre-check, roll
                                    // this insert back so the name stays
                                    // unique.
                                    const duplicates = (await this.users.query({name: newUser.name}))
                                        .filter((u: any) => u._id !== (result as any)._id);
                                    if (duplicates.length > 0) {
                                        await this.users.remove({_id: (result as any)._id});
                                        reject(new Error("User name already exists"));
                                        return;
                                    }
                                    const {password: _, ...safeUser} = newUser;
                                    this.logger.info("Created new user account: " + JSON.stringify(safeUser));
                                    resolve(result as I_UserEntry);
                                }).catch(reject);
                        })
                    }
                })
        })
    }

    listDocAccess(userID: string): Promise<I_DocumentEntry[]> {
        return new Promise(async (resolve, reject) => {
            try {
                const isAdmin = await this.isAdmin(userID);

                if (isAdmin) {
                    const allDocs = await this.documents.query({}) as I_DocumentEntry[];
                    resolve(allDocs);
                    return;
                }

                const user = await this.getUserByID(userID);

                // Step 1: Get all documents
                const allDocs = await this.documents.query({}) as I_DocumentEntry[];

                // Step 2: Get all owners of these documents
                const ownerIDs = [...new Set(allDocs.map(doc => doc.owner))];
                const owners = await Promise.all(
                    ownerIDs.map(ownerID => this.getUserByID(ownerID))
                );

                // Step 3: Create a map from owner ID to their department and group
                const ownerInfoMap = owners.reduce((acc, owner) => {
                    if (owner) {
                        acc[owner._id] = {department: owner.department, group: owner.group};
                    }
                    return acc;
                }, {} as Record<string, { department: string; group: string }>);

                // Step 4: Filter documents based on user's access
                const filteredDocs = allDocs.filter(doc => {
                    // Case 0: Document is public
                    if (doc.public) return true;

                    if (!user) return false;

                    const ownerInfo = ownerInfoMap[doc.owner];

                    // Case 1: User is the owner
                    if (doc.owner === userID) return true;

                    // Case 2: Shared with department and user is in the same department
                    if (doc.shareWithDepartment && ownerInfo?.department === user.department)
                        return true;

                    // Case 3: Shared with group and user is in the same group
                    if (doc.shareWithGroup && ownerInfo?.group === user.group)
                        return true;
                    return false;
                });

                resolve(filteredDocs);
            } catch (error) {
                reject(error);
            }
        });
    }

    validateUser(username: string, password: string): Promise<I_UserEntry | number> {
        return new Promise((resolve, reject) => {
            this.users.query({name: username}).then((result) => {
                if (result.length > 0) {
                    const user = result[0] as I_UserEntry;
                    bcrypt.compare(password, user.password).then((validated) => {
                        if (validated) {
                            resolve(user);
                        } else {
                            this.logger.debug(`Login failed (wrong password) for user: ${username}`);
                            resolve(401);
                        }
                    }).catch(() => {
                        resolve(401);
                    });
                } else {
                    // #113: unknown usernames and wrong passwords must be
                    // indistinguishable in status code and timing. The
                    // dummy compare makes an unknown user cost the same as
                    // a real one; the distinction is only logged
                    // server-side.
                    bcrypt.compare(password, DUMMY_PASSWORD_HASH).then(() => {
                        this.logger.debug(`Login failed (unknown user): ${username}`);
                        resolve(401);
                    }).catch(() => {
                        resolve(401);
                    });
                }
            }).catch((error) => {
                reject(new Error("Database error: " + error));
            });
        });
    }

    removeUser(userID: string) {
        return new Promise((resolve, reject) => {
            this.documents.remove({owner: userID}).then(() => {
                this.users.remove({_id: userID}).then((numRemoved: number) => {
                    if (numRemoved > 0) {
                        this.logger.info("Removed user:" + JSON.stringify(userID));
                        resolve(numRemoved);
                    } else
                        reject(new Error("User not found"));
                })
            })
        })
    }

    getStructureByID(structureID: number): Promise<I_DataStructure> {
        return new Promise((resolve, reject) => {
            // Structures are visible to anyone
            this.structures.query({_id: structureID}).then((result) => {
                if (result.length > 0) {
                    resolve(result[0] as I_DataStructure);
                } else {
                    reject(new Error("Structure not found"));
                }
            }).catch(reject);
        });
    }

    async updateUser(userID: string, updateData: Partial<I_UserEntry>): Promise<number> {
        const userDoc = await this.users.query({_id: userID});
        if (userDoc.length === 0 || !userDoc[0]) {
            throw new Error("User not found");
        }
        const user = userDoc[0] as I_UserEntry;

        // #111: the name uniqueness check runs BEFORE any write, excludes
        // the user being updated (so keeping one's own name is allowed),
        // and a failed check actually prevents the update. Previously the
        // async check rejected the promise but the write still executed,
        // which allowed duplicate usernames and login-by-name ambiguity.
        const newName = updateData.name;
        const renames = newName !== undefined && newName !== user.name;
        if (renames) {
            const conflicting = (await this.users.query({name: newName}))
                .filter((u: any) => u._id !== userID);
            if (conflicting.length > 0) {
                throw new Error("User with this name already exists");
            }
        }

        if (updateData.password) {
            updateData.password = await bcrypt.hash(updateData.password, this.saltRounds);
        }

        const result = await this.users.update(userID, updateData);

        // TOCTOU defense: re-check the invariant after the write. If a
        // concurrent create/update raced past the pre-check, roll the
        // rename back so usernames stay unique.
        if (renames) {
            const duplicates = (await this.users.query({name: newName}))
                .filter((u: any) => u._id !== userID);
            if (duplicates.length > 0) {
                await this.users.update(userID, {name: user.name});
                throw new Error("User with this name already exists");
            }
        }

        return result;
    }

    isAdmin(userID: string): Promise<boolean> {
        return new Promise((resolve) => {
            this.users.query({_id: userID}).then((user) => {
                if (user.length > 0) {
                    let u = user[0] as I_UserEntry;
                    if (u.isAdmin)
                        resolve(true);
                    else
                        resolve(false);
                } else
                    resolve(false);
            })
        })
    }

    // Effective role of a user (see roles.ts). Unknown users are members.
    async getUserRole(userID: string): Promise<Role> {
        const result = await this.users.query({_id: userID});
        return effectiveRole(result.length > 0 ? (result[0] as I_UserEntry) : null);
    }

    async userHasRole(userID: string, required: Role): Promise<boolean> {
        return hasRole(await this.getUserRole(userID), required);
    }

    // Lowest role required to write documents of a structure, or null if unprotected
    async requiredRoleFor(type: number, subType: number): Promise<Role | null> {
        if (typeof type !== "number" || typeof subType !== "number") return null;
        const results = await this.protectedStructures.query({type, subType});
        return results.length > 0 && "minRole" in results[0] ? results[0].minRole : null;
    }

    // Rejects with ROLE_REQUIRED_FOR_STRUCTURE when the user may not write documents of this structure
    async assertStructureWriteAllowed(type: number, subType: number, userID: string): Promise<void> {
        const required = await this.requiredRoleFor(type, subType);
        if (required && !(await this.userHasRole(userID, required))) {
            throw new Error("ROLE_REQUIRED_FOR_STRUCTURE");
        }
    }

    async getProtectedStructures(): Promise<I_ProtectedStructureEntry[]> {
        const results = await this.protectedStructures.query({});
        return results.map((r: any) => ({type: r.type, subType: r.subType, minRole: r.minRole}));
    }

    async setProtectedStructure(type: number, subType: number, minRole: unknown, requestingUserID: string): Promise<I_ProtectedStructureEntry> {
        if (!(await this.userHasRole(requestingUserID, "superadmin"))) {
            throw new Error("Only super-admins can manage protected structures");
        }
        if (!isProtectionRole(minRole)) {
            throw new Error("minRole must be manager, admin or superadmin");
        }
        const existing = await this.protectedStructures.query({type, subType});
        const existingId = existing.length > 0 ? existing[0]._id : undefined;
        if (existingId !== undefined) {
            await this.protectedStructures.update(existingId, {minRole});
        } else {
            await this.protectedStructures.add({type, subType, minRole});
        }
        this.logger.info(`Protected structure set: type=${type}, subType=${subType}, minRole=${minRole}`);
        return {type, subType, minRole};
    }

    async removeProtectedStructure(type: number, subType: number, requestingUserID: string): Promise<number> {
        if (!(await this.userHasRole(requestingUserID, "superadmin"))) {
            throw new Error("Only super-admins can manage protected structures");
        }
        const removed = await this.protectedStructures.remove({type, subType});
        this.logger.info(`Protected structure removed: type=${type}, subType=${subType}`);
        return removed;
    }

    createStructure(structure: I_StructureCreation, requestingUserID: string): Promise<I_DataStructure> {
        return new Promise((resolve, reject) => {
            this.userHasRole(requestingUserID, "admin").then((isAdmin) => {
                if (!isAdmin) {
                    reject(new Error("Only admins can create structures"));
                    return;
                }

                this.structures.query({name: structure.name}).then((result) => {
                    if (result.length > 0) {
                        reject(new Error("Structure name already exists"));
                        return;
                    }
                    // Each (type, subType) pair corresponds to exactly one
                    // structure; reject duplicates for the same pair.
                    this.existsStructureForPair(structure.type, structure.subType).then((taken) => {
                        if (taken) {
                            reject(new Error("A structure for this type/subType pair already exists"));
                            return;
                        }
                        this.structures.add(structure).then((result) => {
                            this.logger.info("Created new structure: " + JSON.stringify(result));
                            resolve(result as I_DataStructure);
                        }).catch(reject);
                    }).catch(reject);
                }).catch(reject);
            });
        });
    }

    // True when a structure other than excludeStructureID already occupies
    // the given (type, subType) pair.
    private async existsStructureForPair(type: number, subType: number, excludeStructureID?: string): Promise<boolean> {
        if (typeof type !== "number" || typeof subType !== "number") return false;
        const results = await this.structures.query({type, subType});
        if (excludeStructureID === undefined) {
            return results.length > 0;
        }
        return results.some((r) => (r as any)._id !== excludeStructureID);
    }

    getUserByID(id: string): Promise<I_UserEntry> {
        return new Promise((resolve, reject) => {
            this.users.query({_id: id})
                .then((result) => {
                    if (result.length > 0)
                        resolve(result[0] as I_UserEntry);
                    else
                        reject(new Error("User not found"));
                })
        })
    }

    updateStructure(structureID: string, newStructure: I_DataStructure, requestingUserID: string): Promise<number> {
        return new Promise((resolve, reject) => {
            this.userHasRole(requestingUserID, "admin").then((isAdmin) => {
                if (!isAdmin)
                    reject(401);
                else {
                    this.structures.query({_id: structureID}).then((structureDoc) => {
                        if (structureDoc.length > 0) {
                            const structure = structureDoc[0];
                            if (structure && "_id" in structure && typeof structure._id === "string") {
                                const structureID = structure._id;
                                // When the update moves the structure to another
                                // (type, subType) pair, the target pair must be
                                // free (the structure's own pair stays excluded
                                // so existing records stay updatable).
                                const newType = (newStructure as any).type;
                                const newSubType = (newStructure as any).subType;
                                const pairChanged = typeof newType === "number" && typeof newSubType === "number"
                                    && (newType !== (structure as any).type || newSubType !== (structure as any).subType);
                                const pairCheck: Promise<boolean> = pairChanged
                                    ? this.existsStructureForPair(newType, newSubType, structureID)
                                    : Promise.resolve(false);
                                pairCheck.then((taken) => {
                                    if (taken) {
                                        reject(new Error("A structure for this type/subType pair already exists"));
                                        return;
                                    }
                                    this.structures.update(structureID, newStructure).then((result) => {
                                        resolve(result);
                                    }).catch(() => {
                                        reject(400);
                                    });
                                }).catch(() => {
                                    reject(400);
                                });
                            } else {
                                reject(400);
                            }
                        } else {
                            reject(404);
                        }
                    }).catch(() => {
                        reject(400)
                    });
                }
            });
        });
    }

    async checkDatabaseConsistency(): Promise<I_DocumentEntry[]> {
        const users = await this.users.query({});
        const structures = await this.structures.query({});
        const documents = await this.documents.query({});

        const userIds = new Set(users.map(u => (u as I_UserEntry)._id));
        const typeSubTypeSet = new Set(structures.map(t => {
            const dt = t as I_DataStructure;
            return `${dt.type}-${dt.subType}`;
        }));

        const faultyDocuments: I_DocumentEntry[] = [];

        for (const doc of documents as I_DocumentEntry[]) {
            let isValid = true;
            if (!userIds.has(doc.owner)) {
                this.logger.warn(`Document ${doc._id} has invalid owner: ${doc.owner}`);
                isValid = false;
            }
            if (!typeSubTypeSet.has(`${doc.type}-${doc.subType}`)) {
                this.logger.warn(`Document ${doc._id} has invalid type-subType: ${doc.type}-${doc.subType}`);
                isValid = false;
            }

            if (!isValid) {
                faultyDocuments.push(doc);
            }
        }

        return faultyDocuments;
    }

    removeStructure(structureID: string, requestingUserID: string): Promise<number> {
        return new Promise((resolve, reject) => {
            this.userHasRole(requestingUserID, "admin").then((isAdmin) => {
                if (!isAdmin) {
                    reject(401);
                    return;
                }

                this.structures.query({_id: structureID}).then((results) => {
                    if (results.length === 0) {
                        reject(404);
                        return;
                    }
                    const structure = results[0] as I_DataStructure;
                    this.structures.remove({_id: structureID}).then((numRemoved: number) => {
                        if (numRemoved > 0) {
                            this.anonymousStructures.remove({
                                type: structure.type,
                                subType: structure.subType
                            }).catch(() => {
                            });
                            this.logger.info("Removed structure:" + JSON.stringify(structureID));
                            resolve(numRemoved);
                        } else {
                            reject(404);
                        }
                    }).catch(reject);
                }).catch(reject);
            });
        })
    }

    // Anonymous structure allowlist methods

    isAnonymousAllowed(type: number, subType: number): Promise<boolean> {
        return new Promise((resolve, reject) => {
            this.anonymousStructures.query({type, subType}).then((results) => {
                resolve(results.length > 0);
            }).catch(reject);
        });
    }

    async getAnonymousAllowedStructures(): Promise<Array<{ type: number, subType: number }>> {
        const results = await this.anonymousStructures.query({});
        return results.map((r: any) => ({type: r.type, subType: r.subType}));
    }

    setAnonymousAllowed(type: number, subType: number, requestingUserID: string): Promise<I_AnonymousStructureEntry> {
        return new Promise((resolve, reject) => {
            this.isAdmin(requestingUserID).then((isAdmin) => {
                if (!isAdmin) {
                    reject(new Error("Only admins can manage anonymous structure allowlist"));
                    return;
                }
                this.anonymousStructures.query({type, subType}).then((results) => {
                    if (results.length > 0) {
                        resolve(results[0] as I_AnonymousStructureEntry);
                        return;
                    }
                    this.anonymousStructures.add({type, subType}).then((result) => {
                        this.logger.info(`Added anonymous allowlist entry: type=${type}, subType=${subType}`);
                        resolve(result as I_AnonymousStructureEntry);
                    }).catch(reject);
                }).catch(reject);
            });
        });
    }

    removeAnonymousAllowed(type: number, subType: number, requestingUserID: string): Promise<number> {
        return new Promise((resolve, reject) => {
            this.isAdmin(requestingUserID).then((isAdmin) => {
                if (!isAdmin) {
                    reject(new Error("Only admins can manage anonymous structure allowlist"));
                    return;
                }
                this.anonymousStructures.remove({type, subType}).then((numRemoved: number) => {
                    this.logger.info(`Removed anonymous allowlist entry: type=${type}, subType=${subType}`);
                    resolve(numRemoved);
                }).catch(reject);
            });
        });
    }

    async getAdminUserID(): Promise<string> {
        return new Promise((resolve, reject) => {
            this.users.query({name: "admin"})
                .then((result) => {
                    if (result.length > 0)
                        resolve((result[0] as I_UserEntry)._id);
                    else
                        reject(new Error("Admin user not found"));
                })
                .catch((error) => {
                    reject(error);
                });
        })
    }

    private getAdminUser(): Promise<I_UserEntry> {
        return new Promise((resolve, reject) => {
            this.users.query({isAdmin: true}).then((result) => {
                if (result.length > 0)
                    resolve(result[0] as I_UserEntry);
                else
                    reject(new Error("No admin user found"));
            })
        })
    }

    // Document methods with access control

    getAllDocuments(requestingUserID: string): Promise<I_DocumentEntry[]> {
        return this.listDocAccess(requestingUserID);
    }

    fetchDocuments(queryObject: I_DocumentQuery, requestingUserID: string): Promise<I_DocumentEntry[]> {
        return new Promise(async (resolve, reject) => {
            try {
                const accessibleDocs = await this.listDocAccess(requestingUserID);

                const matchingDocs = accessibleDocs.filter(doc => {
                    return Object.entries(queryObject).every(([key, value]) => {
                        if (value === undefined || value === null)
                            return true;

                        if (!(key in doc))
                            return false;

                        if (key === '_id')
                            return doc._id === value.toString();

                        // For string values, allow case-insensitive comparison if both are strings
                        if (typeof value === 'string' && typeof doc[key as keyof I_DocumentEntry] === 'string') {
                            return (doc[key as keyof I_DocumentEntry] as string).toLowerCase() === value.toLowerCase();
                        }

                        // For numbers, allow string/number conversion
                        if ((typeof value === 'number' || typeof doc[key as keyof I_DocumentEntry] === 'number') &&
                            !isNaN(Number(value)) && !isNaN(Number(doc[key as keyof I_DocumentEntry]))) {
                            return Number(doc[key as keyof I_DocumentEntry]) === Number(value);
                        }

                        // Default to strict equality
                        return doc[key as keyof I_DocumentEntry] === value;
                    });
                });

                // Return empty array instead of rejecting when no docs found
                if (matchingDocs.length === 0) {
                    return resolve([]);
                }
                resolve(matchingDocs);
            } catch (error) {
                reject(error);
            }
        });
    }

    createDocument(document: I_DocumentCreation, requestingUserID: string, anonymous: boolean = false): Promise<I_DocumentEntry> {
        return this.assertStructureWriteAllowed(document.type, document.subType, requestingUserID)
            .then(() => this.createDocumentUnchecked(document, requestingUserID, anonymous));
    }

    private createDocumentUnchecked(document: I_DocumentCreation, requestingUserID: string, anonymous: boolean): Promise<I_DocumentEntry> {
        return new Promise((resolve, reject) => {
            // Determine the owner for the document
            let ownerId = requestingUserID;

            // If the document should be anonymous, reassign ownership to the admin user
            // and verify that the structure allows anonymous creation
            if (anonymous) {
                const anonymousCheck = this.isAnonymousAllowed(document.type, document.subType).then((allowed) => {
                    if (!allowed) {
                        reject(new Error("ANONYMOUS_NOT_ALLOWED_FOR_STRUCTURE"));
                        return;
                    }
                    this.getAdminUserID().then((adminUserId) => {
                        ownerId = adminUserId;
                        this.createDocumentWithOwner(document, ownerId, true, resolve, reject);
                    }).catch((error) => {
                        this.logger.error("Failed to get admin user:", error);
                        reject(new Error("Failed to get admin user: " + error));
                    });
                }).catch((error) => {
                    this.logger.error("Failed to check anonymous allowlist:", error);
                    reject(new Error("Failed to check anonymous allowlist: " + error));
                });
            } else {
                this.createDocumentWithOwner(document, ownerId, false, resolve, reject);
            }
        });
    }

    private createDocumentWithOwner(document: I_DocumentCreation, ownerId: string, isAnonymous: boolean, resolve: (value: I_DocumentEntry | PromiseLike<I_DocumentEntry>) => void, reject: (reason?: any) => void): void {
        // Set the owner to the specified user
        let newDocument: I_DocumentCreationOwned = {
            content: document.content,
            description: document.description,
            owner: ownerId,
            subType: document.subType,
            title: document.title,
            type: document.type,
            shareWithGroup: document.shareWithGroup,
            shareWithDepartment: document.shareWithDepartment,
            public: document.public
        }

        this.documents.add(newDocument).then((savedDocument) => {
            // For privacy: never log the full document body. The body of an
            // anonymous document may contain identifying information written
            // by the creator. Log only metadata that is safe to expose.
            const saved = savedDocument as I_DocumentEntry;
            const summary = isAnonymous ? this.redactDocumentSummary(saved) : {owner: saved.owner};
            if (isAnonymous) {
                this.logger.debug(`Anonymous document created: ${JSON.stringify(summary)}`);
            } else {
                this.logger.debug(`Document created: ${JSON.stringify(saved)}`);
            }
            resolve(saved);
        }).catch((error) => {
            this.logger.error("Failed to create document:", error);
            reject(error);
        });
    }

    private redactDocumentSummary(doc: I_DocumentEntry): Record<string, unknown> {
        return {
            _id: doc._id,
            type: doc.type,
            subType: doc.subType,
            public: doc.public,
            shareWithGroup: doc.shareWithGroup,
            shareWithDepartment: doc.shareWithDepartment,
            owner: doc.owner,
        };
    }

    /**
     * Low-level update used only by import-remap to set the document owner
     * (and any other field) without the normal owner-change guard. The
     * guard exists to prevent the regular API from transferring ownership
     * of a document between users; that restriction does not apply to
     * import remap, which already ran the access-control check during
     * phase 1.
     */
    private rawUpdateDocument(documentID: string, updateInfo: Record<string, unknown>): Promise<number> {
        // Delegates to the store so the encrypted documents store can keep
        // its at-rest invariant (plaintext payload fields must never
        // coexist with the envelope). Owner changes are explicitly allowed
        // here: the guard exists to prevent the regular API from
        // transferring ownership of a document between users; that
        // restriction does not apply to import remap, which already ran
        // the access-control check during phase 1.
        return this.documents.updateFieldsAllowingOwner(documentID, updateInfo);
    }

    removeDocument(documentID: string, requestingUserID: string): Promise<number> {
        return new Promise(async (resolve, reject) => {
            try {
                // Find the specific document
                this.documents.query({_id: documentID}).then((result) => {
                    if (result.length !== 1) {
                        reject(404);
                        return;
                    }
                    let document = result[0] as I_DocumentEntry;
                    Promise.all([
                        this.isAdmin(requestingUserID),
                        this.assertStructureWriteAllowed(document.type, document.subType, requestingUserID).then(() => true, () => false),
                    ]).then(([isAdmin, roleAllowed]) => {
                        if (!roleAllowed) {
                            reject(403);
                            return;
                        }
                        if (isAdmin || document.owner === requestingUserID) {
                            this.documents.remove({_id: documentID}).then((numRemoved) => {
                                if (numRemoved > 0) {
                                    this.logger.info("Removed document: " + JSON.stringify(documentID));
                                    resolve(numRemoved);
                                } else {
                                    reject(404);
                                }
                            }).catch(reject);
                        } else {
                            reject(401);
                        }
                    });
                });

            } catch (error) {
                reject(error);
            }
        });
    }

    private async initializeDatabase(): Promise<void> {
        if (this._documentEncryptionEnabled) {
            await this.migrateDocumentsToEncryption();
        }

        const userCount = await this.users.count({});
        if (userCount < 1) {
            // #108: the initial administrator no longer has a hardcoded
            // password. ADMIN_INITIAL_PASSWORD lets operators pre-configure
            // it; otherwise a strong per-install random value is generated
            // and printed once to stdout. It is deliberately not written to
            // the log files, because log/general.log persists on disk.
            const configuredPassword = process.env.ADMIN_INITIAL_PASSWORD?.trim();
            if (configuredPassword !== undefined && (configuredPassword.length < 8 || configuredPassword.length === 0)) {
                throw new Error("ADMIN_INITIAL_PASSWORD must be at least 8 characters long");
            }
            const initialPassword = configuredPassword || crypto.randomBytes(24).toString("base64url");

            const addedUser = await this.createUser({
                password: initialPassword,
                name: "admin",
                department: "administration",
                group: "auto-created",
                isAdmin: true,
            });
            const {password: _, ...safeAdmin} = addedUser as any;
            this.logger.info(`Created new admin user: ${JSON.stringify(safeAdmin)}`);
            this.logger.warn("Initial admin created without email — set an email address to enable password recovery");
            if (!configuredPassword && process.env.NODE_ENV !== "test") {
                process.stdout.write([
                    "",
                    "=======================================================================",
                    " DocPouch created the initial administrator account.",
                    "",
                    "   Username: admin",
                    `   Password: ${initialPassword}`,
                    "",
                    " Store this password now and change it immediately after",
                    " logging in. It is not shown again and is not written to",
                    " any log file. Preconfigure it with ADMIN_INITIAL_PASSWORD.",
                    "=======================================================================",
                    "",
                ].join("\n"));
            }
        }

        this.logger.info("Database initialization complete");
    }

    /**
     * Called at startup when document encryption is enabled. Validates
     * that every stored envelope can be decrypted with the configured
     * key (failing fast instead of serving undecryptable documents) and
     * re-stores legacy plaintext records as encrypted envelopes, so the
     * "no unencrypted documents at rest" invariant holds for existing
     * data as well.
     */
    private async migrateDocumentsToEncryption(): Promise<void> {
        const documentsStore = this.documents as EncryptedDocumentStore;
        if (!(documentsStore instanceof EncryptedDocumentStore)) {
            throw new Error("Document encryption is enabled but the documents store has no encryption key");
        }

        let migrated: number;
        try {
            migrated = await documentsStore.migrateToEnvelopeStorage();
        } catch (error) {
        if (error instanceof DocumentDecryptionError) {
            throw new Error(
                "Documents in the database are encrypted but cannot be decrypted with the configured "
                + `DOCUMENT_ENCRYPTION_KEY. Refusing to start with a wrong or missing key. (${error.message})`,
            );
        }
            throw error;
        }

        if (migrated > 0) {
            this.logger.info(`Document encryption enabled: migrated ${migrated} plaintext document(s) to encrypted envelopes`);
            await this.compactDocumentsStore();
        }
        this.logger.info("Document at-rest encryption is ENABLED. Note: database exports (ZIP/JSON) still contain plaintext documents.");
    }

    /**
     * Rewrites the documents datafile so plaintext left behind by the
     * migration (NeDB appends updates instead of rewriting) is purged
     * immediately rather than at the next autocompaction interval.
     */
    private async compactDocumentsStore(): Promise<void> {
        const datastore = this.documents.datastore as any;
        if (datastore.inMemoryOnly) {
            return;
        }
        await new Promise<void>((resolve) => {
            const timeout = setTimeout(() => {
                datastore.removeListener("compaction.done", onDone);
                resolve();
            }, 10000);
            const onDone = () => {
                clearTimeout(timeout);
                resolve();
            };
            datastore.once("compaction.done", onDone);
            datastore.compactDatafileAsync();
        });
    }


}

/**
 * Mirrors the frontend `DOCPOUCH_ID_REGEX` in
 * `src/srv/vue/components/DocumentDisplay.vue`. We only treat strings that
 * look like an auto-generated NeDB id (16 alphanumerics) as potential
 * document or structure references inside `content`.
 */
const DOCPOUCH_ID_REGEX = /^[A-Za-z0-9]{16}$/;

/**
 * Recursively walks an arbitrary `content` value and rewrites any string
 * that matches `DOCPOUCH_ID_REGEX` AND is present in either the documents
 * or structures id-map. Strings that happen to look like ids but do not
 * correspond to a known imported record are left untouched, so unrelated
 * 16-char strings inside free-form content are never corrupted.
 *
 * @param value the content value to walk (object, array, or primitive)
 * @param documentsMap oldId -> newId for imported documents
 * @param structuresMap oldId -> newId for imported structures
 * @param currentDocId the id of the document owning this content, so we
 *                      never rewrite a self-reference
 */
function remapDocLinkStrings(
    value: unknown,
    documentsMap: Map<string, string>,
    structuresMap: Map<string, string>,
    currentDocId: string,
): { value: unknown; changed: boolean } {
    if (typeof value === "string") {
        if (DOCPOUCH_ID_REGEX.test(value) && value !== currentDocId) {
            if (documentsMap.has(value)) {
                return {value: documentsMap.get(value), changed: true};
            }
            if (structuresMap.has(value)) {
                return {value: structuresMap.get(value), changed: true};
            }
        }
        return {value, changed: false};
    }
    if (Array.isArray(value)) {
        let changed = false;
        const out = value.map((item) => {
            const r = remapDocLinkStrings(item, documentsMap, structuresMap, currentDocId);
            if (r.changed) changed = true;
            return r.value;
        });
        return {value: changed ? out : value, changed};
    }
    if (value !== null && typeof value === "object") {
        let changed = false;
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            const r = remapDocLinkStrings(v, documentsMap, structuresMap, currentDocId);
            if (r.changed) changed = true;
            out[k] = r.value;
        }
        return {value: changed ? out : value, changed};
    }
    return {value, changed: false};
}

class CustomStore {
    datastore: NedbInstance;
    name: string;
    description: string;

    constructor(filename: string | undefined, name: string, description: string) {
        if (!filename)
            this.datastore = new (Nedb as any)({inMemoryOnly: true, autoload: true});
        else
            this.datastore = new (Nedb as any)({filename: filename, autoload: true});
        this.name = name;
        this.description = description;
    }

    /**
     * Transformation applied to a record before it is written to the
     * underlying NeDB datastore. Identity by default; the encrypted
     * documents store overrides this.
     */
    protected async encodeForStorage(record: any): Promise<any> {
        return record;
    }

    /**
     * Transformation applied to a record after it was read from the
     * underlying NeDB datastore. Identity by default; the encrypted
     * documents store overrides this.
     */
    protected async decodeFromStorage(record: any): Promise<any> {
        return record;
    }

    /** Raw (untransformed) lookup, used by migration and inspection code. */
    async findRaw(query: object): Promise<any[]> {
        return new Promise((resolve, reject) => {
            this.datastore.find(query, (err: any, docs: any[]) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(docs);
                }
            });
        });
    }

    async count(query: object): Promise<number> {
        return new Promise((resolve, reject) => {
            this.datastore.count(query, (err: any, count: number) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(count);
                }
            });
        });
    }

    async add(inputData: I_DocumentCreationOwned | I_UserCreation | I_StructureCreation | I_AnonymousStructureEntry | I_ProtectedStructureEntry): Promise<I_DocumentEntry | I_UserEntry | I_DataStructure | I_AnonymousStructureEntry | I_ProtectedStructureEntry> {
        const toStore = await this.encodeForStorage(inputData);
        return new Promise((resolve, reject) => {
            this.datastore.insert(toStore, async (err: Error | null, newDocument: any) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(await this.decodeFromStorage(newDocument) as I_DocumentEntry | I_UserEntry | I_DataStructure | I_AnonymousStructureEntry | I_ProtectedStructureEntry);
                }
            });
        });
    }

    async insertMany(inputData: any[]): Promise<void> {
        const toStore: any[] = [];
        for (const record of inputData) {
            toStore.push(await this.encodeForStorage(record));
        }
        return new Promise((resolve, reject) => {
            this.datastore.insert(toStore, (err: Error | null) => {
                if (err) {
                    reject(err);
                } else {
                    resolve();
                }
            });
        });
    }

    async query(query: object): Promise<(I_DocumentEntry | I_UserEntry | I_DataStructure | I_AnonymousStructureEntry | I_ProtectedStructureEntry)[]> {
        return new Promise((resolve, reject) => {
            this.datastore.find(query, async (err: any, newDocument: (I_DocumentEntry | I_UserEntry | I_DataStructure | I_AnonymousStructureEntry | I_ProtectedStructureEntry)[]) => {
                if (err) {
                    reject(err);
                } else {
                    try {
                        const decoded = [];
                        for (const record of newDocument) {
                            decoded.push(await this.decodeFromStorage(record));
                        }
                        resolve(decoded);
                    } catch (decodeError) {
                        reject(decodeError);
                    }
                }
            });
        });
    }

    async remove(query: object): Promise<number> {
        return new Promise((resolve, reject) => {
            this.datastore.remove(query, {multi: true}, (err: any, numRemoved: number) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(numRemoved);
                }
            });
        });
    }

    async update(documentID: string, updateInfo: object): Promise<number> {
        return new Promise((resolve, reject) => {
            if (Object.prototype.hasOwnProperty.call(updateInfo, "owner")) {
                return reject(new Error("Cannot update owner field"));
            }

            const payload: Record<string, unknown> = {...updateInfo};
            for (const k of Object.keys(payload)) {
                if (k.startsWith("$")) {
                    return reject(new Error("Update contains disallowed operator keys"));
                }
            }

            this.datastore.update(
                {_id: documentID},
                {$set: payload},
                {multi: false, upsert: false, returnUpdatedDocs: true}, // returnUpdatedDocs is supported in NeDB
                (err: any, numAffected: number) => {
                    if (err)
                        return reject(err);
                    resolve(numAffected);
                }
            );
        });
    }

    /**
     * Low-level field update that, unlike `update`, allows changing the
     * owner field. Used by the import remap and the admin-only owner
     * reassignment path. The encrypted documents store overrides this with
     * a merge-and-replace write so the stored record stays a valid envelope.
     */
    async updateFieldsAllowingOwner(documentID: string, updateInfo: object): Promise<number> {
        const payload: Record<string, unknown> = {...updateInfo};
        for (const k of Object.keys(payload)) {
            if (k.startsWith("$")) {
                throw new Error("Update contains disallowed operator keys");
            }
        }
        return new Promise((resolve, reject) => {
            this.datastore.update(
                {_id: documentID},
                {$set: payload},
                {multi: false, upsert: false},
                (err: any, numAffected: number) => {
                    if (err)
                        return reject(err);
                    resolve(numAffected);
                }
            );
        });
    }

    /**
     * Replaces the whole stored record (except its _id) with the given
     * document. Used by the mode=replace import path. The record passes
     * through `encodeForStorage`, so encrypted stores persist an envelope.
     */
    async replaceWholeRecord(documentID: string, record: object): Promise<number> {
        const clone: any = {...record};
        delete clone._id;
        const stored = await this.encodeForStorage(clone);
        delete stored._id;
        return new Promise((resolve, reject) => {
            this.datastore.update(
                {_id: documentID},
                stored,
                {multi: false, upsert: false},
                (err: any, numAffected: number) => {
                    if (err)
                        return reject(err);
                    resolve(numAffected);
                }
            );
        });
    }
}

/**
 * Documents store with transparent at-rest encryption. The sensitive
 * payload fields (title, description, content) are encrypted into an
 * envelope with a per-document DEK; the DEK is wrapped with the server's
 * master key. Routing metadata (owner, type, subType, sharing flags, _id)
 * stays plaintext because access control depends on it.
 */
class EncryptedDocumentStore extends CustomStore {
    private readonly kek: Buffer;

    constructor(filename: string | undefined, name: string, description: string, kek: Buffer) {
        super(filename, name, description);
        this.kek = kek;
    }

    protected async encodeForStorage(record: any): Promise<any> {
        if (isEncryptedDocument(record)) {
            // The record already carries an envelope (e.g. a hand-crafted
            // import). Re-encrypt from the decrypted payload so every
            // stored envelope is wrapped with this server's key; an
            // envelope from a foreign key is rejected instead of being
            // stored as permanently unreadable data.
            const payload = decryptDocumentEnvelope(record.enc, this.kek);
            return this.encodeFromPayload(this.splitMetadata(record), payload);
        }
        const metadata = this.splitMetadata(record);
        const payload: EncryptedPayload = {};
        for (const field of ENCRYPTED_FIELDS) {
            if (record[field] !== undefined) {
                payload[field] = record[field];
            }
        }
        return this.encodeFromPayload(metadata, payload);
    }

    /** Copies every non-payload, non-envelope field of a record. */
    private splitMetadata(record: any): any {
        const metadata: any = {};
        for (const [key, value] of Object.entries(record)) {
            if (!(ENCRYPTED_FIELDS as readonly string[]).includes(key) && key !== "enc") {
                metadata[key] = value;
            }
        }
        return metadata;
    }

    private encodeFromPayload(metadata: any, payload: EncryptedPayload): any {
        const envelope: I_EncryptionEnvelope = encryptDocumentPayload(payload, this.kek);
        const stored: any = {...metadata};
        stored.enc = envelope;
        return stored;
    }

    protected async decodeFromStorage(record: any): Promise<any> {
        if (!isEncryptedDocument(record)) {
            // Legacy plaintext record (written before the encryption flag
            // was enabled or during migration): return as-is.
            return record;
        }
        const payload = decryptDocumentEnvelope(record.enc, this.kek);
        const decoded: any = {...record};
        delete decoded.enc;
        for (const field of ENCRYPTED_FIELDS) {
            delete decoded[field];
        }
        Object.assign(decoded, payload);
        return decoded;
    }

    /**
     * Encrypted updates rewrite the whole stored record: the incoming
     * fields are merged with the current (decrypted) record, and the
     * complete payload is re-encrypted into a fresh envelope. This keeps
     * the invariant that an encrypted record contains no plaintext
     * payload fields alongside the envelope, even for partial updates.
     */
    async update(documentID: string, updateInfo: object): Promise<number> {
        return this.mergeAndReplace(documentID, updateInfo, false);
    }

    async updateFieldsAllowingOwner(documentID: string, updateInfo: object): Promise<number> {
        return this.mergeAndReplace(documentID, updateInfo, true);
    }

    private async mergeAndReplace(documentID: string, updateInfo: object, allowOwner: boolean): Promise<number> {
        const payload: Record<string, unknown> = {...updateInfo};
        for (const k of Object.keys(payload)) {
            if (k.startsWith("$")) {
                throw new Error("Update contains disallowed operator keys");
            }
        }
        if (!allowOwner && Object.prototype.hasOwnProperty.call(payload, "owner")) {
            throw new Error("Cannot update owner field");
        }
        const existing = await this.query({_id: documentID}) as any[];
        if (existing.length === 0) {
            return 0;
        }
        const merged: any = {...existing[0], ...payload};
        delete merged._id;
        await this.replaceWholeRecord(documentID, merged);
        return 1;
    }

    /**
     * Startup helper: validates that every stored envelope decrypts with
     * the configured key (fail fast on a wrong/missing key) and re-stores
     * legacy plaintext records as envelopes. Returns the number of
     * migrated records.
     */
    async migrateToEnvelopeStorage(): Promise<number> {
        const rawRecords = await this.findRaw({});
        let migrated = 0;
        for (const raw of rawRecords) {
            if (isEncryptedDocument(raw)) {
                decryptDocumentEnvelope(raw.enc, this.kek);
                continue;
            }
            const clone: any = {...raw};
            const recordId = clone._id;
            delete clone._id;
            const stored = await this.encodeForStorage(clone);
            delete stored._id;
            await new Promise<void>((resolve, reject) => {
                this.datastore.update({_id: recordId}, stored, {multi: false, upsert: false}, (err: any) => {
                    if (err) reject(err);
                    else resolve();
                });
            });
            migrated++;
        }
        return migrated;
    }
}

function isProtectionRole(value: unknown): value is I_ProtectedStructureEntry["minRole"] {
    return value === "manager" || value === "admin" || value === "superadmin";
}

import crypto from "crypto";
import fs from "fs";

/**
 * Envelope encryption for documents at rest (see SECURITY.md).
 *
 * Every document record is stored as routing metadata (owner, type,
 * subType, sharing flags, _id) plus an `enc` envelope that carries the
 * sensitive payload fields (title, description, content) encrypted with
 * a per-document Data Encryption Key (DEK). The DEK itself is wrapped
 * (encrypted) with the server-wide Key Encryption Key (KEK), so rotating
 * the KEK only requires re-wrapping the DEKs, never re-encrypting the
 * payload data.
 *
 * Format (v1), all binary values base64url-encoded:
 *   enc: {
 *     v: 1,
 *     iv:  <nonce of the payload AES-256-GCM encryption>,
 *     tag: <GCM auth tag of the payload encryption>,
 *     data: <ciphertext of the JSON-serialised payload>,
 *     wrappedKey: {
 *       iv:  <nonce of the DEK-wrapping AES-256-GCM encryption>,
 *       tag: <GCM auth tag of the DEK wrapping>,
 *       ct:  <wrapped (encrypted) DEK>,
 *     },
 *   }
 */

export const ENVELOPE_VERSION = 1;

/** Document payload fields that are confidential and live inside the envelope. */
export const ENCRYPTED_FIELDS = ["title", "description", "content"] as const;

export type EncryptedPayload = {
    [K in typeof ENCRYPTED_FIELDS[number]]?: any;
};

export interface I_WrappedKey {
    iv: string;
    tag: string;
    ct: string;
}

export interface I_EncryptionEnvelope {
    v: number;
    iv: string;
    tag: string;
    data: string;
    wrappedKey: I_WrappedKey;
}

/** Thrown when an envelope cannot be decrypted (wrong/missing KEK or corrupted data). */
export class DocumentDecryptionError extends Error {
    constructor(message: string, options?: {cause?: unknown}) {
        super(message);
        this.name = "DocumentDecryptionError";
        if (options?.cause !== undefined) {
            (this as any).cause = options.cause;
        }
    }
}

const MASTER_KEY_BYTES = 32;

function b64uEncode(buffer: Buffer): string {
    return buffer.toString("base64url");
}

function b64uDecode(value: string, what: string): Buffer {
    const decoded = Buffer.from(value, "base64url");
    if (decoded.length === 0) {
        throw new DocumentDecryptionError(`Invalid envelope: ${what} is empty or not base64url`);
    }
    return decoded;
}

/** Generates a fresh 32-byte master key, returned base64url-encoded. */
export function generateMasterKey(): string {
    return b64uEncode(crypto.randomBytes(MASTER_KEY_BYTES));
}

/**
 * Decodes and validates a base64/base64url-encoded 32-byte master key.
 * Throws when the value is not decodable or has the wrong length.
 */
export function decodeMasterKey(value: string): Buffer {
    const trimmed = value.trim();
    let decoded = Buffer.from(trimmed, "base64url");
    if (decoded.length !== MASTER_KEY_BYTES) {
        // Retry as standard base64 for operators who generated the key
        // with `openssl rand -base64 48`-style tooling.
        decoded = Buffer.from(trimmed, "base64");
    }
    if (decoded.length !== MASTER_KEY_BYTES) {
        throw new Error(`Master key must decode to ${MASTER_KEY_BYTES} bytes, got ${decoded.length}`);
    }
    return decoded;
}

/** Detects whether a raw stored record is an encrypted envelope record. */
export function isEncryptedDocument(record: any): boolean {
    const enc = record?.enc;
    return (
        enc !== undefined && enc !== null && typeof enc === "object" &&
        typeof enc.iv === "string" &&
        typeof enc.tag === "string" &&
        typeof enc.data === "string" &&
        enc.wrappedKey !== undefined && enc.wrappedKey !== null && typeof enc.wrappedKey === "object" &&
        typeof enc.wrappedKey.iv === "string" &&
        typeof enc.wrappedKey.tag === "string" &&
        typeof enc.wrappedKey.ct === "string"
    );
}

interface GcmResult {
    iv: Buffer;
    ct: Buffer;
    tag: Buffer;
}

function aesGcmEncrypt(key: Buffer, plaintext: Buffer, aad?: Buffer): GcmResult {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    if (aad) {
        cipher.setAAD(aad);
    }
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {iv, ct, tag: cipher.getAuthTag()};
}

function aesGcmDecrypt(key: Buffer, iv: Buffer, ct: Buffer, tag: Buffer, aad?: Buffer): Buffer {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    if (aad) {
        decipher.setAAD(aad);
    }
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/**
 * Encrypts the sensitive payload fields of a document into an envelope.
 * A fresh DEK is generated per call and wrapped with the KEK.
 */
export function encryptDocumentPayload(payload: EncryptedPayload, kek: Buffer): I_EncryptionEnvelope {
    const dek = crypto.randomBytes(MASTER_KEY_BYTES);
    const serialized = Buffer.from(JSON.stringify(payload), "utf8");
    const dataBox = aesGcmEncrypt(dek, serialized);
    const keyBox = aesGcmEncrypt(kek, dek);
    return {
        v: ENVELOPE_VERSION,
        iv: b64uEncode(dataBox.iv),
        tag: b64uEncode(dataBox.tag),
        data: b64uEncode(dataBox.ct),
        wrappedKey: {
            iv: b64uEncode(keyBox.iv),
            tag: b64uEncode(keyBox.tag),
            ct: b64uEncode(keyBox.ct),
        },
    };
}

/**
 * Decrypts an envelope back into the payload fields. Throws a
 * DocumentDecryptionError when the KEK is wrong or the data was tampered with.
 */
export function decryptDocumentEnvelope(envelope: I_EncryptionEnvelope, kek: Buffer): EncryptedPayload {
    try {
        const keyBox = envelope.wrappedKey;
        const dek = aesGcmDecrypt(
            kek,
            b64uDecode(keyBox.iv, "wrappedKey.iv"),
            b64uDecode(keyBox.ct, "wrappedKey.ct"),
            b64uDecode(keyBox.tag, "wrappedKey.tag"),
        );
        const serialized = aesGcmDecrypt(
            dek,
            b64uDecode(envelope.iv, "iv"),
            b64uDecode(envelope.data, "data"),
            b64uDecode(envelope.tag, "tag"),
        );
        const parsed = JSON.parse(serialized.toString("utf8"));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new DocumentDecryptionError("Decrypted payload is not an object");
        }
        return parsed as EncryptedPayload;
    } catch (error) {
        if (error instanceof DocumentDecryptionError) {
            throw error;
        }
        throw new DocumentDecryptionError(
            "Document decryption failed (wrong key or tampered data)",
            {cause: error},
        );
    }
}

/**
 * Resolves the master key for document encryption.
 *
 * Precedence:
 *   1. DOCUMENT_ENCRYPTION_KEY environment variable (base64/base64url, 32 bytes)
 *   2. Key file (created with restrictive permissions on first use)
 *
 * The file fallback exists so small deployments work out of the box, but it
 * stores the key next to the database and therefore only protects against
 * theft of the database files alone. Operators who need protection against
 * full-server compromise should provide the key via the environment (or a
 * secret manager) and keep it out of any backup of the database directory.
 */
export function resolveDocumentEncryptionKey(options: {
    env: NodeJS.ProcessEnv;
    keyFilePath: string | undefined;
    logger: {warn: (message: string) => void};
    allowFileFallback: boolean;
}): {key: string; source: "env" | "file"} {
    const envValue = options.env.DOCUMENT_ENCRYPTION_KEY;
    if (envValue !== undefined && envValue.trim().length > 0) {
        decodeMasterKey(envValue); // validate early, fail fast
        return {key: envValue.trim(), source: "env"};
    }

    if (!options.allowFileFallback || options.keyFilePath === undefined) {
        throw new Error(
            "DOCUMENT_ENCRYPTION_ENABLED is set but DOCUMENT_ENCRYPTION_KEY is not configured. " +
            "Provide a 32-byte base64 key, e.g. openssl rand -base64 32",
        );
    }

    if (fs.existsSync(options.keyFilePath)) {
        const stored = fs.readFileSync(options.keyFilePath, "utf8").trim();
        if (stored.length === 0) {
            throw new Error(`Key file ${options.keyFilePath} is empty`);
        }
        decodeMasterKey(stored);
        return {key: stored, source: "file"};
    }

    const generated = generateMasterKey();
    fs.writeFileSync(options.keyFilePath, generated + "\n", {encoding: "utf8", mode: 0o600});
    try {
        fs.chmodSync(options.keyFilePath, 0o600);
    } catch {
        // Windows file systems may not support chmod; best effort.
    }
    options.logger.warn(
        `Generated a new document encryption master key and stored it in ${options.keyFilePath}. ` +
        "Back up this file and keep it out of database backups, or provide DOCUMENT_ENCRYPTION_KEY via the environment instead.",
    );
    return {key: generated, source: "file"};
}

import {
    type I_EncryptionEnvelope,
    DocumentDecryptionError,
    decodeMasterKey,
    decryptDocumentEnvelope,
    encryptDocumentPayload,
    generateMasterKey,
    isEncryptedDocument,
    resolveDocumentEncryptionKey,
} from '../../src/srv/DocumentEncryption.js';
import {jest} from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Unit tests for the envelope encryption primitives used for document
// at-rest encryption (see SECURITY.md).

const kek = decodeMasterKey('MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY');

/** Flips the first byte of a base64url-encoded value to simulate tampering. */
function flipBase64Byte(value: string): string {
    const buf = Buffer.from(value, 'base64url');
    buf[0] = buf[0] ^ 0x01;
    return buf.toString('base64url');
}

function makeEnvelope(): I_EncryptionEnvelope {
    return encryptDocumentPayload({title: 't', description: 'd', content: {a: 1}}, kek);
}

describe('decodeMasterKey', () => {
    test('accepts a 32-byte base64 key', () => {
        const raw = Buffer.alloc(32, 7);
        expect(decodeMasterKey(raw.toString('base64')).equals(raw)).toBe(true);
    });

    test('accepts a 32-byte base64url key', () => {
        const raw = Buffer.alloc(32, 9);
        expect(decodeMasterKey(raw.toString('base64url')).equals(raw)).toBe(true);
    });

    test('rejects keys of the wrong length', () => {
        expect(() => decodeMasterKey(Buffer.alloc(16).toString('base64'))).toThrow(/32 bytes/);
        expect(() => decodeMasterKey('not-a-key')).toThrow(/32 bytes/);
    });
});

describe('generateMasterKey', () => {
    test('generates valid, distinct keys', () => {
        const a = generateMasterKey();
        const b = generateMasterKey();
        expect(a).not.toBe(b);
        expect(decodeMasterKey(a).length).toBe(32);
    });
});

describe('encryptDocumentPayload / decryptDocumentEnvelope', () => {
    test('round-trips the payload fields', () => {
        const payload = {
            title: 'Secret title',
            description: 'Secret description',
            content: {nested: {list: [1, 2, 3]}, text: 'hello'},
        };
        const envelope = encryptDocumentPayload(payload, kek);
        expect(envelope.v).toBe(1);
        const decrypted = decryptDocumentEnvelope(envelope, kek);
        expect(decrypted).toEqual(payload);
    });

    test('handles missing payload fields', () => {
        const envelope = encryptDocumentPayload({title: 'only title'}, kek);
        expect(decryptDocumentEnvelope(envelope, kek)).toEqual({title: 'only title'});
    });

    test('uses a fresh DEK and IV per encryption (non-deterministic ciphertext)', () => {
        const payload = {title: 'same input'};
        expect(encryptDocumentPayload(payload, kek).data).not.toBe(encryptDocumentPayload(payload, kek).data);
    });

    test('rejects a wrong key', () => {
        const envelope = makeEnvelope();
        const wrongKey = decodeMasterKey(generateMasterKey());
        expect(() => decryptDocumentEnvelope(envelope, wrongKey)).toThrow(DocumentDecryptionError);
    });

    test('detects tampered payload ciphertext', () => {
        const envelope = makeEnvelope();
        const tampered = {...envelope, data: flipBase64Byte(envelope.data)};
        expect(() => decryptDocumentEnvelope(tampered, kek)).toThrow(DocumentDecryptionError);
    });

    test('detects tampered wrapped key', () => {
        const envelope = makeEnvelope();
        const tampered = {
            ...envelope,
            wrappedKey: {...envelope.wrappedKey, ct: flipBase64Byte(envelope.wrappedKey.ct)},
        };
        expect(() => decryptDocumentEnvelope(tampered, kek)).toThrow(DocumentDecryptionError);
    });

    test('rejects structurally invalid envelopes', () => {
        const bad = {v: 1, iv: '!!!!', tag: '!!!!', data: '!!!!', wrappedKey: {iv: '!!!!', tag: '!!!!', ct: '!!!!'}} as any;
        expect(() => decryptDocumentEnvelope(bad, kek)).toThrow(DocumentDecryptionError);
    });
});

describe('isEncryptedDocument', () => {
    test('recognises envelope records', () => {
        const record = {_id: 'x', owner: 'u', enc: makeEnvelope()};
        expect(isEncryptedDocument(record)).toBe(true);
    });

    test('rejects plaintext records and malformed envelopes', () => {
        expect(isEncryptedDocument({_id: 'x', title: 't'})).toBe(false);
        expect(isEncryptedDocument(null)).toBe(false);
        expect(isEncryptedDocument({_id: 'x', enc: {iv: 'x'}})).toBe(false);
        expect(isEncryptedDocument({_id: 'x', enc: {iv: 'x', tag: 'x', data: 'x', wrappedKey: null}})).toBe(false);
    });
});

describe('resolveDocumentEncryptionKey', () => {
    const warn = jest.fn();
    const base = {logger: {warn}, allowFileFallback: true};

    test('prefers the environment variable', () => {
        const envKey = generateMasterKey();
        const resolved = resolveDocumentEncryptionKey({env: {DOCUMENT_ENCRYPTION_KEY: `  ${envKey}  `}, keyFilePath: undefined, ...base});
        expect(resolved.key).toBe(envKey);
        expect(resolved.source).toBe('env');
        expect(warn).not.toHaveBeenCalled();
    });

    test('rejects an invalid environment key', () => {
        expect(() => resolveDocumentEncryptionKey({env: {DOCUMENT_ENCRYPTION_KEY: 'too-short'}, keyFilePath: undefined, ...base}))
            .toThrow(/32 bytes/);
    });

    test('fails closed without file fallback', () => {
        expect(() => resolveDocumentEncryptionKey({env: {}, keyFilePath: undefined, ...base}))
            .toThrow(/DOCUMENT_ENCRYPTION_KEY/);
    });

    test('creates and reuses a key file', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docpouch-key-'));
        try {
            const keyFilePath = path.join(dir, '.encryption-key');
            const first = resolveDocumentEncryptionKey({env: {}, keyFilePath, ...base});
            expect(first.source).toBe('file');
            expect(warn).toHaveBeenCalled();
            expect(fs.existsSync(keyFilePath)).toBe(true);

            warn.mockClear();
            const second = resolveDocumentEncryptionKey({env: {}, keyFilePath, ...base});
            expect(second.key).toBe(first.key);
            expect(warn).not.toHaveBeenCalled();
        } finally {
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });

    test('rejects an empty key file', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docpouch-key-'));
        try {
            const keyFilePath = path.join(dir, '.encryption-key');
            fs.writeFileSync(keyFilePath, '   \n');
            expect(() => resolveDocumentEncryptionKey({env: {}, keyFilePath, ...base})).toThrow(/empty/);
        } finally {
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });
});

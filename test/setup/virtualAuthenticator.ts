import crypto from 'crypto';

/**
 * Software WebAuthn authenticator for tests. Emulates the parts of a real
 * platform authenticator the server verifies:
 *
 *  - P-256 credential key pair (stored for the lifetime of the object)
 *  - `webauthn.create` response with a `fmt: 'none'` attestation object
 *  - `webauthn.get` assertion response with a DER ES256 signature
 *
 * All CBOR encoding is hand-rolled for the exact structures the library
 * parses — no dependency on simplewebauthn internals.
 */

type CoseKey = Map<number, number | Buffer>;

function encodeCborInt(value: number): Buffer {
    const major = value >= 0 ? 0 : 1;
    const arg = value >= 0 ? value : -1 - value;
    if (arg < 24) return Buffer.from([major << 5 | arg]);
    if (arg < 256) return Buffer.from([major << 5 | 24, arg]);
    if (arg < 65536) {
        const head = Buffer.from([major << 5 | 25]);
        const rest = Buffer.alloc(2);
        rest.writeUInt16BE(arg);
        return Buffer.concat([head, rest]);
    }
    const head = Buffer.from([major << 5 | 26]);
    const rest = Buffer.alloc(4);
    rest.writeUInt32BE(arg);
    return Buffer.concat([head, rest]);
}

function encodeCborLength(major: number, length: number): Buffer {
    if (length < 24) return Buffer.from([major << 5 | length]);
    if (length < 256) return Buffer.from([major << 5 | 24, length]);
    if (length < 65536) {
        const head = Buffer.from([major << 5 | 25]);
        const rest = Buffer.alloc(2);
        rest.writeUInt16BE(length);
        return Buffer.concat([head, rest]);
    }
    throw new Error('CBOR length too large for the test encoder');
}

function encodeCbor(value: any): Buffer {
    if (typeof value === 'number') return encodeCborInt(value);
    if (typeof value === 'string') {
        const bytes = Buffer.from(value, 'utf8');
        return Buffer.concat([encodeCborLength(3, bytes.length), bytes]);
    }
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        const bytes = Buffer.from(value);
        return Buffer.concat([encodeCborLength(2, bytes.length), bytes]);
    }
    if (value instanceof Map) {
        const parts: Buffer[] = [encodeCborLength(5, value.size)];
        for (const [key, entry] of value) {
            parts.push(encodeCbor(key), encodeCbor(entry));
        }
        return Buffer.concat(parts);
    }
    if (typeof value === 'object' && value !== null) {
        const entries = Object.entries(value);
        const parts: Buffer[] = [encodeCborLength(5, entries.length)];
        for (const [key, entry] of entries) {
            parts.push(encodeCbor(key), encodeCbor(entry));
        }
        return Buffer.concat(parts);
    }
    throw new Error(`CBOR test encoder cannot encode ${typeof value}`);
}

function base64url(buffer: Buffer): string {
    return buffer.toString('base64url');
}

export interface VirtualCredential {
    /** base64url credential id (both as rawId/id in ceremony responses) */
    credentialId: string;
    /** base64url COSE public key exactly as verifyRegistrationResponse reports it */
    cosePublicKey: Buffer;
    privateKey: crypto.KeyObject;
    /** Signature counter, incremented on every assertion. */
    signCount: number;
}

export interface CreateCredentialOptions {
    rpId: string;
    /** Origin the ceremony runs on, e.g. http://localhost:3032 */
    origin: string;
    /** base64url challenge from the registration options */
    challenge: string;
    /** Optional user handle bytes (base64url of the server's user id). */
    userHandle?: string;
}

export interface AssertionOptions {
    rpId: string;
    origin: string;
    /** base64url challenge from the authentication options */
    challenge: string;
    credential: VirtualCredential;
    userHandle?: string;
    /** Override the signature counter (to simulate rollback in tests). */
    signCount?: number;
    /** Corrupt the signature to test rejection paths. */
    corruptSignature?: boolean;
}

function clientDataJSON(type: 'webauthn.create' | 'webauthn.get', challenge: string, origin: string): Buffer {
    return Buffer.from(JSON.stringify({type, challenge, origin}), 'utf8');
}

function buildCoseKey(publicKey: crypto.KeyObject): Buffer {
    const jwk = publicKey.export({format: 'jwk'}) as { x: string; y: string };
    const cose: CoseKey = new Map<number, number | Buffer>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, Buffer.from(jwk.x, 'base64url')],
        [-3, Buffer.from(jwk.y, 'base64url')],
    ]);
    return encodeCbor(cose);
}

function buildAuthData(rpId: string, flags: number, signCount: number, attestedCredentialData?: Buffer): Buffer {
    const rpIdHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(signCount >>> 0);
    return Buffer.concat([rpIdHash, Buffer.from([flags]), counter, ...(attestedCredentialData ? [attestedCredentialData] : [])]);
}

/** Generates a fresh credential (key pair + id) without a ceremony. */
export function generateVirtualCredential(): VirtualCredential {
    const {publicKey, privateKey} = crypto.generateKeyPairSync('ec', {namedCurve: 'P-256'});
    const credentialId = crypto.randomBytes(32).toString('base64url');
    const cosePublicKey = buildCoseKey(publicKey);
    return {credentialId, cosePublicKey, privateKey, signCount: 0};
}

/** Emulates navigator.credentials.create(): returns a RegistrationResponseJSON. */
export function createRegistrationResponse(options: CreateCredentialOptions, credential: VirtualCredential): any {
    const aaguid = Buffer.alloc(16);
    const credentialIdBytes = Buffer.from(credential.credentialId, 'base64url');
    const length = Buffer.alloc(2);
    length.writeUInt16BE(credentialIdBytes.length);
    const attestedCredentialData = Buffer.concat([
        aaguid,
        length,
        credentialIdBytes,
        credential.cosePublicKey,
    ]);
    const authData = buildAuthData(options.rpId, 0x45, 0, attestedCredentialData);
    const attestationObject = encodeCbor({
        fmt: 'none',
        attStmt: {},
        authData,
    });
    const clientData = clientDataJSON('webauthn.create', options.challenge, options.origin);
    return {
        id: credential.credentialId,
        rawId: credential.credentialId,
        response: {
            clientDataJSON: base64url(clientData),
            attestationObject: base64url(attestationObject),
            transports: ['internal'],
        },
        type: 'public-key',
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
    };
}

/** Emulates navigator.credentials.get(): returns an AuthenticationResponseJSON. */
export function createAssertionResponse(options: AssertionOptions): any {
    const clientData = clientDataJSON('webauthn.get', options.challenge, options.origin);
    const clientDataHash = crypto.createHash('sha256').update(clientData).digest();
    const effectiveCount = options.signCount ?? ++options.credential.signCount;
    const authData = buildAuthData(options.rpId, 0x05, effectiveCount);
    const signedData = Buffer.concat([authData, clientDataHash]);
    let signature = crypto.sign('sha256', signedData, options.credential.privateKey);
    if (options.corruptSignature) {
        signature = Buffer.from(signature);
        signature[signature.length - 1] ^= 0xff;
    }
    return {
        id: options.credential.credentialId,
        rawId: options.credential.credentialId,
        response: {
            clientDataJSON: base64url(clientData),
            authenticatorData: base64url(authData),
            signature: base64url(signature),
            ...(options.userHandle ? {userHandle: options.userHandle} : {}),
        },
        type: 'public-key',
        clientExtensionResults: {},
    };
}

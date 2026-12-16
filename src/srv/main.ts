// Load .env before any other module import: several modules read
// environment variables at module scope (e.g. webTokenStuff resolves the
// JWT secret at import time), so dotenv must run first. ESM imports are
// evaluated in order, hence this side-effect import comes first.
import 'dotenv/config';
import NetworkManager from "./NetworkManager.js";
import NeDbWrapper, {type INeDbOptions} from "./NeDbWrapper.js";
import EmailService, {type SmtpConfig, resolveEmailBaseUrl, isLoopbackEmailBaseUrl} from "./EmailService.js";
import winston from "winston";
import fs from "fs";
import {checkForUpdates} from "./updateChecker.js";
import {initOidcDatabases, setOidcAdapterLogger} from "./OidcAdapter.js";
import {resolveDocumentEncryptionKey} from "./DocumentEncryption.js";
import type {I_CorsOption} from "../types.ts";

const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS || "*";
const ALLOWED_HEADERS = process.env.ALLOWED_HEADERS || "Content-Type, Authorization, X-Socket-ID";

const origins = ALLOWED_ORIGINS.split(",").map(o => o.trim());
// Default allowed headers include X-Socket-ID which docpouch-client
// sends whenever the socket.io connection is up. Operators can override
// the list via the ALLOWED_HEADERS env var (comma-separated).
const corsOptions: I_CorsOption = {
    origin: origins.length === 1 ? origins[0] : origins,
    allowedHeaders: ALLOWED_HEADERS.split(",").map(h => h.trim())
}

// use environment variables to configure settings
const PORT = parseInt(process.env.PORT || '3030');
const PREFIX = process.env.PREFIX || undefined;
let MEMORY_ONLY: boolean;
if (process.env.MEMORY_ONLY)
    MEMORY_ONLY = process.env.MEMORY_ONLY.toLowerCase() === "true";
else
    MEMORY_ONLY = false

let ANONYMOUS_DOCUMENTS_ENABLED: boolean;
if (process.env.ANONYMOUS_DOCUMENTS_ENABLED)
    ANONYMOUS_DOCUMENTS_ENABLED = process.env.ANONYMOUS_DOCUMENTS_ENABLED.toLowerCase() === "true";
else
    ANONYMOUS_DOCUMENTS_ENABLED = false

const dbPath = "./log"
if (!fs.existsSync(dbPath)) {
    fs.mkdirSync(dbPath);
}

let winstonLogger = winston.createLogger({
    level: process.env.LOG_LEVEL || 'info',
    defaultMeta: { service: 'user-service' },
    format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.printf(({ level, message, timestamp }) => {
            return `[${timestamp}] [${level}] - ${message}`;
        })
    ),
    transports: [
        new winston.transports.Console(),
        new winston.transports.File({
            filename: './log/error.log',
            level: 'error',
        }),
        // General log file transport
        new winston.transports.File({ 
            filename: './log/general.log',
        }),
    ],
});

if (!process.env.ALLOWED_ORIGINS) {
    winstonLogger.warn("ALLOWED_ORIGINS is not set; CORS allows all origins ('*'). Set ALLOWED_ORIGINS to a comma-separated list of trusted origins in production.");
}

// Document at-rest encryption. When enabled, document payload fields
// (title, description, content) are stored as encrypted envelopes in the
// database files (see SECURITY.md). Routing metadata (owner, type,
// subType, sharing flags) stays plaintext because access control depends
// on it.
let DOCUMENT_ENCRYPTION_ENABLED: boolean;
if (process.env.DOCUMENT_ENCRYPTION_ENABLED)
    DOCUMENT_ENCRYPTION_ENABLED = process.env.DOCUMENT_ENCRYPTION_ENABLED.toLowerCase() === "true";
else
    DOCUMENT_ENCRYPTION_ENABLED = false

const documentEncryptionRuntime: {enabled: boolean, key?: string} = {enabled: false};
if (DOCUMENT_ENCRYPTION_ENABLED) {
    const envKey = process.env.DOCUMENT_ENCRYPTION_KEY;
    if (envKey !== undefined && envKey.trim().length > 0) {
        documentEncryptionRuntime.enabled = true;
        documentEncryptionRuntime.key = envKey.trim();
        winstonLogger.info("Document at-rest encryption is ENABLED (master key from DOCUMENT_ENCRYPTION_KEY).");
    } else if (MEMORY_ONLY) {
        documentEncryptionRuntime.enabled = true;
        winstonLogger.warn("Document at-rest encryption is ENABLED with an ephemeral random key (MEMORY_ONLY): encrypted data becomes unreadable when the process exits.");
    } else {
        const resolved = resolveDocumentEncryptionKey({
            env: process.env,
            keyFilePath: "./db/.encryption-key",
            logger: winstonLogger,
            allowFileFallback: true,
        });
        documentEncryptionRuntime.enabled = true;
        documentEncryptionRuntime.key = resolved.key;
        winstonLogger.info(`Document at-rest encryption is ENABLED (master key source: ${resolved.source}).`);
    }
    winstonLogger.warn("Document at-rest encryption is ENABLED. Note: database exports (ZIP/JSON) still contain plaintext documents.");
}

let dbOptions: INeDbOptions = {
    inMemoryOnly: MEMORY_ONLY,
    filenamePrefix: PREFIX
}

checkForUpdates(winstonLogger);

if (ANONYMOUS_DOCUMENTS_ENABLED) {
    winstonLogger.info("Anonymous document creation is ENABLED. The OIDC session store will be in-memory and document creation logs are reduced for privacy.");
}

// When anonymous documents are enabled, force the OIDC adapter to in-memory
// storage so that the session/access-token NeDB files cannot be used to
// correlate user activity with anonymous document creation.
initOidcDatabases('./db', MEMORY_ONLY || ANONYMOUS_DOCUMENTS_ENABLED);
setOidcAdapterLogger(winstonLogger);

const dataManager = new NeDbWrapper(winstonLogger, dbOptions, {
    anonymousDocumentsEnabled: ANONYMOUS_DOCUMENTS_ENABLED,
    documentEncryption: documentEncryptionRuntime,
});

// SMTP / Email configuration
const smtpConfig: SmtpConfig | null = process.env.SMTP_HOST
    ? {
        host: process.env.SMTP_HOST,
        port: parseInt(process.env.SMTP_PORT || '587'),
        secure: process.env.SMTP_SECURE?.toLowerCase() === 'true',
        user: process.env.SMTP_USER || '',
        pass: process.env.SMTP_PASS || '',
        from: process.env.SMTP_FROM || 'DocPouch <noreply@localhost>',
    }
    : null;

// #167: the emails carry the login URL. Prefer the configured BASE_URL,
// fall back to the OIDC issuer origin, and warn when SMTP is configured
// but the URL would only resolve on the server itself.
const baseUrl = resolveEmailBaseUrl(process.env, PORT);
if (smtpConfig && isLoopbackEmailBaseUrl(baseUrl)) {
    winstonLogger.warn(
        `Welcome and password-reset emails will contain the login URL ${baseUrl}, which recipients cannot open. `
        + `Set BASE_URL (or OIDC_ISSUER) to the publicly reachable URL.`
    );
}
const emailService = new EmailService(smtpConfig, winstonLogger, baseUrl);

dataManager.waitForInitialization().then(() => {
    winstonLogger.info("Database initialized, starting server...");
    new NetworkManager(winstonLogger, dataManager, PORT, corsOptions, {anonymousDocumentsEnabled: ANONYMOUS_DOCUMENTS_ENABLED}, emailService);
}).catch((error) => {
    winstonLogger.error(`Failed to initialize database: ${error}`);
    process.exit(1);
});
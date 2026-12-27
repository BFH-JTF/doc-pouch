import type {NextFunction, Request, Response} from 'express';
import express from 'express';
import {rateLimit} from 'express-rate-limit';
import {
    apiRateLimiter,
    writeRateLimiter,
    authRateLimiter,
    authIpRateLimiter,
    forgotPasswordRateLimiter,
    resetPasswordRateLimiter,
    baseRateLimitOptions
} from './rateLimiters.js';
import path from 'path';
import cors from 'cors';
import crypto from 'crypto';
import type {I_UserCreation, I_UserEntry, I_UserUpdate, I_AssignableRole, I_DocumentEntry} from "docpouch-client";
import {effectiveRole, isAssignableRole} from "./roles.js";
import NeDbWrapper, {type DatabaseCollection, type ImportMode, type IImportResult} from "./NeDbWrapper.js";
import winston from "winston";
import SchemaValidator from "./SchemaValidator.js";
import IoSocketServer from "./IoSocketServer.js";
import * as http from "node:http";
import * as os from "node:os";
import fs from "fs";
import multer from "multer";
import { ZipArchive } from "archiver";
import AdmZip from "adm-zip";
import {getCachedUpdateResult} from "./updateChecker.js";
import * as oidc from "oidc-provider";
import OidcAdapter, {seedInitialAccessToken} from "./OidcAdapter.js";
import type {I_CorsOption} from "../types.ts";
import {authenticateRequest} from "./mcp/auth.js";
import McpManager from "./mcp/McpManager.js";
import jwt from "jsonwebtoken";
import {JWTOptions, parseDurationToSeconds} from "./webTokenStuff.js";
import EmailService, {passwordInResponseAllowed} from "./EmailService.js";
import {generatePassword} from "./passwordGenerator.js";
import {resolveTrustProxy, stripUntrustedForwardedHeaders} from "./trustProxy.js";
import {normalizeOidcGroups, stripUserPassword, stripUserPasswords, stripUserPasswordsFromExport} from "./userSanitizer.js";
import PasskeyManager from "./PasskeyManager.js";
import {resolvePasskeyConfig} from "./PasskeyConfig.js";
const DATABASE_COLLECTIONS: DatabaseCollection[] = ["users", "documents", "structures"];
type DatabaseScope = DatabaseCollection | "all";
type ExportFormat = "json" | "zip";

function isDatabaseCollection(value: string): value is DatabaseCollection {
    return DATABASE_COLLECTIONS.includes(value as DatabaseCollection);
}

function parseDatabaseScope(rawScope: unknown): DatabaseScope {
    if (typeof rawScope !== "string" || rawScope.trim().length < 1) {
        return "all";
    }

    const normalized = rawScope.trim().toLowerCase();
    if (normalized === "all") {
        return "all";
    }

    if (isDatabaseCollection(normalized)) {
        return normalized;
    }

    throw new Error("Invalid scope. Allowed values: all, users, documents, structures.");
}

function parseExportFormat(rawFormat: unknown): ExportFormat {
    if (typeof rawFormat !== "string" || rawFormat.trim().length < 1) {
        return "zip";
    }

    const normalized = rawFormat.trim().toLowerCase();
    if (normalized === "zip" || normalized === "json") {
        return normalized;
    }

    throw new Error("Invalid format. Allowed values: zip, json.");
}

function parseImportMode(rawMode: unknown): ImportMode {
    if (typeof rawMode !== "string" || rawMode.trim().length < 1) {
        return "replace";
    }

    const normalized = rawMode.trim().toLowerCase();
    if (normalized === "replace" || normalized === "add" || normalized === "skip") {
        return normalized as ImportMode;
    }

    throw new Error("Invalid import mode. Allowed values: replace, add, skip.");
}

/**
 * Origin of the configured OIDC issuer (scheme + host + port, no path).
 * Used to derive the redirect URIs of the first-party client from
 * trusted configuration instead of client-controlled request headers (#106).
 */
function issuerOrigin(issuer: string): string {
    try {
        return new URL(issuer).origin;
    } catch {
        return issuer.replace(/\/oidc\/?$/, '');
    }
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Resolves the OIDC session-cookie signing key (#108).
 *
 * - When `OIDC_COOKIE_KEY` is configured (after trimming), it is used.
 * - When it is missing and `NODE_ENV=production`, startup fails closed:
 *   session cookies must never be signed with a publicly known constant.
 * - Otherwise (development/test without configuration) a random
 *   per-process key is generated (warned about). OIDC sessions then do
 *   not survive restarts, but cannot be forged.
 */
export function resolveOidcCookieKey(env: NodeJS.ProcessEnv = process.env): string {
    const configured = env.OIDC_COOKIE_KEY?.trim();
    if (configured && configured.length > 0) {
        return configured;
    }
    if (env.NODE_ENV === "production") {
        throw new Error(
            "OIDC_COOKIE_KEY must be set to a strong random value when NODE_ENV=production. Generate one with: openssl rand -base64 32"
        );
    }
    return crypto.randomBytes(32).toString("base64");
}

/**
 * Resolves the Secure flag for OIDC session/interaction cookies (#139).
 *
 * - `OIDC_COOKIE_SECURE=true` forces Secure cookies (e.g. direct HTTPS).
 * - `OIDC_COOKIE_SECURE=false` is an explicit opt-out (e.g. a TLS-terminating
 *   reverse proxy whose X-Forwarded-Proto cannot be trusted because the proxy
 *   is outside the trusted proxy chain, so the connection is not seen as
 *   HTTPS and setting a Secure cookie would fail).
 * - When unset, production defaults to Secure; development does not.
 */
export function resolveOidcCookieSecure(env: NodeJS.ProcessEnv = process.env): boolean {
    const configured = env.OIDC_COOKIE_SECURE?.trim().toLowerCase();
    if (configured === 'true') {
        return true;
    }
    if (configured === 'false') {
        return false;
    }
    return env.NODE_ENV === 'production';
}

/**
 * #139: warns at startup when the OIDC Secure cookie flag is forced while the
 * default trust proxy resolution strips X-Forwarded-Proto from non-loopback
 * peers. TLS-terminating reverse proxies on a Docker bridge / another host
 * then present themselves to the OIDC provider as plain HTTP, and every login
 * fails with "Cannot send secure cookie over unencrypted connection" instead
 * of a message that names the actual remedy (configure TRUST_PROXY).
 */
export function warnIfSecureCookieProxyConflict(logger: winston.Logger, env: NodeJS.ProcessEnv = process.env): void {
    if (!resolveOidcCookieSecure(env)) {
        return;
    }
    let trustSetting: ReturnType<typeof resolveTrustProxy>;
    try {
        trustSetting = resolveTrustProxy(env);
    } catch {
        // An invalid TRUST_PROXY value fails startup with its own clear error.
        return;
    }
    // With 'loopback' (the default) and 'false', forwarded headers are
    // stripped for every peer except (or even including) loopback, so the OIDC
    // provider cannot see an X-Forwarded-Proto hint from a remote proxy.
    if (trustSetting !== 'loopback' && trustSetting !== false) {
        return;
    }
    logger.error(
        `OIDC login behind a TLS-terminating reverse proxy on a non-loopback address will fail with `
        + `"Cannot send secure cookie over unencrypted connection": Secure cookies are forced while `
        + `TRUST_PROXY="${String(trustSetting)}" (loopback-only or disabled) strips X-Forwarded-Proto from non-loopback `
        + `peers, so the provider sees plain HTTP and refuses to set a Secure cookie. `
        + `Fix: set TRUST_PROXY to match that proxy (e.g. "uniquelocal" for private/Docker networks, its IP/CIDR, or a hop count like "1"), `
        + `or set OIDC_COOKIE_SECURE=false to send OIDC cookies without the Secure flag.`
    );
}

/**
 * oidc-provider interaction uids are base64url tokens ([A-Za-z0-9_-]).
 * A request parameter that does not match this shape can never be a real
 * interaction uid, so it is rejected before it is ever interpolated into
 * an HTML template or a redirect target.
 */
function isValidInteractionUid(uid: string | string[] | undefined): uid is string {
    return typeof uid === 'string' && /^[A-Za-z0-9_-]+$/.test(uid) && uid.length <= 128;
}

/**
 * Human-readable descriptions for the OIDC scopes offered on the consent
 * screen. Unknown scopes are rendered as their raw (escaped) name.
 */
const OIDC_SCOPE_DESCRIPTIONS: Record<string, string> = {
    openid: 'Verify your identity',
    profile: 'Read your profile (name)',
    email: 'Read your email address',
    offline_access: 'Keep access while you are offline (refresh tokens)',
    groups: 'Receive your group memberships',
};

/**
 * Resolves whether the CSP should carry the 'upgrade-insecure-requests'
 * directive (#164).
 *
 * - `NODE_ENV=production` alone is not evidence that the deployment
 *   terminates TLS: Docker images always run with NODE_ENV=production but
 *   are frequently exposed over plain HTTP. With the directive sent on an
 *   HTTP document the browser upgrades every subresource and API request
 *   to https:// on a port where nothing listens with TLS, and the admin UI
 *   and API become unusable.
 * - The OIDC issuer is trusted configuration that must be reachable,
 *   so its scheme is used as deployment-level TLS evidence: only a
 *   production instance with an `https://` OIDC_ISSUER gets the directive.
 * - `CSP_UPGRADE_INSECURE_REQUESTS=true`/`=false` forces the directive on
 *   or off for deployments where the issuer scheme does not reflect the
 *   serving scheme (e.g. hybrid or reverse-proxy setups).
 */
export function cspShouldUpgradeInsecureRequests(env: NodeJS.ProcessEnv = process.env): boolean {
    const configured = env.CSP_UPGRADE_INSECURE_REQUESTS?.trim().toLowerCase();
    if (configured === 'true') {
        return true;
    }
    if (configured === 'false') {
        return false;
    }
    if (env.NODE_ENV !== 'production') {
        return false;
    }
    try {
        return new URL(env.OIDC_ISSUER || '').protocol === 'https:';
    } catch {
        return false;
    }
}

export function cspMiddleware(req: Request, res: Response, next: NextFunction) {
    const nonce = crypto.randomBytes(16).toString('base64');
    res.locals.nonce = nonce;
    // #119: 'strict-dynamic' was removed. It makes supporting browsers
    // ignore host-source allowlists like 'self', which would block the
    // SPA's <script src> tags (they do not carry the nonce). The nonce
    // still gates the inline scripts of the interaction pages.
    const csp = [
        "default-src 'none'",
        `script-src 'self' 'nonce-${nonce}'`,
        `style-src 'self' 'nonce-${nonce}'`,
        "img-src 'self' https:",
        "connect-src 'self'",
        "font-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "frame-ancestors 'none'",
        ...(cspShouldUpgradeInsecureRequests() ? ["upgrade-insecure-requests"] : []),
    ].join('; ');

    res.setHeader('Content-Security-Policy', csp);
    next();
}

// ---------------------------------------------------------------------------
// Admin OIDC management helpers
// ---------------------------------------------------------------------------

/**
 * Validates a user-supplied redirect / post-logout URI list for the admin
 * OIDC endpoints: every entry must be a valid absolute URL using https —
 * except on loopback hosts (localhost, 127.0.0.1, ::1, *.localhost), where
 * plain http is accepted too, matching what local development and the test
 * setup use. Returns the error message for the first offending URI, or null
 * when the list is acceptable.
 */
function validateOidcUriList(uris: string[]): string | null {
    for (const uri of uris) {
        let parsed: URL;
        try {
            parsed = new URL(uri);
        } catch {
            return `Invalid redirect URI: '${uri}' is not a valid absolute URL`;
        }
        const host = parsed.hostname.toLowerCase();
        const loopback = host === 'localhost'
            || host === '127.0.0.1'
            || host === '::1'
            || host === '[::1]'
            || host.endsWith('.localhost');
        if (parsed.protocol === 'https:') continue;
        if (parsed.protocol === 'http:' && loopback) continue;
        return `Invalid redirect URI: '${uri}' must use https (plain http is only allowed for loopback hosts such as localhost)`;
    }
    return null;
}

/** Masks a token value for listings: enough context to recognize it, not enough to use it. */
function maskToken(token: string): string {
    if (token.length <= 12) {
        return `…${token.slice(-2)}`;
    }
    return `${token.slice(0, 8)}…${token.slice(-4)}`;
}

/** Response shape for the admin OIDC client listing (snake_case → camelCase, no internals). */
function summarizeOidcClient(record: any) {
    return {
        clientId: record?.client_id ?? record?._id,
        clientName: record?.client_name ?? '',
        redirectUris: record?.redirect_uris ?? [],
        postLogoutRedirectUris: record?.post_logout_redirect_uris ?? [],
        tokenEndpointAuthMethod: record?.token_endpoint_auth_method,
        allowedScopes: record?.allowed_scopes,
        createdAt: record?.client_id_issued_at,
        builtin: (record?.client_id ?? record?._id) === 'docpouch-admin-ui',
    };
}

/**
 * Client auth methods that require a client secret (confidential clients).
 * `none` clients are public and authenticate with PKCE only.
 */
const OIDC_SECRET_AUTH_METHODS = new Set(['client_secret_basic', 'client_secret_post']);

/** Server-generated client secret — same entropy as the DCR secretFactory. */
function generateClientSecret(): string {
    return crypto.randomBytes(64).toString('base64url');
}

/** Response shape for the admin registration-token listing (value masked). */
function summarizeRegistrationToken(record: any) {
    const token: string = record?.jti ?? record?._id ?? '';
    return {
        token: maskToken(token),
        label: record?.label,
        // The provider stores epoch seconds; the adapter may add an
        // `expiresAt` wall-clock millisecond stamp alongside.
        createdAt: record?.iat !== undefined ? record.iat * 1000 : undefined,
        expiresAt: record?.expiresAt ?? (record?.exp ? record.exp * 1000 : undefined),
        bootstrap: token === process.env.OIDC_REGISTRATION_TOKEN?.trim(),
    };
}

export default class NetworkManager {
    corsOptions: any;
    port: number;
    private readonly expressApp: express.Application;
    dataManager: NeDbWrapper;
    private socketServer: IoSocketServer
    webServer: http.Server
    logger: winston.Logger
    validator: SchemaValidator
    oidcProvider: any
    private readonly anonymousDocumentsEnabled: boolean;
    private readonly autoConsentClientIds: Set<string>;
    /**
     * Legacy bootstrap dynamic-registration token (OIDC_REGISTRATION_TOKEN)
     * when configured — seeded into the OIDC adapter as an InitialAccessToken
     * record at startup. Absent when the env var is unset or blank, in which
     * case dynamic registration is only possible with tokens minted through
     * the admin API. See the registration feature config and #107.
     */
    private readonly bootstrapRegistrationToken?: string;
    private mcpManager?: McpManager;
    emailService: EmailService;
    /**
     * Passkey (WebAuthn) endpoints + login-token issuance. Undefined when no
     * WebAuthn RP ID could be derived (see resolvePasskeyConfig) — every
     * passkey feature then stays disabled.
     */
    passkeyManager?: PasskeyManager;

    constructor(logger: winston.Logger, dataManager: NeDbWrapper, port: number, corsOptions: I_CorsOption, runtimeOptions: {
        anonymousDocumentsEnabled?: boolean
    } = {}, emailService: EmailService) {
        this.corsOptions = corsOptions;
        this.port = port;
        this.expressApp = express();
        // #139: resolve TRUST_PROXY once, keep the Express setting and the
        // forwarded-header stripping (and the #139 startup conflict check)
        // in sync with the same effective value.
        const trustSetting = resolveTrustProxy();
        this.expressApp.set('trust proxy', trustSetting);
        this.expressApp.use(stripUntrustedForwardedHeaders(trustSetting));
        warnIfSecureCookieProxyConflict(logger);
        this.dataManager = dataManager;
        this.logger = logger;
        this.anonymousDocumentsEnabled = runtimeOptions.anonymousDocumentsEnabled ?? false;
        // #107: clients whose consent is granted silently (first-party
        // applications). Every other client must be approved explicitly by
        // the signed-in user on the consent screen.
        this.autoConsentClientIds = new Set(
            (process.env.OIDC_AUTO_CONSENT_CLIENTS || 'docpouch-admin-ui')
                .split(',')
                .map(entry => entry.trim())
                .filter(entry => entry.length > 0)
        );
        // #107: when OIDC_REGISTRATION_TOKEN is set, it is seeded into the
        // OIDC adapter at startup as the legacy "bootstrap" initial access
        // token (seedInitialAccessToken) so the documented behavior
        // of the env var is preserved. oidc-provider runs the registration
        // endpoint in adapter-backed mode (initialAccessToken: true): every
        // POST /oidc/reg must present a valid InitialAccessToken record —
        // either the bootstrap token, or one minted via the admin API
        // (/api/oidc-registration-tokens). With neither present the endpoint
        // fails closed (401), which is the #107 invariant. The previous
        // static-string mode had to go: it could not coexist with
        // admin-minted tokens.
        const registrationToken = process.env.OIDC_REGISTRATION_TOKEN?.trim() ?? '';
        this.bootstrapRegistrationToken = registrationToken.length > 0 ? registrationToken : undefined;
        if (!this.bootstrapRegistrationToken) {
            this.logger.warn('OIDC_REGISTRATION_TOKEN is not set; dynamic client registration is only possible with tokens minted by an administrator.');
        }
        this.validator = new SchemaValidator(logger);
        this.emailService = emailService;
        dataManager.setEmailService(emailService);
        const jwksFile = path.join(process.cwd(), 'db', 'oidc-jwks.json');

        let jwks: any;
        if (fs.existsSync(jwksFile)) {
            jwks = JSON.parse(fs.readFileSync(jwksFile, 'utf8'));
            // #119: the JWKS file contains the OIDC signing private key.
            // Restrict it to the owning user, also fixing files written by
            // older versions with the platform default (0644).
            try {
                fs.chmodSync(jwksFile, 0o600);
            } catch {
                // Windows ignores POSIX modes.
            }
            this.logger.info('Loaded existing JWKS from disk');
        } else {
            // Generate static JWKS for token signing (development/simple setup)
            this.logger.info('Generating new JWKS key pair');
            const {publicKey, privateKey} = crypto.generateKeyPairSync('rsa', {
                modulusLength: 4096,
                publicKeyEncoding: {type: 'spki', format: 'pem'},
                privateKeyEncoding: {type: 'pkcs8', format: 'pem'}
            });

            const keyPair = crypto.createPrivateKey(privateKey);
            const jwk = keyPair.export({format: 'jwk'});
            const publicJwk = crypto.createPublicKey(publicKey).export({format: 'jwk'});

            jwks = {
                keys: [{
                    kty: 'RSA',
                    use: 'sig',
                    alg: 'RS256',
                    kid: 'docpouch-key-1',
                    ...publicJwk,
                    d: jwk.d,
                    p: jwk.p,
                    dp: jwk.dp,
                    dq: jwk.dq,
                    q: jwk.q,
                    qi: jwk.qi
                }]
            };

            if (!fs.existsSync(path.dirname(jwksFile))) {
                fs.mkdirSync(path.dirname(jwksFile), {recursive: true});
            }
            // #119: written with 0600 — the file holds the private key.
            fs.writeFileSync(jwksFile, JSON.stringify(jwks, null, 2), 'utf8');
            try {
                fs.chmodSync(jwksFile, 0o600);
            } catch {
                // Windows ignores POSIX modes.
            }
            this.logger.info('Persisted new JWKS to disk');
        }

        // Determine the correct issuer based on environment
        if (!process.env.OIDC_ISSUER) {
            throw new Error('OIDC_ISSUER environment variable is required for OIDC provider initialization');
        }
        const issuer = process.env.OIDC_ISSUER;
        this.logger.info(`Initializing OIDC provider with issuer: ${issuer}`);

        // #108: the cookie signing key comes from configuration; a missing
        // key fails closed in production and falls back to a random
        // per-process key (warned about) elsewhere.
        if (!process.env.OIDC_COOKIE_KEY?.trim()) {
            this.logger.warn('OIDC_COOKIE_KEY is not set; using a random per-process key. OIDC sessions will not survive restarts. Set OIDC_COOKIE_KEY in production.');
        }
        const oidcCookieKeys = [resolveOidcCookieKey()];

        this.oidcProvider = new oidc.Provider(issuer, {
            adapter: OidcAdapter,
            jwks: jwks,
            cookies: {
                keys: oidcCookieKeys,
                long: {
                    secure: resolveOidcCookieSecure(),
                    httpOnly: true,
                    sameSite: 'lax'
                },
                short: {
                    secure: resolveOidcCookieSecure(),
                    httpOnly: true,
                    sameSite: 'lax'
                },
                names: {
                    session: '_session',
                    interaction: '_interaction',
                    resume: '_interaction_resume'
                }
            },
            features: {
                devInteractions: {enabled: false},
                rpInitiatedLogout: {
                    enabled: true,
                    logoutSource: async function (ctx: any, form: string) {
                        // Diagnostic logging for "xsrf token invalid" debugging.
                        // The XSRF secret in oidc-provider@9.x is regenerated on
                        // every GET to /end_session and stored in
                        // ctx.oidc.session.state.secret (see
                        // node_modules/oidc-provider/lib/shared/xsrf.js). The
                        // hidden form input below must carry that exact secret;
                        // any mismatch at POST /end_session/confirm results in
                        // "xsrf token invalid". When that happens the most
                        // useful thing to see is whether the form actually
                        // contains the secret, what session uid the server is
                        // holding, and whether an interaction is in flight.
                        const xsrfMatch = form.match(/name="xsrf" value="([^"]+)"/);
                        ctx.logger?.debug({
                            event: 'logoutSource.render',
                            // #119: never log the XSRF secret itself.
                            xsrf: xsrfMatch ? '[present]' : 'NOT_FOUND',
                            sessionUid: ctx.oidc?.session?.uid,
                            sessionAccountId: ctx.oidc?.session?.accountId,
                            sessionDestroyed: ctx.oidc?.session?.destroyed,
                            sessionTransient: ctx.oidc?.session?.transient,
                            sessionState: ctx.oidc?.session?.state
                                ? {
                                    hasSecret: !!ctx.oidc.session.state.secret,
                                    clientId: ctx.oidc.session.state.clientId
                                }
                                : null,
                            interaction: ctx.oidc?.entities?.Interaction
                                ? {
                                    uid: ctx.oidc.entities.Interaction.uid,
                                    prompt: (ctx.oidc.entities.Interaction as any).prompt?.name
                                }
                                : null,
                            params: ctx.oidc?.params
                                ? {
                                    post_logout_redirect_uri: ctx.oidc.params.post_logout_redirect_uri,
                                    state: ctx.oidc.params.state,
                                    id_token_hint_present: !!ctx.oidc.params.id_token_hint,
                                    client_id: ctx.oidc.params.client_id
                                }
                                : null
                        });
                        const htmlPath = fs.existsSync(path.resolve(process.cwd(), 'dist/srv/oidc-logout.html'))
                            ? path.resolve(process.cwd(), 'dist/srv/oidc-logout.html')
                            : path.resolve(process.cwd(), 'src/srv/oidc-logout.html');
                        let html = fs.readFileSync(htmlPath, 'utf8');
                        const actionMatch = form.match(/action="([^"]+)"/);
                        const rawRedirectUri = ctx.oidc?.session?.state?.postLogoutRedirectUri || '/';
                        // If the URI is a proxy (contains a nested post_logout_redirect_uri query param),
                        // extract the actual RP return URL for the cancel button
                        const nestedMatch = rawRedirectUri.match(/[?&]post_logout_redirect_uri=([^&]+)/);
                        const cancelUrl = nestedMatch ? decodeURIComponent(nestedMatch[1]) : rawRedirectUri;
                        html = html.replace(/__NONCE__/g, ctx.res.locals?.nonce || '');
                        html = html.replace('__ACTION_URL__', actionMatch ? actionMatch[1] : '');
                        html = html.replace('__XSRF__', xsrfMatch ? xsrfMatch[1] : '');
                        // #119: the return URL is HTML-escaped before being
                        // interpolated into the template.
                        html = html.replace('__POST_LOGOUT_REDIRECT_URI__', escapeHtml(cancelUrl));
                        ctx.body = html;
                    },
                    postLogoutSuccessSource: async function renderLogoutSuccessPage(ctx: any) {
                        const cookieNames = ['_session', '_interaction', '_interaction_resume'];
                        const cookieOptions = {
                            path: '/',
                            httpOnly: true,
                            secure: resolveOidcCookieSecure(),
                            sameSite: 'lax' as const,
                            maxAge: 0
                        };

                        cookieNames.forEach(name => {
                            ctx.cookies.set(name, '', cookieOptions);
                            ctx.cookies.set(`${name}.sig`, '', cookieOptions);
                        });

                        ctx.logger?.debug({
                            event: 'postLogoutSuccessSource.render',
                            sessionUid: ctx.oidc?.session?.uid,
                            sessionDestroyed: ctx.oidc?.session?.destroyed,
                            sessionAccountId: ctx.oidc?.session?.accountId
                        });

                        const display = ctx.oidc.client?.clientName || ctx.oidc.client?.clientId;

                        // Resolve the post_logout_redirect_uri from the session
                        // state. If the RP registered the /oidc/logout-redirect
                        // proxy as its post_logout_redirect_uri, the actual RP
                        // URL is nested as ?post_logout_redirect_uri=... and we
                        // need to unwrap it (mirrors the logic in logoutSource).
                        const rawRedirectUri = ctx.oidc?.session?.state?.postLogoutRedirectUri;
                        let returnUrl = '/';
                        if (rawRedirectUri) {
                            const nestedMatch = rawRedirectUri.match(/[?&]post_logout_redirect_uri=([^&]+)/);
                            returnUrl = nestedMatch ? decodeURIComponent(nestedMatch[1]) : rawRedirectUri;
                        }
                        const returnUrlJs = JSON.stringify(returnUrl);

                        ctx.body = `<!DOCTYPE html>
                          <html lang="en">
                          <head>
                            <meta charset="UTF-8">
                            <meta content="width=device-width, initial-scale=1.0" name="viewport">
                            <title>DocPouch - Logout Success</title>
                            <style nonce="${ctx.res.locals?.nonce || ''}">
                              * {
                                margin: 0;
                                padding: 0;
                                box-sizing: border-box;
                              }
                              
                              body {
                                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, sans-serif;
                                background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
                                min-height: 100vh;
                                display: flex;
                                align-items: center;
                                justify-content: center;
                                padding: 20px;
                              }
                              
                              .login-container {
                                background: white;
                                border-radius: 12px;
                                box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
                                padding: 40px;
                                max-width: 400px;
                                width: 100%;
                                text-align: center;
                              }
                              
                              .logo {
                                text-align: center;
                                margin-bottom: 30px;
                              }
                              
                              .logo-img {
                                width: 80px;
                                height: 80px;
                                margin-bottom: 12px;
                              }
                              
                              .logo h1 {
                                color: #667eea;
                                font-size: 32px;
                                margin-bottom: 8px;
                              }
                              
                              .success-message {
                                background: #e8f5e9;
                                color: #2e7d32;
                                padding: 16px;
                                border-radius: 8px;
                                margin: 20px 0;
                                font-size: 16px;
                              }
                              
                              .info {
                                background: #e3f2fd;
                                color: #1976d2;
                                padding: 12px;
                                border-radius: 8px;
                                margin-top: 20px;
                                font-size: 14px;
                              }
                              
                              button {
                                width: 100%;
                                padding: 14px;
                                background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
                                color: white;
                                border: none;
                                border-radius: 8px;
                                font-size: 16px;
                                font-weight: 600;
                                cursor: pointer;
                                transition: transform 0.2s, box-shadow 0.2s;
                                margin-top: 20px;
                              }
                              
                              button:hover {
                                transform: translateY(-2px);
                                box-shadow: 0 4px 12px rgba(102, 126, 234, 0.4);
                              }
                            </style>
                          </head>
                          <body>
                            <div class="login-container">
                              <div class="logo">
                                <img alt="DocPouch" class="logo-img" src="/oidc/static/docPouch.png">
                                <h1>DocPouch</h1>
                                <p>Sign out successful</p>
                              </div>
                              
                              <div class="success-message">
                                Your sign-out ${display ? `with ${display}` : ''} was successful.
                              </div>
                              
                              <div class="info">
                                You have been successfully signed out of DocPouch.
                              </div>
                              
                              <button id="returnToAppBtn">
                                Return to Application
                              </button>
                            </div>
                          </body>
                          <script nonce="${ctx.res.locals?.nonce || ''}">
                            document.getElementById('returnToAppBtn').addEventListener('click', () => {
                              window.location.href = ${returnUrlJs};
                            });
                          </script>
                          </html>`;
                    }
                },
                revocation: {enabled: true},
                backchannelLogout: {enabled: true},
                pushedAuthorizationRequests: {enabled: true},
                // #140: RFC 7662 token introspection so resource servers (e.g.
                // Toolchain Family backends) can verify active / client_id /
                // scope of a token they received, preventing a token issued to
                // one client from being replayed against another tool. The
                // strict allowedPolicy restricts every client — public and
                // confidential — to introspecting tokens that were issued to
                // itself; anything else answers {active: false}.
                introspection: {
                    enabled: true,
                    allowedPolicy: async (ctx, client, token) => token.clientId === client.clientId,
                },
                registration: {
                    // #107: adapter-backed initial access tokens. Every
                    // POST /oidc/reg must present a valid InitialAccessToken
                    // record (bootstrap token seeded from
                    // OIDC_REGISTRATION_TOKEN, or an admin-minted token);
                    // with none stored the endpoint fails closed (401).
                    enabled: true,
                    initialAccessToken: true,
                    issueRegistrationAccessToken: true,
                    secretFactory: (ctx) => {
                        return crypto.randomBytes(64).toString('base64url');
                    }
                },
                registrationManagement: {enabled: true, rotateRegistrationAccessToken: false},
            },
            // Additional configuration for proper logout handling
            clients: [
                {
                    client_id: 'docpouch-admin-ui',
                    client_name: 'DocPouch Admin UI',
                    redirect_uris: [process.env.OIDC_REDIRECT_URI || `${issuerOrigin(issuer)}/`],
                    post_logout_redirect_uris: [
                        process.env.OIDC_POST_LOGOUT_REDIRECT_URI || process.env.OIDC_REDIRECT_URI || `${issuerOrigin(issuer)}/`,
                        `${issuerOrigin(issuer)}/oidc/logout-redirect`,
                    ],
                    grant_types: ['authorization_code', 'refresh_token'],
                    response_types: ['code'],
                    token_endpoint_auth_method: 'none',
                    application_type: 'web',
                }
            ],
            // Configure which scopes are available to clients
            scopes: ['openid', 'profile', 'email', 'offline_access', 'groups'],
            // Add specific configuration for end_session endpoint
            routes: {
                authorization: '/auth',
                token: '/token',
                userinfo: '/userinfo',
                jwks: '/jwks',
                revocation: '/revocation',
                registration: '/reg',
                end_session: '/end_session',  // Explicitly define the end_session route
                introspection: '/introspection',
                pushed_authorization_request: '/par'
            },
            interactions: {
                url: (ctx, interaction) => {
                    return `/interaction/${interaction.uid}`;
                }
            },
            // #150: oidc-provider does not map granted scopes to standard
            // claims on its own; without this mapping account.claims() below
            // is never asked for `name`/`email` and userinfo carried only
            // `sub` even when `profile`/`email` were granted. The account
            // already supplies all claims below for the matching scopes.
            //
            // email_verified is emitted as true: mailbox reachability is
            // enforced at user-creation time (creation rolls back when the
            // generated password cannot be delivered), which is the closest
            // thing to verification DocPouch has.
            //
            // updated_at is the record timestamp stamped by the users store
            // (NeDB timestampData) and is omitted for users that have not
            // been touched since timestamps were introduced.
            claims: {
                profile: ['name', 'preferred_username', 'updated_at'],
                email: ['email', 'email_verified'],
                groups: ['groups']
            },
            // Claims for granted scopes are served twice: from the userinfo
            // endpoint and duplicated into the id_token. Panva's default
            // (conformIdTokenClaims: true) puts them in userinfo only, which
            // trips relying parties that parse the id_token directly (the
            // Core spec allows either); many widely deployed RPs (e.g.
            // Grafana's legacy setup) only look at the id_token, so
            // wide compatibility wins here.
            conformIdTokenClaims: false,
            findAccount: async (ctx, sub, token) => {
                const user = await (this as any).dataManager.getUserByID(sub);
                if (!user) return undefined;
                return {
                    accountId: sub,
                    async claims(use, scope) {
                        const result: Record<string, unknown> = {sub};
                        if (scope) {
                            const scopes = scope.split(' ');
                            if (scopes.includes('profile')) {
                                // `name` and `preferred_username` carry the
                                // login username: DocPouch has no separate
                                // display-name field, so the login name is
                                // the best value for both claims.
                                result.name = (user as any).name;
                                result.preferred_username = (user as any).name;
                                if ((user as any).updatedAt) {
                                    result.updated_at = Math.floor(new Date((user as any).updatedAt).getTime() / 1000);
                                }
                            }
                            if (scopes.includes('email') && (user as any).email) {
                                result.email = (user as any).email;
                                result.email_verified = true;
                            }
                            // RP-facing group memberships (`groups` scope).
                            // Deliberately separate from the document-sharing
                            // `group`/`department` fields, which are never
                            // emitted here. Always an array so relying parties
                            // can rely on the claim being present once the
                            // scope was granted; an empty array means the
                            // user has no memberships.
                            if (scopes.includes('groups')) {
                                const memberships = (user as any).oidcGroups;
                                result.groups = Array.isArray(memberships)
                                    ? memberships.filter((g: unknown) => typeof g === 'string' && g.length > 0)
                                    : [];
                            }
                        }
                        return result as any;
                    }
                };
            },
            ttl: {
                Session: parseDurationToSeconds(process.env.SESSION_TIMEOUT || "24h"),
                Grant: parseDurationToSeconds(process.env.SESSION_TIMEOUT || "24h"),
                AccessToken: parseDurationToSeconds(process.env.SESSION_TIMEOUT || "24h"),
                IdToken: parseDurationToSeconds(process.env.SESSION_TIMEOUT || "24h"),
                RefreshToken: parseDurationToSeconds(process.env.SESSION_TIMEOUT || "24h"),
                Interaction: 300,
            },
            renderError: (ctx, out, error) => {
                const err = error as any;
                console.error('OIDC renderError:', err.message, err.error_description, err.error_detail, err.stack);
                // #139: the cookie error names the wrong layer. Point operators
                // at the TRUST_PROXY / OIDC_COOKIE_SECURE remedy instead.
                if (err?.message === 'Cannot send secure cookie over unencrypted connection') {
                    ctx.status = err?.status || 500;
                    ctx.body = {
                        error: err.message,
                        error_description: 'Cannot send secure cookie over unencrypted connection: the OIDC provider did not see this request as HTTPS. '
                            + 'If TLS terminates on a reverse proxy that is not on loopback, set TRUST_PROXY (e.g. "uniquelocal", a CIDR like "172.16.0.0/12", or a hop count like "1") '
                            + 'so the forwarded PROTO header is trusted, or set OIDC_COOKIE_SECURE=false.'
                    };
                    return;
                }
                ctx.status = err?.status || 500;
                ctx.body = {
                    error: err?.message || 'Unknown error',
                    error_description: err?.error_description || err?.description || 'An error occurred'
                };
            }
        });

        this.oidcProvider.proxy = true;

        // Configure trusted headers for proxy
        this.oidcProvider.app.proxy = true;
        this.oidcProvider.app.keys = oidcCookieKeys;

        // #107: seed the legacy bootstrap registration token (if the
        // env var is set) so POST /oidc/reg keeps accepting it. The seed is
        // asynchronous but deterministic: an existing record is kept as-is,
        // and the insert completes long before the first request is served.
        if (this.bootstrapRegistrationToken) {
            seedInitialAccessToken(this.bootstrapRegistrationToken)
                .catch((err: Error) => {
                    this.logger.error(`Failed to seed the bootstrap OIDC registration token: ${err.message}`);
                });
        }

        this.webServer = this.expressApp.listen(this.port, () => {
            const networkInterfaces = os.networkInterfaces();
            let hostAddress = 'localhost';

            for (const key in networkInterfaces) {
                if (key.includes('docker') || key.includes('br-') || key.toLowerCase().includes('vethernet')) continue;
                const addresses = networkInterfaces[key];
                if (!addresses) continue;
                for (const address of addresses) {
                    if (address.family === 'IPv4' && !address.internal) {
                        hostAddress = address.address;
                        break;
                    }
                }
            }

            this.logger.log("info", `Server is running on ${hostAddress}:${this.port}`);
            this.logger.info(`Session timeout: ${JWTOptions.settings.expiresIn} (JWT), ${parseDurationToSeconds(JWTOptions.settings.expiresIn as string)}s (OIDC TTLs)`);
        });
        this.webServer.on('error', (err: NodeJS.ErrnoException) => {
            if (err.code === 'EADDRINUSE') {
                this.logger.error(`Port ${this.port} is already in use. Is another DocPouch instance or a Docker container holding it? Exiting.`);
            } else {
                this.logger.error(`HTTP server error: ${err.message}`);
            }
            process.exit(1);
        });
        this.socketServer = new IoSocketServer(this, {
            secret: JWTOptions.secret,
            algorithm: JWTOptions.settings.algorithm,
            issuer: JWTOptions.settings.issuer
        })
        // Passkey (WebAuthn) support. Resolution is fail-safe: with no
        // derivable RP ID the manager stays undefined and every passkey
        // endpoint is absent (the OIDC login page hides its button).
        const passkeyResolution = resolvePasskeyConfig();
        for (const warning of passkeyResolution.warnings) {
            this.logger.warn(`[passkeys] ${warning}`);
        }
        if (passkeyResolution.config) {
            this.passkeyManager = new PasskeyManager(logger, dataManager, passkeyResolution.config);
            this.logger.info(`[passkeys] enabled for RP ID "${passkeyResolution.config.rpID}"`);
        }
        this.initializeExpress();
    }

    public async stop(): Promise<void> {
        if (this.mcpManager) await this.mcpManager.close();
        this.socketServer.close();
        this.dataManager.stop();
        return new Promise((resolve) => {
            this.webServer.close(() => resolve());
        });
    }

    private redactDocumentSummary(doc: any): Record<string, unknown> {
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
     * Reads a server-rendered HTML template from the build output
     * (production) or the source tree (development).
     */
    private resolveServerHtml(filename: string): string {
        const distPath = path.resolve(process.cwd(), 'dist/srv', filename);
        if (fs.existsSync(distPath)) {
            return fs.readFileSync(distPath, 'utf8');
        }
        return fs.readFileSync(path.resolve(process.cwd(), 'src/srv', filename), 'utf8');
    }

    /**
     * #135: build (or extend) the Grant that satisfies the current consent
     * prompt. oidc-provider attaches the grant that already covers this
     * client/account (e.g. remembered from a previous authorization, or the
     * in-flight grant of the current flow) to the interaction payload, and
     * `interactionDetails()` exposes it as `grantId`. Extending THAT grant —
     * exactly what oidc-provider's own interaction submit handler does — is
     * mandatory for correctness: creating a fresh grant containing only
     * `prompt.details.missingOIDCScope` discards every scope/claim granted in
     * earlier rounds. On a scope upgrade the reduced grant then fails the
     * resumed authorization policy, which re-prompts consent for the scopes
     * it no longer covers, producing an infinite consent loop whose saved
     * grants alternately contain disjoint scope subsets while each new
     * decision silently drops what a previous round had granted.
     */
    /**
     * Verifies the passkey loginToken POSTed to the OIDC interaction
     * endpoint and resolves the account it was issued for. Returns null
     * after sending a redirect when the token is invalid, expired, or the
     * account no longer exists.
     */
    private async resolvePasskeyInteractionLogin(token: string, uid: string, res: Response): Promise<string | null> {
        const accountId = this.passkeyManager?.verifyLoginToken(token) ?? null;
        if (!accountId) {
            res.redirect(`/interaction/${uid}?error=Passkey+sign-in+expired.+Please+try+again.`);
            return null;
        }
        let user: I_UserEntry | null = null;
        try {
            user = (await this.dataManager.getUserByID(accountId)) ?? null;
        } catch {
            user = null;
        }
        if (!user?._id) {
            res.redirect(`/interaction/${uid}?error=Invalid+passkey+login`);
            return null;
        }
        this.logger.info(`Passkey login accepted for interaction (account: ${accountId})`);
        return accountId;
    }

    /**
     * Completes an OIDC login prompt for the given account — the shared
     * tail of the password and the passkey login branches. #107: only
     * first-party clients get consent granted together with the login; for
     * every other client the login round finishes on its own and the
     * provider issues a consent prompt, which the GET handler renders as an
     * approval screen. #135: starts from the grant the interaction already
     * carries (a remembered grant from a previous authorization) so
     * previously granted scopes are never dropped; addOIDCScope merges, so
     * this also covers the full current request.
     */
    private async finishInteractionLogin(interaction: any, req: Request, res: Response, accountId: string): Promise<void> {
        if (!this.autoConsentClientIds.has(String(interaction.params?.client_id))) {
            await this.oidcProvider.interactionFinished(req, res, {
                login: {accountId}
            }, {mergeWithLastSubmission: true});
            this.logger.debug('Login interaction finished (consent prompt follows)');
            return;
        }
        const grant = await this.resolveConsentGrant(interaction, accountId);
        // Use the full scope from the original authorization request
        const requestedScope = interaction.params?.scope || 'openid profile email offline_access';
        this.logger.debug('Granting scopes: ' + requestedScope);
        grant.addOIDCScope(requestedScope);
        const grantId = await grant.save();
        this.logger.debug('Grant created with ID: ' + grantId);
        await this.oidcProvider.interactionFinished(req, res, {
            login: {accountId},
            consent: {grantId}
        }, {mergeWithLastSubmission: false});
        this.logger.debug('Login and consent interaction finished');
    }

    /** RP ID of the passkey configuration (empty string when disabled). */
    private passkeyRpId(): string {
        return this.passkeyManager ? this.passkeyManager.rpId : '';
    }

    /** Trusted ceremony origins of the passkey configuration. */
    private passkeyExpectedOrigins(): string[] {
        return this.passkeyManager ? this.passkeyManager.expectedOrigins : [];
    }

    private async resolveConsentGrant(interaction: any, accountIdOverride?: string): Promise<any> {
        let grant: any;
        if (interaction.grantId) {
            grant = await this.oidcProvider.Grant.find(interaction.grantId);
        }
        if (!grant) {
            grant = new this.oidcProvider.Grant({
                accountId: accountIdOverride ?? interaction.session?.accountId,
                clientId: interaction.params?.client_id,
            });
        }
        if (interaction.prompt?.details?.missingOIDCScope) {
            grant.addOIDCScope(interaction.prompt.details.missingOIDCScope.join(' '));
        }
        if (interaction.prompt?.details?.missingOIDCClaims) {
            grant.addOIDCClaims(interaction.prompt.details.missingOIDCClaims);
        }
        return grant;
    }

    private initializeExpress(): void {
        const vuePath = path.resolve(process.cwd(), 'dist/srv/vue');
        this.logger.info(`Serving static files from: ${vuePath}`);

        // Validate a post-logout redirect target so we never perform an
        // open redirect to an attacker-controlled URL. Allows relative
        // paths ("/", "/path") and same-host absolute URLs (matching the
        // request Host header, honoring x-forwarded-host for trusted
        // proxies, since expressApp.set('trust proxy', resolveTrustProxy())
        // is set in the constructor).
        // Loopback addresses (localhost, 127.0.0.1, ::1) are treated as
        // equivalent so test clients and RPs using different loopback
        // names for the same port are accepted.
        const normalizeHost = (host: string): string => {
            const parts = host.split(':');
            const hostname = parts[0];
            const port = parts[1] || '';
            const normalized = (hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1') ? 'localhost' : hostname;
            return port ? `${normalized}:${port}` : normalized;
        };
        const safeRedirectTarget = (req: Request, target: string | undefined): string => {
            if (!target || typeof target !== 'string') return '/';
            if (target.startsWith('/')) return target;
            try {
                const parsed = new URL(target);
                const rawHost = req.headers['x-forwarded-host'] || req.headers.host || '';
                const requestHost = Array.isArray(rawHost) ? rawHost[0] : rawHost;
                if (normalizeHost(parsed.host) === normalizeHost(requestHost)) return target;
            } catch {
                // Not a valid absolute URL; fall through to '/'
            }
            return '/';
        };

        this.expressApp.use(cors(this.corsOptions));
        // #119: the CSP middleware is mounted BEFORE the static handlers so
        // the SPA's index.html is served with a Content-Security-Policy too.
        // (It previously ran after express.static, so static/SPA responses
        // shipped without any CSP header.)
        this.expressApp.use(cspMiddleware);

        // The SPA document is served with the per-request CSP nonce embedded
        // as a <meta name="csp-nonce"> tag. The CSP's style-src only allows
        // styles carrying that nonce ('self' 'nonce-…', no 'unsafe-inline'),
        // and Vuetify injects its theme stylesheet at runtime as an inline
        // <style> element — it must stamp the document's nonce onto that tag
        // or the browser refuses to apply it. Without this pass-through every
        // theme colour and most metrics disappear from the UI (regression
        // introduced in 1.27.1 when the CSP started being sent for SPA
        // responses). The frontend reads the meta tag in main.ts and configures
        // Vuetify's cspNonce option with it.
        let vueIndexTemplate: string | null = null;
        const sendVueIndex = (res: Response): void => {
            if (vueIndexTemplate === null) {
                try {
                    vueIndexTemplate = fs.readFileSync(path.join(vuePath, 'index.html'), 'utf8');
                } catch {
                    vueIndexTemplate = null;
                    res.status(503).json({error: 'Frontend build not available'});
                    return;
                }
            }
            const nonce = typeof res.locals.nonce === 'string' ? res.locals.nonce : '';
            // The nonce is base64 from crypto.randomBytes, not user input, but
            // this keeps the injected attribute well-formed regardless.
            const safeNonce = nonce.replace(/[^A-Za-z0-9+/=]/g, '');
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
            res.send(vueIndexTemplate.replace('<head>',
                `<head>\n    <meta name="csp-nonce" content="${safeNonce}">`));
        };
        // Intercept the document routes before express.static so they go
        // through sendVueIndex; the static middleware keeps serving assets.
        this.expressApp.get('/', (req, res) => sendVueIndex(res));
        this.expressApp.get('/index.html', (req, res) => sendVueIndex(res));

        this.expressApp.use(express.static(vuePath, {
            setHeaders: (res, filePath) => {
                if (filePath.endsWith('index.html')) {
                    res.setHeader('Cache-Control', 'no-cache');
                }
            }
        }));
        // Serve OIDC assets (login/logout/consent pages reference
        // /oidc/static/docPouch.png). #119: the mount is restricted to the
        // assets directory — it previously exposed the whole dist/srv
        // directory, including compiled backend code.
        const oidcStaticPath = fs.existsSync(path.resolve(process.cwd(), 'dist/srv/assets'))
            ? path.resolve(process.cwd(), 'dist/srv/assets')
            : path.resolve(process.cwd(), 'src/srv/assets');
        this.expressApp.use('/oidc/static', express.static(oidcStaticPath));
        this.expressApp.disable('etag'); // Disable ETag header to prevent caching of responses

        // OIDC client config endpoint (must be before the OIDC provider mount)
        this.expressApp.get('/api/oidc-client-config', apiRateLimiter, async (req, res) => {
            try {
                if (!process.env.OIDC_ISSUER) {
                    res.json({configured: false});
                    return;
                }
                // #106: the redirect URIs are derived from trusted
                // configuration only (OIDC_ISSUER / OIDC_REDIRECT_URI). The
                // request Host and X-Forwarded-Proto headers are
                // client-controlled and must not influence the URIs
                // registered for the first-party client.
                const origin = issuerOrigin(process.env.OIDC_ISSUER);
                const redirectUri = process.env.OIDC_REDIRECT_URI || `${origin}/`;
                const postLogoutUri = process.env.OIDC_POST_LOGOUT_REDIRECT_URI || process.env.OIDC_REDIRECT_URI || `${origin}/`;
                const logoutRedirectUri = `${origin}/oidc/logout-redirect`;
                const clientId = 'docpouch-admin-ui';
                const clientAdapter = new OidcAdapter('Client');
                const existing = await clientAdapter.find(clientId);

                let registeredClientId: string | null = null;

                // The trusted URI lists replace the stored ones instead of
                // being appended. This keeps the lists bounded and purges
                // any URIs that older versions registered from request
                // headers (#106).
                const desiredUris = [redirectUri];
                const desiredPostLogoutUris = [postLogoutUri, logoutRedirectUri];

                if (existing) {
                    registeredClientId = (existing.client_id || existing._id || clientId) as string;
                    const existingUris = existing.redirect_uris || [];
                    const existingPostLogoutUris = existing.post_logout_redirect_uris || [];
                    const urisChanged = JSON.stringify(existingUris) !== JSON.stringify(desiredUris);
                    const postLogoutChanged = JSON.stringify(existingPostLogoutUris) !== JSON.stringify(desiredPostLogoutUris);
                    if (urisChanged || postLogoutChanged) {
                        await clientAdapter.upsert(registeredClientId, {
                            ...existing,
                            redirect_uris: desiredUris,
                            post_logout_redirect_uris: desiredPostLogoutUris,
                        }, existing.expiresAt);
                        this.logger.info(`Updated OIDC client redirect URIs: ${JSON.stringify(desiredUris)}`);
                        this.logger.info(`Updated OIDC client post-logout redirect URIs: ${JSON.stringify(desiredPostLogoutUris)}`);
                    }
                } else {
                    // Create client with fixed ID (skip dynamic registration for admin UI)
                    try {
                        const client = new this.oidcProvider.Client({
                            client_id: clientId,
                            client_name: 'DocPouch Admin UI',
                            redirect_uris: desiredUris,
                            post_logout_redirect_uris: desiredPostLogoutUris,
                            grant_types: ['authorization_code', 'refresh_token'],
                            response_types: ['code'],
                            token_endpoint_auth_method: 'none',
                            application_type: 'web',
                            default_max_age: 86400,
                            require_auth_time: false,
                        });
                        // Persist the client with allowed scopes
                        const clientMetadata = client.metadata();
                        clientMetadata.allowed_scopes = 'openid profile email offline_access';
                        await clientAdapter.upsert(client.clientId, clientMetadata, client.expiresAt);
                        registeredClientId = client.clientId;
                        this.logger.info(`Admin UI OIDC client created: ${registeredClientId}`);
                    } catch (err: any) {
                        this.logger.error(`Client creation failed: ${err.message}`);
                        res.status(500).json({error: 'Failed to create OIDC client'});
                        return;
                    }
                }

                res.json({
                    configured: true,
                    issuer: process.env.OIDC_ISSUER,
                    clientId: registeredClientId,
                    redirectUri,
                    postLogoutRedirectUri: logoutRedirectUri,
                    scope: 'openid profile email offline_access',
                });
            } catch (err: any) {
                this.logger.error(`OIDC client config error: ${err.message}`);
                res.status(500).json({error: 'Failed to get OIDC configuration'});
            }
        });



        // Logout redirect handler - must be before OIDC provider mount
        // Ensures cookies are cleared after oidc-provider logout
        this.expressApp.get('/oidc/logout-redirect', apiRateLimiter, async (req, res) => {
            // Diagnostic logging: capture what query parameters the RP
            // returned with, what cookies it sent, and what is the
            // post_logout_redirect_uri it wants us to redirect to. This
            // is the post-OIDC-flow URL the user lands on, so any mismatch
            // with what /end_session.confirm decided shows up here.
            this.logger.debug({
                event: 'logoutRedirect.hit',
                method: req.method,
                query: req.query,
                postLogoutRedirectUri: req.query.post_logout_redirect_uri,
                isLogoutCancelled: req.query.logout === 'no',
                headers: {
                    // #119: never write live session cookies to the log.
                    cookie: req.headers.cookie ? '[redacted]' : undefined,
                    'user-agent': req.headers['user-agent'],
                    referer: req.headers.referer
                }
            });
            const postLogoutRedirectUri = typeof req.query.post_logout_redirect_uri === 'string'
                ? req.query.post_logout_redirect_uri
                : '/';
            const isLogoutCancelled = req.query.logout === 'no';

            // If the user cancelled the logout, do not destroy their
            // session. Just redirect back to the app, preserving the
            // ?logout=no query param so the client library's
            // wasJustLoggedOut() helper can distinguish the cancel from
            // a successful logout.
            if (isLogoutCancelled) {
                this.logger.debug('Logout cancelled by client, preserving session cookies');
                const safeTarget = safeRedirectTarget(req, postLogoutRedirectUri);
                const separator = safeTarget.includes('?') ? '&' : '?';
                res.redirect(`${safeTarget}${separator}logout=no`);
                return;
            }

            const cookieOptions = {
                httpOnly: true,
                secure: resolveOidcCookieSecure(),
                sameSite: 'lax' as const,
                path: '/'
            };

            ['_session', '_interaction', '_interaction_resume'].forEach(name => {
                res.clearCookie(name, cookieOptions);
                res.clearCookie(`${name}.legacy`, cookieOptions);
                res.clearCookie(`${name}.sig`, cookieOptions);
            });

            this.logger.debug('Redirecting to:', safeRedirectTarget(req, postLogoutRedirectUri));
            res.redirect(safeRedirectTarget(req, postLogoutRedirectUri));
        });

        // Cancel logout handler - must be before OIDC provider mount
        // The OIDC provider's default /end_session/confirm handler resets
        // the session identifier even when the user cancels logout
        // (logout=no), which effectively logs the user out. To preserve
        // the session on cancel, the logout confirmation page's "No, stay
        // signed in" button uses formaction="/oidc/cancel-logout" so the
        // request bypasses the OIDC provider's confirm handler entirely
        // and we just redirect to the post_logout_redirect_uri.
        //
        // The redirect URL is augmented with ?logout=no so the client
        // library's wasJustLoggedOut() helper can distinguish a cancel
        // from a successful logout. Without this query param the client
        // would assume the logout succeeded and wipe the OIDC session
        // from localStorage, even though the server preserved it.
        //
        // The body parser is applied to this single route only because
        // the global urlencoded parser is mounted after the OIDC
        // provider (so that the OIDC provider can install its own
        // body parser without the body being consumed twice).
        this.expressApp.post('/oidc/cancel-logout', apiRateLimiter, express.urlencoded({extended: true}), (req, res) => {
            this.logger.debug('Logout cancelled, redirecting back to app');
            const safeTarget = safeRedirectTarget(req, typeof req.body?.post_logout_redirect_uri === 'string'
                ? req.body.post_logout_redirect_uri
                : '/');
            const separator = safeTarget.includes('?') ? '&' : '?';
            res.redirect(303, `${safeTarget}${separator}logout=no`);
        });

        // Log all OIDC requests for debugging
        this.expressApp.use("/oidc", (req: Request, res: Response, next: NextFunction) => {
            this.logger.debug('=== OIDC Request ===');
            this.logger.debug(`${req.method} ${req.url}`);
            this.logger.debug('Query: ' + JSON.stringify(req.query));
            const safeHeaders = {...req.headers};
            if (safeHeaders.authorization) safeHeaders.authorization = '[redacted]';
            if (safeHeaders.cookie) safeHeaders.cookie = '[redacted]';
            this.logger.debug('Headers: ' + JSON.stringify(safeHeaders));

            // Log response when it finishes
            res.on('finish', () => {
                this.logger.debug(`Response sent: ${res.statusCode} for ${req.method} ${req.originalUrl}`);
            });

            next();
        });

        // Mount OIDC provider (it has its own body parser)
        this.expressApp.use("/oidc", (req: Request, res: Response, next: NextFunction) => {
            this.oidcProvider.callback()(req, res, (err: any) => {
                if (err) {
                    this.logger.error(`OIDC callback error: ${err.message}`, err);
                    next(err);
                } else {
                    next();
                }
            });
        });

        // Body parser for non-OIDC routes only (must be after OIDC provider)
        this.expressApp.use(express.json());
        this.expressApp.use(express.urlencoded({extended: true}));

        // Passkey (WebAuthn) endpoints: enrollment + sign-in ceremony, plus
        // the browser bundle for the OIDC login page. Registered ahead of
        // the API routes; the challenge-cookie flow needs the JSON body
        // parser above.
        this.passkeyManager?.registerRoutes(this.expressApp, this.authenticate);


        // Configure multer for file uploads
        const upload = multer({
            dest: 'uploads/',
            limits: {fileSize: 100 * 1024 * 1024} // 100MB limit
        });

        const getSafeUploadPath = (filePath: string): string => {
            // Multer with dest:'uploads/' generates paths of the form
            // uploads/<hex-uuid> on all platforms. The user does not
            // control this path component (they control originalname,
            // which we never use for filesystem operations). The regex
            // allowlist below makes the sanitization explicit and
            // recognizable to static analysis (CodeQL recognizes a
            // regex.test() guard followed by a throw as a sanitizer).
            const SAFE_UPLOAD_PATH_RE = /^uploads[/\\][0-9a-fA-F-]+$/;
            if (!SAFE_UPLOAD_PATH_RE.test(filePath)) {
                throw new Error("Invalid file path: not a multer-generated uploads path");
            }
            const normalizedPath = path.resolve(filePath);
            const uploadsDir = path.resolve('uploads');
            if (!normalizedPath.startsWith(uploadsDir + path.sep) && normalizedPath !== uploadsDir) {
                throw new Error("Invalid file path: outside uploads directory");
            }
            return normalizedPath;
        };

        const safeDeleteFile = (filePath: string) => {
            try {
                const safePath = getSafeUploadPath(filePath);
                fs.unlinkSync(safePath);
            } catch {
                // Silently ignore if path is invalid or file doesn't exist
            }
        };



        // Serve OIDC login page
        this.expressApp.get('/interaction/:uid', apiRateLimiter, async (req, res) => {
            try {
                // The uid is interpolated into the rendered HTML, so a
                // non-uid-shaped parameter is rejected up front.
                if (!isValidInteractionUid(req.params.uid)) {
                    res.status(400).send('Invalid interaction');
                    return;
                }
                const interaction = await this.oidcProvider.interactionDetails(req, res);

                if (interaction.prompt?.name === 'consent') {
                    // #107: only first-party clients are auto-accepted. Every
                    // other client must be approved explicitly by the signed-in
                    // user on the consent screen before scopes are granted.
                    if (!this.autoConsentClientIds.has(String(interaction.params?.client_id))) {
                        const client = interaction.params?.client_id
                            ? await this.oidcProvider.Client.find(interaction.params.client_id)
                            : null;
                        const clientName = (client?.clientName || interaction.params?.client_id || 'Unknown client') as string;
                        const missingScopes: string[] = interaction.prompt.details?.missingOIDCScope || [];
                        const scopesHtml = missingScopes
                            .map(scope => `<li>${escapeHtml(OIDC_SCOPE_DESCRIPTIONS[scope] || scope)}</li>`)
                            .join('');
                        let html = this.resolveServerHtml('oidc-consent.html');
                        html = html.replace(/__NONCE__/g, res.locals.nonce);
                        html = html.replace(/__UID__/g, escapeHtml(req.params.uid));
                        html = html.replace(/__CLIENT_NAME__/g, escapeHtml(clientName));
                        html = html.replace(/__SCOPES__/g, scopesHtml);
                        res.type('html').send(html);
                        return;
                    }
                    // Auto-accept consent for the admin UI (user already authenticated)
                    // #135: extend the interaction's existing grant (if any) instead
                    // of creating a fresh one; see resolveConsentGrant.
                    const grant = await this.resolveConsentGrant(interaction);
                    const grantId = await grant.save();
                    await this.oidcProvider.interactionFinished(req, res, {consent: {grantId}}, {mergeWithLastSubmission: true});
                    return;
                }

                // Try dist first (production), fall back to src (development)
                const htmlPath = fs.existsSync(path.resolve(process.cwd(), 'dist/srv/oidc-login.html'))
                    ? path.resolve(process.cwd(), 'dist/srv/oidc-login.html')
                    : path.resolve(process.cwd(), 'src/srv/oidc-login.html');
                let html = fs.readFileSync(htmlPath, 'utf8');
                html = html.replace(/__NONCE__/g, res.locals.nonce);
                html = html.replace(/__UID__/g, escapeHtml(req.params.uid));
                // Passkey support: the page gets its RP configuration from
                // the server (it must never trust its own origin). The
                // enablement flag lets the page hide the passkey button
                // entirely when the feature is disabled or when no RP ID
                // could be derived at startup.
                html = html.replace(/__PASSKEY_ENABLED__/g, () => (this.passkeyManager ? 'true' : 'false'));
                html = html.replace(/__PASSKEY_RP_ID__/g, () => escapeHtml(this.passkeyManager ? this.passkeyManager.rpId : ''));
                html = html.replace(/__PASSKEY_ORIGINS__/g, () => JSON.stringify(this.passkeyManager ? this.passkeyManager.expectedOrigins : []).replace(/</g, '\\u003c'));
                res.type('html').send(html);
            } catch (err) {
                res.status(400).send('Invalid or expired login session. Please try again.');
            }
        });

        // API endpoint to get interaction details (for displaying client info)
        this.expressApp.get('/interaction/:uid/details', apiRateLimiter, async (req, res) => {
            try {
                const interaction = await this.oidcProvider.interactionDetails(req, res);
                const client = interaction.params?.client_id
                    ? await this.oidcProvider.Client.find(interaction.params.client_id)
                    : null;

                res.json({
                    clientName: client?.clientName || client?.client_id || 'Unknown Client',
                    prompt: interaction.prompt?.name || 'login'
                });
            } catch (err) {
                res.status(400).json({error: 'Invalid interaction'});
            }
        });

        // Handle login form submission
        this.expressApp.post('/interaction/:uid', authIpRateLimiter, authRateLimiter, async (req, res) => {
            this.logger.debug('=== Interaction POST Request ===');
            this.logger.debug('URL: ' + req.url);
            this.logger.debug('Method: ' + req.method);
            this.logger.debug('Params: ' + JSON.stringify(req.params));
            
            if (!isValidInteractionUid(req.params.uid)) {
                res.status(400).json({error: 'Invalid interaction'});
                return;
            }

            try {
                const interaction = await this.oidcProvider.interactionDetails(req, res);
                this.logger.debug('Interaction details: ' + JSON.stringify(interaction, null, 2));
                
                const {uid, prompt} = interaction;
                this.logger.debug('Prompt name: ' + prompt?.name);
                this.logger.debug('Prompt details: ' + JSON.stringify(prompt?.details));

                if (prompt?.name === 'login') {
                    // Passkey sign-in: the login page redeemed a WebAuthn
                    // assertion at /auth/passkey/authn/verify and POSTs the
                    // short-lived signed loginToken it received. The token —
                    // not the assertion — is the only accepted proof here,
                    // so this handler never touches WebAuthn details.
                    const passkeyLogin = typeof req.body?.__passkey_login === 'string' && req.body.__passkey_login.length > 0
                        ? req.body.__passkey_login
                        : undefined;
                    let accountId: string | null;
                    if (passkeyLogin !== undefined) {
                        accountId = await this.resolvePasskeyInteractionLogin(passkeyLogin, uid, res);
                        if (accountId === null) {
                            // Response already sent (redirect with error).
                            return;
                        }
                    } else {
                        const {name, password} = req.body;
                        const user = await this.dataManager.validateUser(name, password);
                        if (typeof user === 'number') {
                            res.redirect(`/interaction/${uid}?error=Invalid+username+or+password`);
                            return;
                        }
                        this.logger.debug('Login successful for user: ' + user._id);
                        accountId = user._id;
                    }
                    await this.finishInteractionLogin(interaction, req, res, accountId);
                    return;
                } else if (prompt?.name === 'consent') {
                    // #107: first-party clients keep the silent auto-accept
                    // behavior; every other client goes through the consent
                    // screen (see the GET handler) and only a decision
                    // submitted from that screen grants the scopes.
                    if (!this.autoConsentClientIds.has(String(interaction.params?.client_id))) {
                        if (req.body?.consent === 'no') {
                            await this.oidcProvider.interactionFinished(req, res, {
                                error: 'access_denied',
                                error_description: 'The end-user denied the authorization request.',
                            }, {mergeWithLastSubmission: true});
                            return;
                        }
                        if (req.body?.consent !== 'yes') {
                            res.redirect(`/interaction/${uid}`);
                            return;
                        }
                        // #135: extend the interaction's existing grant (if any)
                        // instead of creating a fresh one; see resolveConsentGrant.
                        const grant = await this.resolveConsentGrant(interaction);
                        const grantId = await grant.save();
                        await this.oidcProvider.interactionFinished(req, res, {consent: {grantId}}, {mergeWithLastSubmission: true});
                        return;
                    }
                    // #135: the auto-consent branch shares the same grant
                    // handling; see resolveConsentGrant.
                    const grant = await this.resolveConsentGrant(interaction);
                    const grantId = await grant.save();
                    await this.oidcProvider.interactionFinished(req, res, {consent: {grantId}}, {mergeWithLastSubmission: true});
                } else if (prompt?.name === 'logout') {
                    this.logger.debug('Handling logout prompt');
                    this.logger.debug('Logout value from form: ' + req.body.logout);

                    if (req.body.logout === 'no') {
                        this.logger.debug('User cancelled logout - redirecting back without logging out');
                        const redirectUri = interaction.params?.post_logout_redirect_uri || '/';
                        res.redirect(redirectUri);
                        return;
                    } else {
                        this.logger.debug('User confirmed logout - proceeding with logout');
                        await this.oidcProvider.interactionFinished(req, res, {logout: {}}, {mergeWithLastSubmission: false});
                        return;
                    }
                }
            } catch (err) {
                // #135: this handler serves the login AND the consent prompt;
                // a login-specific message misleads on consent failures.
                this.logger.error('Interaction handling error: ' + err);
                res.redirect(`/interaction/${req.params.uid}?error=Authorization+request+could+not+be+completed.+Please+try+again.`);
            }
        });
        // Proxy well-known OIDC discovery to the OIDC provider (mounted at /oidc)
        this.expressApp.get('/.well-known/openid-configuration', apiRateLimiter, (req, res) => {
            const options = {
                hostname: 'localhost',
                port: this.port,
                path: '/oidc/.well-known/openid-configuration',
                method: 'GET',
                headers: req.headers
            };
            const proxyReq = http.request(options, (proxyRes) => {
                res.status(proxyRes.statusCode || 500);
                ['content-type', 'content-length', 'cache-control'].forEach(header => {
                    if (proxyRes.headers[header]) {
                        res.setHeader(header, proxyRes.headers[header] as string);
                    }
                });
                proxyRes.pipe(res);
            });
            proxyReq.on('error', () => {
                res.status(500).json({error: 'Failed to fetch OIDC configuration'});
            });
            proxyReq.end();
        });

        this.expressApp.get('/users/list', this.authenticate, apiRateLimiter, (req, res) => {
            this.dataManager.getUsers(req.userid)
                .then((users: I_UserEntry[]) => {
                    res.status(200).json(users);
                }).catch((error) => {
                this.logger.error(`Error listing users: ${error}`);
                res.status(500).json({error: 'Internal server error'});
            });
        });

        this.expressApp.post("/users/create", this.authenticate, writeRateLimiter, async (req, res) => {
            let validatedObject = this.validator.getValidatedObject("userCreation", req.body);
            if (validatedObject !== false) {
                this.dataManager.isAdmin(req.userid).then((isAdmin) => {
                    if (isAdmin) {
                        const autoGenerated = !(validatedObject as any).password;
                        // #114: an auto-generated password must be delivered
                        // out of band. Without SMTP (or an email address) and
                        // without the explicit PASSWORD_IN_RESPONSE opt-in,
                        // creation fails BEFORE the account is written.
                        if (autoGenerated && !passwordInResponseAllowed()) {
                            const deliverable = Boolean((validatedObject as any).email) && this.emailService.isConfigured();
                            if (!deliverable) {
                                res.status(503).json({error: "Password delivery is unavailable: SMTP is not configured or the user has no email address. Configure SMTP, provide an email address, or set PASSWORD_IN_RESPONSE=true to allow returning the password in the response."});
                                return;
                            }
                        }
                        if (autoGenerated) {
                            (validatedObject as any).password = generatePassword();
                        }
                        const plainPassword = (validatedObject as any).password;

                        this.dataManager.createUser(validatedObject as I_UserCreation)
                            .then(async (newUser) => {
                                // #112: never broadcast the password hash to
                                // connected admin clients.
                                this.socketServer.sendEventToAdmins(req.socketID, "newUser", {newUser: stripUserPassword(newUser as any)});
                                const {password: _, ...safeNewUser} = newUser as any;
                                this.logger.info(`New user created: ${JSON.stringify(safeNewUser)}`);

                                const userEmail = (newUser as any).email;
                                const responseObj: any = {...newUser};
                                delete responseObj.password;

                                if (userEmail) {
                                    const emailResult = await this.emailService.sendWelcomeEmail(userEmail, (newUser as any).name, plainPassword);
                                    if (emailResult.sent) {
                                        responseObj.message = `Password sent to ${userEmail}`;
                                    } else if (!autoGenerated) {
                                        // The requesting admin chose the password
                                        // themselves, so delivery is not required.
                                        responseObj.message = "Email delivery failed; the password was not emailed to the user.";
                                    } else if (passwordInResponseAllowed()) {
                                        responseObj.password = plainPassword;
                                        responseObj.message = "Email delivery failed; password shown as fallback";
                                    } else {
                                        // Auto-generated password could not be
                                        // delivered: roll the account back.
                                        await this.dataManager.removeUser(newUser._id).catch(() => undefined);
                                        this.logger.error(`Rolled back creation of user ${newUser._id}: password email could not be delivered.`);
                                        res.status(503).json({error: "Email delivery failed, so the account was not created. Fix the SMTP configuration or set PASSWORD_IN_RESPONSE=true to allow the response fallback."});
                                        return;
                                    }
                                } else if (autoGenerated) {
                                    // Only reachable with the explicit opt-in
                                    // (see the pre-check above).
                                    responseObj.password = plainPassword;
                                    responseObj.message = "No email address provided; password shown as fallback";
                                }

                                res.status(200).json(responseObj);
                            })
                            .catch((error) => {
                                // #117/#111: map the data layer's known
                                // validation errors to client-facing
                                // statuses; never echo raw error details.
                                if (error instanceof Error && error.message.includes("already exists")) {
                                    res.status(409).json({error: "User name already exists"});
                                } else if (error instanceof Error && error.message.includes("at least 8 characters")) {
                                    res.status(400).json({error: "Password must be at least 8 characters long"});
                                } else {
                                    res.status(500).json({error: 'Internal server error'});
                                }
                            });
                    } else
                        res.status(403).json({error: "Not authorized to create users"});
                })
            } else
                res.status(400).json({error: "Invalid user data"});
        })

        this.expressApp.get("/users/login", apiRateLimiter, (req: Request, res: Response) => {
            res.status(405).json({error: "Method Not Allowed. Use POST for login."});
        })

        this.expressApp.post("/users/login", authIpRateLimiter, authRateLimiter, async (req: Request, res: Response) => {
            this.logger.info("Login request received");

            // Passkey branch: redeem the short-lived loginToken issued by
            // /auth/passkey/authn/verify for a regular JWT session. The
            // response shape is identical to the password login, so clients
            // cannot tell how the session was created. Runs before the
            // userLogin schema validation because the passkey body carries
            // no name/password pair.
            if (req.body && typeof req.body.passkeyLoginToken === 'string' && req.body.passkeyLoginToken.length > 0) {
                const accountId = this.passkeyManager?.verifyLoginToken(req.body.passkeyLoginToken) ?? null;
                if (!accountId) {
                    res.status(401).json({error: "Invalid or expired passkey login token"});
                    return;
                }
                try {
                    const user = await this.dataManager.getUserByID(accountId);
                    if (!user?._id) {
                        res.status(401).json({error: "Invalid or expired passkey login token"});
                        return;
                    }
                    this.logger.info(`Passkey login for JWT session (account: ${user._id})`);
                    const token = jwt.sign({id: user._id}, JWTOptions.secret, JWTOptions.settings as jwt.SignOptions);
                    res.json({
                        token: token,
                        isAdmin: user.isAdmin || false,
                        userName: user.name,
                        _id: user._id
                    });
                } catch (error) {
                    this.logger.error("Passkey login failed:", error);
                    res.status(500).json({error: "Internal server error"});
                }
                return;
            }

            try {
                const validatedObject = this.validator.getValidatedObject("userLogin", req.body);
                this.logger.debug(`Validation result: ${validatedObject ? 'valid' : 'invalid'}`);

                if (validatedObject) {
                    this.logger.debug("Validation passed, calling validateUser");
                    this.dataManager.validateUser(req.body.name, req.body.password)
                        .then((user: I_UserEntry | number) => {
                            if (typeof user === "number") {
                                res.status(user).json({error: "Invalid user or password"});
                            } else {
                                user = user as I_UserEntry;
                                this.logger.debug("User validation result:", user ? "User found" : "User not found");
                                if (user) {
                                    this.logger.info("Creating JWT token");
                                    let token = jwt.sign({id: user._id}, JWTOptions.secret, JWTOptions.settings as jwt.SignOptions);
                                    this.logger.debug("Sending successful response");
                                    res.json({
                                        token: token,
                                        isAdmin: user.isAdmin || false,
                                        userName: user.name,
                                        _id: user._id
                                    });
                                } else {
                                    res.status(401).json({error: "Invalid user or password"});
                                }
                            }
                        })
                } else {
                    this.logger.error("Validation failed - Invalid user data");
                    res.status(401).json({error: "Invalid user data"});
                }
            } catch (error) {
                this.logger.error("Unexpected error in login route:", error);
                res.status(500).json({error: "Internal server error"});
            }
        })

        this.expressApp.get("/users/whoami", this.authenticate, apiRateLimiter, async (req, res) => {
            try {
                const user = await this.dataManager.getUserByID(req.userid);
                if (user) {
                    // Passkey enrollment count is additive metadata: clients
                    // that do not know the field are unaffected.
                    let passkeyCount: number | undefined;
                    try {
                        passkeyCount = await this.dataManager.countPasskeysForUser(user._id);
                    } catch {
                        passkeyCount = undefined;
                    }
                    res.json({
                        _id: user._id,
                        name: user.name,
                        isAdmin: user.isAdmin || false,
                        role: effectiveRole(user),
                        email: user.email,
                        // RP-facing group memberships (the OIDC `groups`
                        // scope). Read-only here; admins manage them via
                        // create/update. Kept deliberately separate from the
                        // document-sharing `group`/`department` fields, which
                        // are never exposed.
                        oidcGroups: Array.isArray((user as any).oidcGroups) ? (user as any).oidcGroups : [],
                        // #140: credential metadata (type, and for OIDC access
                        // tokens the issuing client_id + scopes) so resource
                        // servers can reject tokens issued to another client.
                        // Additive field; existing consumers are unaffected.
                        auth: req.authMeta,
                        passkeyCount,
                    });
                } else {
                    res.status(404).json({error: 'User not found'});
                }
            } catch (err) {
                res.status(500).json({error: 'Error fetching user info'});
            }
        });

        this.expressApp.patch("/users/update/:userID", this.authenticate, writeRateLimiter, async (req: Request, res: Response) => {
            const validatedObject = this.validator.getValidatedObject("userUpdate", req.body);

            if (validatedObject !== false && req.params.userID !== undefined) {
                const userID = req.params.userID as string;
                // Changing isAdmin or role always needs a super-admin, also for the own profile
                // (otherwise a user could make themselves admin).
                const changesPrivileges = ("isAdmin" in validatedObject) || ("role" in validatedObject) || ("oidcGroups" in validatedObject);
                const requestedIsAdmin = "isAdmin" in validatedObject ? (validatedObject.isAdmin as boolean | undefined) : undefined;
                const requestedRole = "role" in validatedObject ? (validatedObject.role as I_AssignableRole | undefined) : undefined;
                const checkPermission = async () => {
                    if (req.userid === userID && !changesPrivileges) {
                        return true; // User can update their own profile
                    }
                    return await this.dataManager.isAdmin(req.userid);
                };
                checkPermission().then(async (isAuthorized: boolean) => {
                    if (!isAuthorized) {
                        if (changesPrivileges) {
                            this.logger.warn(`Denied privilege change attempt: actor=${req.userid} target=${userID} requested=${JSON.stringify({isAdmin: requestedIsAdmin, role: requestedRole})}`);
                        }
                        return res.status(403).json({error: "Not authorized to update this user"});
                    }

                    const updateData: I_UserUpdate = {};
                    updateData._id = userID;
                    if (req.body.name) updateData.name = req.body.name;
                    if (req.body.email) updateData.email = req.body.email;
                    if (req.body.department) updateData.department = req.body.department;
                    if (req.body.group) updateData.group = req.body.group;
                    if (req.body.isAdmin !== undefined) updateData.isAdmin = req.body.isAdmin;
                    if (isAssignableRole(requestedRole))
                        updateData.role = requestedRole;
                    // RP-facing group memberships: admins only (enforced above
                    // via changesPrivileges), replace whole list. An empty
                    // array explicitly clears all memberships, so presence is
                    // checked on the array itself, not on truthiness.
                    if (Array.isArray(req.body.oidcGroups)) {
                        updateData.oidcGroups = normalizeOidcGroups(req.body.oidcGroups) ?? [];
                    }

                    const priorUser = await this.dataManager.getUserByID(userID).catch(() => null);
                    this.dataManager.updateUser(userID, updateData)
                        .then(async (numUpdated: number) => {
                            if (numUpdated < 1) {
                                res.status(404).json({error: "User not found"});
                            } else if (numUpdated > 1)
                                res.status(500).json({error: "Multiple users with the same ID found"});
                            else {
                                if (changesPrivileges) {
                                    const oldIsAdmin = priorUser?.isAdmin ?? false;
                                    const oldRole: string = priorUser?.role ?? "member";
                                    const oldOidcGroups: string[] = Array.isArray((priorUser as any)?.oidcGroups) ? (priorUser as any).oidcGroups : [];
                                    const diffs: string[] = [];
                                    if (updateData.isAdmin !== undefined && oldIsAdmin !== updateData.isAdmin) {
                                        diffs.push(`isAdmin ${oldIsAdmin} -> ${updateData.isAdmin}`);
                                    }
                                    if (updateData.role !== undefined && oldRole !== updateData.role) {
                                        diffs.push(`role ${oldRole} -> ${updateData.role}`);
                                    }
                                    // Membership changes are audited like
                                    // privilege changes: they become external
                                    // facts once a relying party receives them.
                                    if (updateData.oidcGroups !== undefined
                                        && JSON.stringify(oldOidcGroups) !== JSON.stringify(updateData.oidcGroups)) {
                                        diffs.push(`oidcGroups ${JSON.stringify(oldOidcGroups)} -> ${JSON.stringify(updateData.oidcGroups)}`);
                                    }
                                    if (diffs.length > 0) {
                                        this.logger.info(`Privilege change for user ${userID} (${priorUser?.name ?? "unknown"}): ${diffs.join(", ")} by ${req.userid}`);
                                    }
                                }
                                this.socketServer.sendEventToAdmins(req.socketID, "changedUser", {changedUser: updateData})
                                res.status(200).json({message: "User has been successfully updated"});
                            }
                        })
                        .catch((error) => {
                            if (error.message.includes("not found")) {
                                res.status(404).json({error: "User not found"});
                            } else if (error.message.includes("already exists")) {
                                // #111: a duplicate username is a client
                                // conflict, not a server error — and unlike
                                // before, the update is no longer applied.
                                res.status(409).json({error: error.message});
                            } else {
                                res.status(500).json({error: "Failed to update user"});
                            }
                        })
                })

            } else
                res.status(503).json({error: "Invalid user data"});
        });


        this.expressApp.delete("/users/remove/:userID", this.authenticate, writeRateLimiter, (req, res) => {
            this.dataManager.isAdmin(req.userid).then((isAdmin: boolean) => {
                if (!isAdmin)
                    return res.status(403).json({error: "Not authorized to remove this user"});
                else if (req.params.userID !== undefined) {
                    this.dataManager.removeUser(req.params.userID as string).then(() => {
                        this.socketServer.sendEventToAdmins(req.socketID, "removedUser", {removedID: req.params.userID as string})
                        res.status(200).json({message: "User has been successfully removed"});
                    }).catch((error) => {
                        res.status(404).json({error: "User not found"});
                    });
                }
            })
        })


        this.expressApp.post("/users/admin-reset-password/:userID", this.authenticate, writeRateLimiter, async (req: Request, res: Response) => {
            const userID = req.params.userID as string;
            if (!userID) {
                return res.status(400).json({error: "User ID is required"});
            }

            const isAdmin = await this.dataManager.isAdmin(req.userid);
            if (!isAdmin) {
                return res.status(403).json({error: "Only administrators can reset passwords"});
            }

            try {
                const user = await this.dataManager.getUserByID(userID);
                const userEmail = (user as any).email;

                // #114: without a way to deliver the new password, refuse
                // BEFORE touching anything — unless the operator explicitly
                // opted in to the response fallback.
                if (!passwordInResponseAllowed() && (!userEmail || !this.emailService.isConfigured())) {
                    return res.status(503).json({error: "Password delivery is unavailable: SMTP is not configured or the user has no email address. Configure SMTP, set an email address on the account, or set PASSWORD_IN_RESPONSE=true to allow returning the password in the response."});
                }

                const oldHash = (user as any).password;
                const newPassword = generatePassword();
                await this.dataManager.updateUser(userID, {password: newPassword});

                const responseObj: any = {message: "Password has been reset"};

                if (userEmail) {
                    const emailResult = await this.emailService.sendPasswordResetEmail(userEmail, (user as any).name, newPassword);
                    if (emailResult.sent) {
                        responseObj.message = `New password sent to ${userEmail}`;
                    } else if (passwordInResponseAllowed()) {
                        responseObj.password = newPassword;
                        responseObj.message = "Email delivery failed; password shown as fallback";
                    } else {
                        // Delivery failed and the fallback is not allowed:
                        // restore the previous password and report.
                        await this.dataManager.users.update(userID, {password: oldHash}).catch(() => undefined);
                        this.logger.error(`Rolled back password reset for ${userID}: password email could not be delivered.`);
                        return res.status(503).json({error: "Email delivery failed; the password was NOT changed. Fix the SMTP configuration or set PASSWORD_IN_RESPONSE=true to allow the response fallback."});
                    }
                } else {
                    // Only reachable with the explicit opt-in (see the
                    // pre-check above).
                    responseObj.password = newPassword;
                    responseObj.message = "No email address on file; password shown as fallback";
                }

                res.status(200).json(responseObj);
            } catch (error: any) {
                if (error.message === "User not found") {
                    return res.status(404).json({error: "User not found"});
                }
                this.logger.error(`Error resetting password: ${error.message}`);
                res.status(500).json({error: "Failed to reset password"});
            }
        });

        this.expressApp.post("/users/forgot-password", forgotPasswordRateLimiter, async (req, res) => {
            const validatedObject = this.validator.getValidatedObject("forgotPassword", req.body);
            if (validatedObject === false) {
                return res.status(400).json({error: "Invalid email address"});
            }

            const email = (validatedObject as any).email;

            try {
                const user = await this.dataManager.getUserByEmail(email);
                if (user) {
                    const token = await this.dataManager.createPasswordResetToken(user._id);
                    // #110: only the raw token is passed; EmailService builds
                    // the link from its trusted, configured base URL. The
                    // previous code passed a full URL that EmailService
                    // prefixed again (producing unusable links) and derived
                    // the host from the client-controlled Host header.
                    await this.emailService.sendForgotPasswordEmail(email, (user as any).name, token);
                }
            } catch (error: any) {
                this.logger.error(`Error processing forgot-password request: ${error.message}`);
            }

            res.status(200).json({message: "If an account with that email exists, a reset link has been sent."});
        });

        this.expressApp.post("/users/reset-password", resetPasswordRateLimiter, async (req, res) => {
            const validatedObject = this.validator.getValidatedObject("resetPassword", req.body);
            if (validatedObject === false) {
                return res.status(400).json({error: "Invalid reset data. Password must be at least 8 characters."});
            }

            const {token, password} = validatedObject as any;

            try {
                const userId = await this.dataManager.consumePasswordResetToken(token);
                if (!userId) {
                    return res.status(400).json({error: "Invalid or expired reset token"});
                }

                await this.dataManager.updateUser(userId, {password});
                res.status(200).json({message: "Password reset successful"});
            } catch (error: any) {
                this.logger.error(`Error resetting password: ${error.message}`);
                res.status(500).json({error: "Failed to reset password"});
            }
        });

        // API Key management endpoints
        this.expressApp.post("/api-keys/create", this.authenticate, writeRateLimiter, async (req, res) => {
            try {
                const {name, expiresInDays} = req.body;
                if (!name || typeof name !== "string" || name.trim().length === 0) {
                    res.status(400).json({error: "Invalid key name"});
                    return;
                }
                const result = await this.dataManager.apiKeys.createApiKey(req.userid, name.trim(), expiresInDays);
                res.status(200).json(result);
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        this.expressApp.get("/api-keys/list", this.authenticate, apiRateLimiter, async (req, res) => {
            try {
                const keys = await this.dataManager.apiKeys.listApiKeys(req.userid);
                res.status(200).json(keys);
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        this.expressApp.delete("/api-keys/:keyId", this.authenticate, writeRateLimiter, async (req, res) => {
            try {
                const deleted = await this.dataManager.apiKeys.deleteApiKey(req.params.keyId, req.userid);
                if (deleted) {
                    res.status(200).json({message: "API key deleted"});
                } else {
                    res.status(404).json({error: "API key not found"});
                }
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        // Admin: list all API keys (for any user)
        this.expressApp.get("/api-keys/admin/list", this.authenticate, apiRateLimiter, async (req, res) => {
            try {
                const isAdmin = await this.dataManager.isAdmin(req.userid);
                if (!isAdmin) {
                    res.status(403).json({error: "Not authorized"});
                    return;
                }
                const userId = req.query.userId as string | undefined;
                if (userId) {
                    const keys = await this.dataManager.apiKeys.listApiKeys(userId);
                    res.status(200).json(keys);
                } else {
                    const allUsers = await this.dataManager.getUsers(req.userid);
                    const allKeys: any[] = [];
                    for (const user of allUsers) {
                        const userKeys = await this.dataManager.apiKeys.listApiKeys(user._id);
                        for (const k of userKeys) {
                            allKeys.push({...k, userId: user._id, userName: user.name});
                        }
                    }
                    res.status(200).json(allKeys);
                }
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        // Admin: revoke any user's API key
        this.expressApp.delete("/api-keys/admin/:keyId", this.authenticate, writeRateLimiter, async (req, res) => {
            try {
                const isAdmin = await this.dataManager.isAdmin(req.userid);
                if (!isAdmin) {
                    res.status(403).json({error: "Not authorized"});
                    return;
                }
                const key = await this.dataManager.apiKeys.getApiKey(req.params.keyId);
                if (!key) {
                    res.status(404).json({error: "API key not found"});
                    return;
                }
                await this.dataManager.apiKeys.deleteApiKey(req.params.keyId, key.userId);
                res.status(200).json({message: "API key revoked"});
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        // ------------------------------------------------------------------
        // Admin: OIDC application (client) management.
        //
        // Every route below is authenticated (JWT / OIDC / API key) and
        // restricted to administrators, following the /api-keys/admin
        // pattern. These endpoints complement RFC 7591 dynamic registration:
        // admins can pre-register clients so application developers never
        // need the shared registration token, review everything that self
        // registered, and revoke clients without touching the OIDC store
        // files by hand.
        //
        // The rate limiters are constructed here with a direct
        // express-rate-limit call (imported by name: CodeQL's
        // js/missing-rate-limiting model recognizes the named `rateLimit`
        // export; a default import is not traced). The limiter comes
        // *before* `this.authenticate` — CodeQL flags any route whose
        // authentication middleware is not preceded by a limiter (the
        // authenticate middleware matches its "authorization" heuristic;
        // alerts #128-135) and throttling before authentication is also
        // the best-practice order (DoS protection for the auth path).
        // The budget is unchanged: 100 read / 30 write requests per 15
        // minutes and IP, RATE_LIMIT_MAX / RATE_LIMIT_WINDOW overrides
        // apply.
        // ------------------------------------------------------------------

        // Admin: list all registered OIDC clients
        this.expressApp.get("/api/oidc-clients", rateLimit(baseRateLimitOptions(100, 'Too many requests from this IP, please try again later.')), this.authenticate, async (req, res) => {
            try {
                const isAdmin = await this.dataManager.isAdmin(req.userid);
                if (!isAdmin) {
                    res.status(403).json({error: "Not authorized"});
                    return;
                }
                const records = await new OidcAdapter('Client').listAll();
                res.status(200).json(records.map(summarizeOidcClient));
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        // Admin: manually register an OIDC client. Public clients (PKCE,
        // token_endpoint_auth_method: 'none') are the default and the same
        // profile every dynamically registered client gets; confidential
        // clients (client_secret_basic / client_secret_post) are opt-in for
        // server-side relying parties that require a shared secret. The
        // secret is generated server-side and returned exactly once, like
        // minted registration tokens and API keys — it is never again
        // readable through the API (only rotatable).
        this.expressApp.post("/api/oidc-clients", rateLimit(baseRateLimitOptions(30, 'Too many write requests, please try again later.')), this.authenticate, async (req, res) => {
            try {
                const isAdmin = await this.dataManager.isAdmin(req.userid);
                if (!isAdmin) {
                    res.status(403).json({error: "Not authorized"});
                    return;
                }
                const input = this.validator.getValidatedObject("oidcClientCreation", req.body ?? {});
                if (input === false) {
                    res.status(400).json({error: "Invalid OIDC client payload"});
                    return;
                }

                const redirectUris: string[] = (input as any).redirectUris;
                const uriError = validateOidcUriList(redirectUris);
                if (uriError) {
                    res.status(400).json({error: uriError});
                    return;
                }
                const postLogoutRedirectUris: string[] | undefined = (input as any).postLogoutRedirectUris;
                if (postLogoutRedirectUris?.length) {
                    const postLogoutError = validateOidcUriList(postLogoutRedirectUris);
                    if (postLogoutError) {
                        res.status(400).json({error: postLogoutError});
                        return;
                    }
                }

                const tokenEndpointAuthMethod: string = (input as any).tokenEndpointAuthMethod ?? 'none';
                const needsSecret = OIDC_SECRET_AUTH_METHODS.has(tokenEndpointAuthMethod);
                const clientSecret = needsSecret ? generateClientSecret() : undefined;

                const clientAdapter = new OidcAdapter('Client');
                // A custom client_id is a convenience for deployments where
                // the client id must be predictable (e.g. infrastructure as
                // code). It is sanitized by the schema; uniqueness and the
                // reserved built-in id are enforced here.
                const requestedClientId: string | undefined = (input as any).clientId;
                if (requestedClientId) {
                    if (requestedClientId === 'docpouch-admin-ui') {
                        res.status(409).json({error: "The built-in admin UI client id is reserved"});
                        return;
                    }
                    if (await clientAdapter.find(requestedClientId)) {
                        res.status(409).json({error: "An OIDC client with this client id already exists"});
                        return;
                    }
                }

                const clientName: string | undefined = (input as any).clientName;
                const allowOfflineAccess: boolean | undefined = (input as any).allowOfflineAccess;
                // The provider's Client model requires a client_id at
                // construction; one is generated up-front when the admin did
                // not request a specific value (RFC 7591 style: the AS picks
                // the identifier).
                const effectiveClientId: string = requestedClientId ?? crypto.randomBytes(16).toString('base64url');

                let client: any;
                try {
                    client = new this.oidcProvider.Client({
                        client_id: effectiveClientId,
                        ...(clientName ? {client_name: clientName} : {}),
                        redirect_uris: redirectUris,
                        ...(postLogoutRedirectUris?.length ? {post_logout_redirect_uris: postLogoutRedirectUris} : {}),
                        grant_types: ['authorization_code', 'refresh_token'],
                        response_types: ['code'],
                        token_endpoint_auth_method: tokenEndpointAuthMethod,
                        ...(clientSecret ? {client_secret: clientSecret, client_secret_expires_at: 0} : {}),
                        application_type: 'web',
                        require_auth_time: false,
                    });
                } catch (clientError: any) {
                    res.status(400).json({error: `Invalid client metadata: ${clientError.message}`});
                    return;
                }

                const metadata = client.metadata();
                metadata.client_id_issued_at = Math.floor(Date.now() / 1000);
                // Mirrors the first-party client: oidc-provider requires the
                // scopes to be declared on the record for them to be
                // presented consistently across the codebase. `groups` is
                // requestable by default: user consent is the gate, and
                // admins can still withdraw it per client. The first-party
                // admin UI client does not get it auto-granted.
                metadata.allowed_scopes = allowOfflineAccess
                    ? 'openid profile email offline_access groups'
                    : 'openid profile email groups';
                await clientAdapter.upsert(client.clientId, metadata, client.expiresAt);

                this.logger.info(`Admin OIDC client created: ${client.clientId} (auth method: ${tokenEndpointAuthMethod})`);
                const record = await clientAdapter.find(client.clientId);
                res.status(201).json({
                    ...summarizeOidcClient(record),
                    // Shown exactly once; rotatable but never readable again.
                    ...(clientSecret ? {clientSecret} : {}),
                });
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        // Admin: inspect a single OIDC client
        this.expressApp.get("/api/oidc-clients/:clientId", rateLimit(baseRateLimitOptions(100, 'Too many requests from this IP, please try again later.')), this.authenticate, async (req, res) => {
            try {
                const isAdmin = await this.dataManager.isAdmin(req.userid);
                if (!isAdmin) {
                    res.status(403).json({error: "Not authorized"});
                    return;
                }
                const record = await new OidcAdapter('Client').find(req.params.clientId as string);
                if (!record) {
                    res.status(404).json({error: "OIDC client not found"});
                    return;
                }
                res.status(200).json(summarizeOidcClient(record));
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        // Admin: update an OIDC client (name, redirect URI lists, and the
        // token endpoint auth method). URIs replace the stored lists
        // entirely — consistent with how the first-party client URIs are
        // normalized in /api/oidc-client-config. Switching a client to a
        // confidential auth method generates a fresh client secret (returned
        // exactly once); switching back to 'none' clears the secret. Secret
        // rotation without changing the method happens through
        // POST /api/oidc-clients/:clientId/rotate-secret.
        this.expressApp.patch("/api/oidc-clients/:clientId", rateLimit(baseRateLimitOptions(30, 'Too many write requests, please try again later.')), this.authenticate, async (req, res) => {
            try {
                const isAdmin = await this.dataManager.isAdmin(req.userid);
                if (!isAdmin) {
                    res.status(403).json({error: "Not authorized"});
                    return;
                }
                const input = this.validator.getValidatedObject("oidcClientUpdate", req.body ?? {});
                if (input === false) {
                    res.status(400).json({error: "Invalid OIDC client payload"});
                    return;
                }

                const clientAdapter = new OidcAdapter('Client');
                const existing = await clientAdapter.find(req.params.clientId as string);
                if (!existing) {
                    res.status(404).json({error: "OIDC client not found"});
                    return;
                }
                if (existing.client_id === 'docpouch-admin-ui') {
                    res.status(400).json({error: "The built-in admin UI client is managed through environment configuration and cannot be modified here"});
                    return;
                }

                const clientName: string | undefined = (input as any).clientName;
                const redirectUris: string[] | undefined = (input as any).redirectUris;
                const postLogoutRedirectUris: string[] | undefined = (input as any).postLogoutRedirectUris;
                const tokenEndpointAuthMethod: string | undefined = (input as any).tokenEndpointAuthMethod;
                if (redirectUris) {
                    const uriError = validateOidcUriList(redirectUris);
                    if (uriError) {
                        res.status(400).json({error: uriError});
                        return;
                    }
                }
                if (postLogoutRedirectUris?.length) {
                    const postLogoutError = validateOidcUriList(postLogoutRedirectUris);
                    if (postLogoutError) {
                        res.status(400).json({error: postLogoutError});
                        return;
                    }
                }

                const updated: Record<string, unknown> = {...existing};
                if (clientName !== undefined) {
                    updated.client_name = clientName;
                }
                if (redirectUris !== undefined) {
                    updated.redirect_uris = redirectUris;
                }
                if (postLogoutRedirectUris !== undefined) {
                    updated.post_logout_redirect_uris = postLogoutRedirectUris;
                }

                // Auth-method switch: same value is a no-op (rotation has its
                // own endpoint); a new confidential method mints a fresh
                // secret, 'none' clears any stored secret.
                let rotatedSecret: string | undefined;
                if (tokenEndpointAuthMethod !== undefined && tokenEndpointAuthMethod !== existing.token_endpoint_auth_method) {
                    if (OIDC_SECRET_AUTH_METHODS.has(tokenEndpointAuthMethod)) {
                        rotatedSecret = generateClientSecret();
                        updated.token_endpoint_auth_method = tokenEndpointAuthMethod;
                        updated.client_secret = rotatedSecret;
                        updated.client_secret_expires_at = 0;
                    } else {
                        updated.token_endpoint_auth_method = 'none';
                        delete updated.client_secret;
                        delete updated.client_secret_expires_at;
                    }
                }

                await clientAdapter.upsert(existing.client_id, updated, existing.expiresAt);

                if (rotatedSecret) {
                    this.logger.info(`Admin OIDC client auth method changed to ${tokenEndpointAuthMethod}: ${existing.client_id} (new client secret issued)`);
                }
                res.status(200).json({
                    ...summarizeOidcClient(await clientAdapter.find(existing.client_id)),
                    ...(rotatedSecret ? {clientSecret: rotatedSecret} : {}),
                });
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        // Admin: rotate the client secret of a confidential client. The new
        // secret is returned exactly once; the previous secret stops working
        // immediately. Public clients (token_endpoint_auth_method: 'none')
        // have no secret to rotate.
        this.expressApp.post("/api/oidc-clients/:clientId/rotate-secret", rateLimit(baseRateLimitOptions(30, 'Too many write requests, please try again later.')), this.authenticate, async (req, res) => {
            try {
                const isAdmin = await this.dataManager.isAdmin(req.userid);
                if (!isAdmin) {
                    res.status(403).json({error: "Not authorized"});
                    return;
                }
                const clientAdapter = new OidcAdapter('Client');
                const existing = await clientAdapter.find(req.params.clientId as string);
                if (!existing) {
                    res.status(404).json({error: "OIDC client not found"});
                    return;
                }
                if (existing.client_id === 'docpouch-admin-ui') {
                    res.status(400).json({error: "The built-in admin UI client is managed through environment configuration and cannot be modified here"});
                    return;
                }
                if (!OIDC_SECRET_AUTH_METHODS.has(existing.token_endpoint_auth_method)) {
                    res.status(400).json({error: "This client is public (PKCE) and has no client secret to rotate"});
                    return;
                }

                const rotatedSecret = generateClientSecret();
                const updated: Record<string, unknown> = {...existing};
                updated.client_secret = rotatedSecret;
                updated.client_secret_expires_at = 0;
                await clientAdapter.upsert(existing.client_id, updated, existing.expiresAt);

                this.logger.info(`Admin OIDC client secret rotated: ${existing.client_id}`);
                res.status(200).json({
                    ...summarizeOidcClient(await clientAdapter.find(existing.client_id)),
                    // Shown exactly once; rotatable but never readable again.
                    clientSecret: rotatedSecret,
                });
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        // Admin: revoke (delete) an OIDC client together with its
        // registration access token — mirrors what oidc-provider's RFC 7592
        // client deletion does.
        this.expressApp.delete("/api/oidc-clients/:clientId", rateLimit(baseRateLimitOptions(30, 'Too many write requests, please try again later.')), this.authenticate, async (req, res) => {
            try {
                const isAdmin = await this.dataManager.isAdmin(req.userid);
                if (!isAdmin) {
                    res.status(403).json({error: "Not authorized"});
                    return;
                }
                const clientAdapter = new OidcAdapter('Client');
                const existing = await clientAdapter.find(req.params.clientId as string);
                if (!existing) {
                    res.status(404).json({error: "OIDC client not found"});
                    return;
                }
                if (existing.client_id === 'docpouch-admin-ui') {
                    res.status(400).json({error: "The built-in admin UI client is managed through environment configuration and cannot be deleted here"});
                    return;
                }
                await clientAdapter.destroy(existing.client_id);
                const removedRats = await new OidcAdapter('RegistrationAccessToken').destroyByQuery({clientId: existing.client_id});
                this.logger.info(`Admin OIDC client deleted: ${existing.client_id} (registration access tokens removed: ${removedRats})`);
                res.status(200).json({message: "OIDC client deleted"});
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        // ------------------------------------------------------------------
        // Admin: OIDC dynamic-registration token management (RFC 7591
        // initial access tokens). The legacy bootstrap token seeded from
        // OIDC_REGISTRATION_TOKEN shows up here as well, so that revoking
        // and replacing it is possible without restarting (deleting the
        // bootstrap record only lasts until the next restart while the env
        // var is still set — unset the variable to remove it permanently).
        // ------------------------------------------------------------------

        // Admin: list the stored registration tokens (masked).
        this.expressApp.get("/api/oidc-registration-tokens", rateLimit(baseRateLimitOptions(100, 'Too many requests from this IP, please try again later.')), this.authenticate, async (req, res) => {
            try {
                const isAdmin = await this.dataManager.isAdmin(req.userid);
                if (!isAdmin) {
                    res.status(403).json({error: "Not authorized"});
                    return;
                }
                const records = await new OidcAdapter('InitialAccessToken').listAll();
                res.status(200).json(records.map(summarizeRegistrationToken));
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        // Admin: mint a registration token. The full token value is
        // returned exactly once (like API keys), then only stored —
        // subsequent listings show a masked value only.
        this.expressApp.post("/api/oidc-registration-tokens", rateLimit(baseRateLimitOptions(30, 'Too many write requests, please try again later.')), this.authenticate, async (req, res) => {
            try {
                const isAdmin = await this.dataManager.isAdmin(req.userid);
                if (!isAdmin) {
                    res.status(403).json({error: "Not authorized"});
                    return;
                }
                const input = this.validator.getValidatedObject("oidcRegistrationTokenCreation", req.body ?? {});
                if (input === false) {
                    res.status(400).json({error: "Invalid registration token payload"});
                    return;
                }
                const label: string | undefined = (input as any).label?.trim() || undefined;
                const expiresInDays: number | undefined = (input as any).expiresInDays;

                const initialAccessTokenAdapter = new OidcAdapter('InitialAccessToken');
                const expiresAtSeconds = expiresInDays
                    ? Math.floor(Date.now() / 1000) + expiresInDays * 86400
                    : undefined;
                const token = new this.oidcProvider.InitialAccessToken(
                    expiresAtSeconds ? {exp: expiresAtSeconds} : {},
                );
                const tokenValue = await token.save();
                if (label) {
                    // The label is DocPouch-specific metadata for the admin
                    // listing; provider.InitialAccessToken only round-trips
                    // its own known payload fields, so it is merged into the
                    // raw store record here.
                    await initialAccessTokenAdapter.upsert(token.jti, {label});
                }

                this.logger.info(`Admin OIDC registration token minted: ${maskToken(tokenValue)}`);
                res.status(201).json({
                    token: tokenValue,
                    label,
                    createdAt: (token.iat ?? Math.floor(Date.now() / 1000)) * 1000,
                    expiresAt: expiresAtSeconds ? expiresAtSeconds * 1000 : undefined,
                });
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        // Admin: revoke a registration token by its full value.
        this.expressApp.delete("/api/oidc-registration-tokens/:token", rateLimit(baseRateLimitOptions(30, 'Too many write requests, please try again later.')), this.authenticate, async (req, res) => {
            try {
                const isAdmin = await this.dataManager.isAdmin(req.userid);
                if (!isAdmin) {
                    res.status(403).json({error: "Not authorized"});
                    return;
                }
                const tokenValue = req.params.token as string;
                const initialAccessTokenAdapter = new OidcAdapter('InitialAccessToken');
                const stored = await initialAccessTokenAdapter.find(tokenValue);
                if (!stored) {
                    res.status(404).json({error: "Registration token not found"});
                    return;
                }
                await initialAccessTokenAdapter.destroy(tokenValue);
                this.logger.info(`Admin OIDC registration token revoked: ${maskToken(tokenValue)}`);
                res.status(200).json({message: "Registration token revoked"});
            } catch (error: any) {
                res.status(500).json({error: 'Internal server error'});
            }
        });

        // Document endpoints with access control
        this.expressApp.get("/docs/list", this.authenticate, apiRateLimiter, (req, res) => {
            this.dataManager.getAllDocuments(req.userid)
                .then((documents) => {
                    res.status(200).json(documents);
                })
                .catch((error) => {
                    res.status(500).json({error: 'Internal server error'});
                });
        });

        this.expressApp.post("/docs/fetch", this.authenticate, apiRateLimiter, (req, res) => {
            // #119: the validation result is used instead of being
            // discarded — invalid queries are rejected with 400.
            const validatedQuery = this.validator.getValidatedObject("documentFetch", req.body);
            if (validatedQuery === false) {
                res.status(400).json({error: "Invalid document query"});
                return;
            }

            this.dataManager.fetchDocuments(validatedQuery, req.userid)
                .then((documents) => {
                    res.status(200).json(documents);
                })
                .catch((error) => {
                    if (error instanceof Error && error.message === "Document not found") {
                        res.status(404).json({error: error.message});
                    } else if (error instanceof Error && error.message === "Not authorized to access this document") {
                        res.status(403).json({error: error.message});
                    } else {
                        res.status(500).json({error: 'Internal server error'});
                    }
                });
        });

        this.expressApp.post("/docs/create", this.authenticate, writeRateLimiter, (req, res) => {
            // For privacy, do not log the full body when the request is for an
            // anonymous document. Even the raw body may contain identifying
            // information written by the submitter.
            const isAnonymous = req.body?.anonymous === true;
            if (isAnonymous) {
                this.logger.debug("Anonymous document creation request received");
            } else {
                this.logger.debug(`Document creation request received with body: ${JSON.stringify(req.body)}`);
            }

            if (isAnonymous && !this.anonymousDocumentsEnabled) {
                this.logger.debug("Anonymous document creation rejected: feature disabled");
                res.status(400).json({
                    error: "ANONYMOUS_DOCUMENTS_DISABLED",
                    message: "Anonymous document creation is disabled on this server."
                });
                return;
            }

            if (this.validator.getValidatedObject("documentCreation", req.body)) {
                this.logger.debug("Document creation validation passed");

                this.dataManager.createDocument(req.body, req.userid, isAnonymous)
                    .then((document) => {
                        // For privacy: log a redacted summary (not the full
                        // document body) when the request was anonymous. The
                        // body of an anonymous document may contain
                        // identifying information written by the submitter.
                        if (isAnonymous) {
                            const summary = this.redactDocumentSummary(document);
                            this.logger.debug(`Anonymous document created successfully: ${JSON.stringify(summary)}`);
                        } else {
                            this.logger.debug(`Document created successfully: ${JSON.stringify(document)}`);
                        }
                        // Send to document owner and users with access
                        if (document._id) {
                            this.socketServer.sendEventToDocumentAccessors(req.socketID, document._id, "newDocument", {newDocument: document});
                        } else {
                            this.socketServer.sendEventToUser(req.socketID, req.userid, "newDocument", {newDocument: document});
                            this.socketServer.sendEventToAdmins(req.socketID, "newDocument", {newDocument: document})
                        }
                        if (isAnonymous) {
                            const summary = this.redactDocumentSummary(document);
                            this.logger.debug(`New anonymous document: ${JSON.stringify(summary)}`);
                        } else {
                            this.logger.debug(`New document created: ${JSON.stringify(document)}`);
                        }
                        res.status(200).json(document);
                    })
                    .catch((error) => {
                        const message = error instanceof Error ? error.message : String(error);
                        if (message === "ROLE_REQUIRED_FOR_STRUCTURE") {
                            res.status(403).json({
                                error: "ROLE_REQUIRED_FOR_STRUCTURE",
                                message: "Your role may not create documents of this structure."
                            });
                        } else if (message === "ANONYMOUS_NOT_ALLOWED_FOR_STRUCTURE") {
                            res.status(400).json({
                                error: "ANONYMOUS_NOT_ALLOWED_FOR_STRUCTURE",
                                message: "Anonymous document creation is not allowed for this structure type. The administrator must enable it first."
                            });
                        } else {
                            this.logger.error(`Document creation failed: ${message}`, error);
                            res.status(500).json({error: "Document creation failed"});
                        }
                    });
            } else {
                this.logger.error("Document creation validation failed");
                res.status(400).json({
                    error: "Invalid document data",
                });
            }
        });

        this.expressApp.patch("/docs/update/:documentID", this.authenticate, writeRateLimiter, (req, res) => {
            if (this.validator.getValidatedObject("documentUpdate", req.body) && req.params.documentID !== undefined) {
                this.dataManager.updateDocument(req.params.documentID as string, req.body, req.userid)
                    .then((numUpdated) => {
                        if (numUpdated > 0 && req.params.documentID !== undefined) {
                            const documentID = req.params.documentID as string;
                            // Make sure the broadcast payload includes the
                            // document id so receivers can correlate the
                            // event with their local state.
                            req.body._id = documentID;
                            // When the owner was reassigned, the access set
                            // has changed. Send changedDocument to every
                            // connected client (admins always see it; the
                            // new owner needs to learn about the doc; the
                            // previous owner may need to lose access
                            // depending on share flags).
                            const ownerChanged = typeof req.body.owner === "string" && req.body.owner.length > 0;
                            if (ownerChanged) {
                                this.socketServer.sendEventToAllClients(req.socketID, "changedDocument", {changedDocument: req.body});
                            } else {
                                this.socketServer.sendEventToDocumentAccessors(req.socketID, documentID, "changedDocument", {changedDocument: req.body});
                            }
                            res.status(200).json({message: "Document updated successfully"});
                        } else {
                            res.status(404).json({error: "Document not found"});
                        }
                    })
                    .catch((error) => {
                        // #117: map the data layer's known status rejections
                        // to static messages; never echo raw error details.
                        if (error === 403) {
                            res.status(403).json({error: "Not authorized to update this document"});
                        } else if (error === 404) {
                            res.status(404).json({error: "Document not found"});
                        } else if (error === 400) {
                            res.status(400).json({error: "Invalid document update"});
                        } else {
                            this.logger.error(`Error updating document: ${error}`);
                            res.status(500).json({error: "Failed to update document"});
                        }
                    });
            } else {
                res.status(404).json({error: "Invalid document data"});
            }
        });

        this.expressApp.delete("/docs/remove/:documentID", writeRateLimiter, this.authenticate, async (req, res) => {
            if (req.params.documentID === undefined) {
                return res.status(400).json({error: "Document ID is required"});
            }
            const documentID = req.params.documentID as string;
            try {
                // #119: the removal event previously broadcast BEFORE the
                // permission check, so accessors were notified even when the
                // request later failed with 403/404. The share flags needed
                // to route the event are captured up front, and the event is
                // only sent after the removal succeeded.
                const docResult = await this.dataManager.documents.query({_id: documentID});
                if (docResult.length !== 1) {
                    return res.status(404).json({error: "Document not found"});
                }
                const document = docResult[0] as I_DocumentEntry;

                const numRemoved = await this.dataManager.removeDocument(documentID, req.userid);
                if (numRemoved < 1) {
                    return res.status(404).json({error: "Document not found"});
                }

                this.logger.info(`Document removed: ${documentID}`);
                res.status(200).json({message: "Document removed successfully"});
                this.socketServer.sendEventToDocumentAccessors(req.socketID, documentID, "removedDocument", {removedID: documentID}, document)
                    .catch((error) => this.logger.error(`Error broadcasting removedDocument: ${error}`));
            } catch (error) {
                // #117: map the data layer's known status
                // rejections to static messages.
                if (error === 404) {
                    res.status(404).json({error: "Document not found"});
                } else if (error === 403) {
                    // #186: the data layer rejects non-owner/non-admin
                    // removals with 403 (authorization failure), matching
                    // updateDocument.
                    res.status(403).json({error: "Not authorized to remove this document"});
                } else {
                    this.logger.error(`Error removing document: ${error}`);
                    res.status(500).json({error: "Failed to remove document"});
                }
            }
        });

        // Structure endpoints with access control
        this.expressApp.get("/structures/list", this.authenticate, apiRateLimiter, (req, res) => {
            this.dataManager.getStructures()
                .then((structures) => {
                    res.status(200).json(structures);
                })
                .catch((error) => {
                    res.status(500).json({error: 'Internal server error'});
                });
        });

        this.expressApp.post("/structures/create", this.authenticate, writeRateLimiter, (req, res) => {
            if (this.validator.getValidatedObject("structureCreation", req.body)) {
                this.dataManager.createStructure(req.body, req.userid)
                    .then((structure) => {
                        this.socketServer.sendEventToAllClients(req.socketID, "newStructure", {newStructure: structure});
                        this.logger.info("New structure created:", structure);
                        res.status(200).json(structure);
                    })
                    .catch((error) => {
                        if (error instanceof Error && error.message === "Only admins can create structures") {
                            // #186 follow-up: authorization failure → 403.
                            res.status(403).json({error: error.message});
                        } else if (error instanceof Error && error.message.includes("already exists")) {
                            res.status(409).json({error: error.message});
                        } else {
                            res.status(500).json({error: 'Internal server error'});
                        }
                    });
            } else {
                res.status(400).json({error: "Invalid structure data"});
            }
        });

        this.expressApp.patch("/structures/update/:structureID", this.authenticate, writeRateLimiter, (req, res) => {
            if (this.validator.getValidatedObject("structureUpdate", req.body) && req.params.structureID !== undefined) {
                const structureID = req.params.structureID;
                this.dataManager.updateStructure(structureID as string, req.body, req.userid)
                    .then((numUpdated) => {
                        if (numUpdated > 0) {
                            res.status(200).json({message: "Structure updated successfully"});
                            req.body._id = req.params.structureID;
                            this.socketServer.sendEventToAllClients(req.socketID, "changedStructure", {changedStructure: req.body});
                            this.logger.info("Structure updated:", req.body);
                        } else {
                            res.status(404).json({error: "Structure not found"});
                        }
                    })
                    .catch((error) => {
                        // #117: map known status rejections to static
                        // messages; never echo raw error details.
                        // #186 follow-up: the data layer rejects non-admin
                        // updates with 403 (authorization failure).
                        if (error === 403) {
                            res.status(403).json({error: "Not authorized to update this structure"});
                        } else if (error === 404) {
                            res.status(404).json({error: "Structure not found"});
                        } else if (error === 400) {
                            res.status(400).json({error: "Invalid structure data"});
                        } else if (error instanceof Error && error.message.includes("already exists")) {
                            res.status(409).json({error: error.message});
                        } else {
                            this.logger.error(`Error updating structure: ${error}`);
                            res.status(500).json({error: "Failed to update structure"});
                        }
                    });
            } else {
                res.status(400).json({error: "Invalid structure data"});
            }
        });

        this.expressApp.delete("/structures/remove/:structureID", this.authenticate, writeRateLimiter, (req, res) => {
            const structureID = req.params.structureID;
            if (structureID !== undefined) {
                this.dataManager.removeStructure(structureID as string, req.userid)
                    .then((numRemoved) => {
                        if (numRemoved > 0) {
                            res.status(200).json({message: "Structure removed successfully"});
                            this.socketServer.sendEventToAllClients(req.socketID, "removedStructure", {removedID: structureID as string});
                            this.logger.info("Structure removed:", structureID);
                        } else {
                            res.status(404).json({error: "Structure not found"});
                        }
                    })
                    .catch((error) => {
                        // #117: map known status rejections to static
                        // messages; never echo raw error details.
                        // #186 follow-up: the data layer rejects non-admin
                        // removals with 403 (authorization failure).
                        if (error === 403) {
                            res.status(403).json({error: "Not authorized to remove this structure"});
                        } else if (error === 404) {
                            res.status(404).json({error: "Structure not found"});
                        } else {
                            this.logger.error(`Error removing structure: ${error}`);
                            res.status(500).json({error: "Failed to remove structure"});
                        }
                    });
            }
        });

        // Protected structures: documents of these type/subType pairs need a minimum role
        this.expressApp.get("/structures/protected/list", this.authenticate, apiRateLimiter, (req, res) => {
            this.dataManager.getProtectedStructures().then((entries) => {
                res.status(200).json(entries);
            }).catch((error) => {
                res.status(500).json({error: 'Internal server error'});
            });
        });

        this.expressApp.post("/structures/protected/set", this.authenticate, writeRateLimiter, (req, res) => {
            if (this.validator.getValidatedObject("protectedStructureSet", req.body)) {
                this.dataManager.setProtectedStructure(req.body.type, req.body.subType, req.body.minRole, req.userid).then((entry) => {
                    res.status(200).json(entry);
                }).catch((error) => {
                    if (error instanceof Error && error.message === "Only super-admins can manage protected structures") {
                        // #186 follow-up: authorization failure → 403.
                        res.status(403).json({error: error.message});
                    } else {
                        res.status(500).json({error: 'Internal server error'});
                    }
                });
            } else {
                res.status(400).json({error: "Invalid protected structure data"});
            }
        });

        this.expressApp.delete("/structures/protected/remove", this.authenticate, writeRateLimiter, (req, res) => {
            if (this.validator.getValidatedObject("anonymousStructureRemove", req.body)) {
                this.dataManager.removeProtectedStructure(req.body.type, req.body.subType, req.userid).then((numRemoved) => {
                    res.status(200).json({removed: numRemoved});
                }).catch((error) => {
                    if (error instanceof Error && error.message === "Only super-admins can manage protected structures") {
                        // #186 follow-up: authorization failure → 403.
                        res.status(403).json({error: error.message});
                    } else {
                        res.status(500).json({error: 'Internal server error'});
                    }
                });
            } else {
                res.status(400).json({error: "Invalid protected structure data"});
            }
        });

        // Anonymous structure allowlist endpoints
        this.expressApp.get("/structures/anonymous/list", this.authenticate, apiRateLimiter, (req, res) => {
            this.dataManager.getAnonymousAllowedStructures().then((entries) => {
                res.status(200).json(entries);
            }).catch((error) => {
                res.status(500).json({error: 'Internal server error'});
            });
        });

        this.expressApp.post("/structures/anonymous/set", this.authenticate, writeRateLimiter, (req, res) => {
            if (this.validator.getValidatedObject("anonymousStructureSet", req.body)) {
                this.dataManager.setAnonymousAllowed(req.body.type, req.body.subType, req.userid).then((entry) => {
                    res.status(200).json(entry);
                }).catch((error) => {
                    if (error instanceof Error && error.message === "Only admins can manage anonymous structure allowlist") {
                        // #186 follow-up: authorization failure → 403.
                        res.status(403).json({error: error.message});
                    } else {
                        res.status(500).json({error: 'Internal server error'});
                    }
                });
            } else {
                res.status(400).json({error: "Invalid anonymous structure data"});
            }
        });

        this.expressApp.delete("/structures/anonymous/remove", this.authenticate, writeRateLimiter, (req, res) => {
            if (this.validator.getValidatedObject("anonymousStructureRemove", req.body)) {
                this.dataManager.removeAnonymousAllowed(req.body.type, req.body.subType, req.userid).then((numRemoved) => {
                    res.status(200).json({removed: numRemoved});
                }).catch((error) => {
                    if (error instanceof Error && error.message === "Only admins can manage anonymous structure allowlist") {
                        // #186 follow-up: authorization failure → 403.
                        res.status(403).json({error: error.message});
                    } else {
                        res.status(500).json({error: 'Internal server error'});
                    }
                });
            } else {
                res.status(400).json({error: "Invalid anonymous structure data"});
            }
        });

        this.expressApp.get("/version/check", apiRateLimiter, this.authenticate, (req, res) => {
            const updateResult = getCachedUpdateResult();
            if (updateResult) {
                res.status(200).json(updateResult);
            } else {
                res.status(503).json({error: "Update check not available yet"});
            }
        });

        // Database export endpoint
        this.expressApp.get("/database/export", this.authenticate, apiRateLimiter, (req, res) => {
            this.dataManager.isAdmin(req.userid).then(async (isAdmin) => {
                if (!isAdmin) {
                    return res.status(403).json({error: "Only admins can export the database"});
                }

                let scope: DatabaseScope;
                let format: ExportFormat;

                try {
                    scope = parseDatabaseScope(req.query.scope);
                    format = parseExportFormat(req.query.format);
                } catch (error) {
                    return res.status(400).json({error: (error as Error).message});
                }

                // #112: password hashes are stripped from exports unless the
                // request explicitly opts in (includeHashes=true), e.g. for
                // backups whose restore must preserve credentials.
                const includeHashes = req.query.includeHashes === 'true';

                try {
                    if (format === "json") {
                        if (scope === "all") {
                            const exportData = await this.dataManager.exportAllData();
                            if (!includeHashes) {
                                stripUserPasswordsFromExport(exportData);
                            }
                            res.setHeader("Content-Type", "application/json");
                            res.setHeader("Content-Disposition", 'attachment; filename="docpouch-database.json"');
                            return res.status(200).send(JSON.stringify(exportData, null, 2));
                        }

                        let scopedData = await this.dataManager.exportCollection(scope);
                        if (scope === "users" && !includeHashes) {
                            scopedData = stripUserPasswords(scopedData);
                        }
                        res.setHeader("Content-Type", "application/json");
                        res.setHeader("Content-Disposition", `attachment; filename="docpouch-${scope}.json"`);
                        return res.status(200).send(JSON.stringify(scopedData, null, 2));
                    }

                    if (scope !== "all") {
                        return res.status(400).json({error: "ZIP export supports only scope=all. Use format=json for scoped export."});
                    }

                    // #119: the temporary export is written to the OS temp
                    // directory (not the process CWD, which holds the app's
                    // data) and is cleaned up on every path, including the
                    // archive error path.
                    const zipFilename = path.join(os.tmpdir(), `docpouch-database-${process.pid}-${Date.now()}.zip`);
                    const output = fs.createWriteStream(zipFilename);
                    const archive = new ZipArchive({
                        zlib: {level: 9}
                    });

                    output.on('close', () => {
                        this.logger.info(`Database exported: ${archive.pointer()} total bytes`);
                        res.download(zipFilename, "docpouch-database.zip", (err) => {
                            if (err) {
                                this.logger.error("Error sending zip file:", err);
                            }
                            fs.unlink(zipFilename, (unlinkError) => {
                                if (unlinkError) {
                                    this.logger.error("Error deleting temporary zip file:", unlinkError);
                                }
                            });
                        });
                    });

                    archive.on('error', (err) => {
                        this.logger.error("Error creating zip archive:", err);
                        output.destroy();
                        fs.unlink(zipFilename, () => undefined);
                        if (!res.headersSent) {
                            res.status(500).json({error: "Error creating zip archive"});
                        }
                    });

                    archive.pipe(output);
                    const exportData = await this.dataManager.exportAllData();
                    if (!includeHashes) {
                        stripUserPasswordsFromExport(exportData);
                    }
                    archive.append(JSON.stringify(exportData.users, null, 2), {name: 'docpouch-users.json'});
                    archive.append(JSON.stringify(exportData.documents, null, 2), {name: 'docpouch-documents.json'});
                    archive.append(JSON.stringify(exportData.structures, null, 2), {name: 'docpouch-structures.json'});
                    if (exportData.protectedStructures !== undefined) {
                        archive.append(JSON.stringify(exportData.protectedStructures, null, 2), {name: 'docpouch-protected-structures.json'});
                    }
                    if (exportData.passkeys !== undefined) {
                        archive.append(JSON.stringify(exportData.passkeys, null, 2), {name: 'docpouch-passkeys.json'});
                    }
                    await archive.finalize();
                    return;
                } catch (error) {
                    this.logger.error("Error exporting database:", error);
                    return res.status(500).json({error: "Error exporting database"});
                }
            }).catch((error) => {
                this.logger.error("Error checking admin status:", error);
                res.status(500).json({error: "Error checking admin status"});
            });
        });

        // Database import endpoint
        this.expressApp.post("/database/import", this.authenticate, writeRateLimiter, upload.single('file'), (req, res) => {
            this.dataManager.isAdmin(req.userid).then(async (isAdmin) => {
                if (!isAdmin) {
                    return res.status(403).json({error: "Only admins can import the database"});
                }

                if (!req.file) {
                    return res.status(400).json({error: "No file uploaded"});
                }

                const uploadedFile = req.file;

                try {
                    const scope = parseDatabaseScope(req.body.scope);
                    const mode = parseImportMode(req.body.mode);
                    const originalName = uploadedFile.originalname.toLowerCase();

                    // #119: inline guard in the shape CodeQL recognizes
                    // (regex.test() followed by an early return): multer's
                    // server-generated paths are uploads/<hex-uuid>; the
                    // user-controlled originalname is never used for file
                    // system operations. getSafeUploadPath re-checks this
                    // as defense in depth.
                    if (!/^uploads[/\\][0-9a-fA-F-]+$/.test(uploadedFile.path)) {
                        safeDeleteFile(uploadedFile.path);
                        return res.status(400).json({error: "Invalid upload path"});
                    }

                    if (originalName.endsWith('.json')) {
                        const rawContent = fs.readFileSync(getSafeUploadPath(uploadedFile.path), "utf8");
                        const parsed = JSON.parse(rawContent);

                        if (scope === "all") {
                            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                                safeDeleteFile(uploadedFile.path);
                                return res.status(400).json({error: "Invalid JSON payload. Expected an object with one or more collections."});
                            }

                            const importResult = await this.dataManager.importCollections(parsed as {
                                users?: any[];
                                documents?: any[];
                                structures?: any[];
                                types?: any[];
                            }, mode);
                            this.emitImportChangeEvents(req.socketID, importResult);

                            if (parsed.anonymousStructures && Array.isArray(parsed.anonymousStructures)) {
                                await this.dataManager.importAnonymousStructures(parsed.anonymousStructures, mode);
                            }
                            if (parsed.protectedStructures && Array.isArray(parsed.protectedStructures)) {
                                await this.dataManager.importProtectedStructures(parsed.protectedStructures, mode);
                            }
                            if (parsed.passkeys && Array.isArray(parsed.passkeys)) {
                                await this.dataManager.importPasskeys(parsed.passkeys, mode);
                            }

                            safeDeleteFile(uploadedFile.path);
                            this.logger.info(`Database JSON import successful for scope=all, mode=${mode}`);
                            return res.status(200).json({message: "Database imported successfully"});
                        }

                        const scopedData = Array.isArray(parsed)
                            ? parsed
                            : (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as Record<string, unknown>)[scope])
                                ? (parsed as Record<string, any[]>)[scope]
                                : null);

                        if (!scopedData) {
                            safeDeleteFile(uploadedFile.path);
                            return res.status(400).json({error: `Invalid JSON payload for scope '${scope}'. Expected an array or an object containing '${scope}'.`});
                        }

                        const importResult = await this.dataManager.importCollections({[scope]: scopedData}, mode);
                        this.emitImportChangeEvents(req.socketID, importResult);

                        safeDeleteFile(uploadedFile.path);
                        this.logger.info(`Database JSON import successful for scope=${scope}, mode=${mode}`);
                        return res.status(200).json({message: `${scope} imported successfully`});
                    }

                    if (!originalName.endsWith('.zip')) {
                        safeDeleteFile(uploadedFile.path);
                        return res.status(400).json({error: "Uploaded file must be a JSON or ZIP file"});
                    }

                    if (scope !== "all") {
                        safeDeleteFile(uploadedFile.path);
                        return res.status(400).json({error: "ZIP import supports only scope=all. Use JSON files for scoped import."});
                    }

                    // #119: verify the ZIP magic header (PK) before handing
                    // the bytes to the zip parser — the extension alone is
                    // client-controlled.
                    const zipBytes = fs.readFileSync(getSafeUploadPath(uploadedFile.path));
                    if (zipBytes.length < 4 || zipBytes[0] !== 0x50 || zipBytes[1] !== 0x4b) {
                        safeDeleteFile(uploadedFile.path);
                        return res.status(400).json({error: "Uploaded file is not a valid ZIP archive"});
                    }
                    const zip = new AdmZip(zipBytes);
                    const zipEntries = zip.getEntries();

                    const collectionsData: any = {};
                    const collections: DatabaseCollection[] = ["users", "documents", "structures"];

                    for (const entry of zipEntries) {
                        const entryName = entry.name.toLowerCase();
                        for (const collection of collections) {
                            if (entryName.includes(collection)) {
                                const content = entry.getData().toString('utf8');
                                if (entryName.endsWith('.json')) {
                                    collectionsData[collection] = JSON.parse(content);
                                } else if (entryName.endsWith('.db')) {
                                    collectionsData[collection] = content.split('\n')
                                        .filter(line => line.trim().length > 0)
                                        .map(line => JSON.parse(line));
                                }
                            }
                        }
                        if (entryName.includes('protected-structures') || entryName.includes('protected_structures')) {
                            const content = entry.getData().toString('utf8');
                            if (entryName.endsWith('.json')) {
                                collectionsData.protectedStructures = JSON.parse(content);
                            } else if (entryName.endsWith('.db')) {
                                collectionsData.protectedStructures = content.split('\n')
                                    .filter((line: string) => line.trim().length > 0)
                                    .map((line: string) => JSON.parse(line));
                            }
                        }
                        if (entryName.includes('anonymous-structures') || entryName.includes('anonymous_structures')) {
                            const content = entry.getData().toString('utf8');
                            if (entryName.endsWith('.json')) {
                                collectionsData.anonymousStructures = JSON.parse(content);
                            } else if (entryName.endsWith('.db')) {
                                collectionsData.anonymousStructures = content.split('\n')
                                    .filter((line: string) => line.trim().length > 0)
                                    .map((line: string) => JSON.parse(line));
                            }
                        }
                        if (entryName.includes('passkey')) {
                            const content = entry.getData().toString('utf8');
                            if (entryName.endsWith('.json')) {
                                collectionsData.passkeys = JSON.parse(content);
                            } else if (entryName.endsWith('.db')) {
                                collectionsData.passkeys = content.split('\n')
                                    .filter((line: string) => line.trim().length > 0)
                                    .map((line: string) => JSON.parse(line));
                            }
                        }
                    }

                    if (Object.keys(collectionsData).length === 0) {
                        safeDeleteFile(uploadedFile.path);
                        return res.status(400).json({error: "ZIP file does not contain any valid database files (.json or .db)"});
                    }

                    const importResult = await this.dataManager.importCollections(collectionsData, mode);
                    this.emitImportChangeEvents(req.socketID, importResult);

                    if (collectionsData.anonymousStructures && Array.isArray(collectionsData.anonymousStructures)) {
                        await this.dataManager.importAnonymousStructures(collectionsData.anonymousStructures, mode);
                    }
                    if (collectionsData.protectedStructures && Array.isArray(collectionsData.protectedStructures)) {
                        await this.dataManager.importProtectedStructures(collectionsData.protectedStructures, mode);
                    }
                    if (collectionsData.passkeys && Array.isArray(collectionsData.passkeys)) {
                        await this.dataManager.importPasskeys(collectionsData.passkeys, mode);
                    }

                    safeDeleteFile(uploadedFile.path);

                    this.logger.info(`Database ZIP import successful, mode=${mode}`);
                    return res.status(200).json({message: "Database imported successfully"});
                } catch (error) {
                    if ((error as Error).message?.startsWith("Invalid scope")) {
                        if (fs.existsSync(getSafeUploadPath(uploadedFile.path))) {
                            safeDeleteFile(uploadedFile.path);
                        }
                        return res.status(400).json({error: (error as Error).message});
                    }

                    this.logger.error("Error importing database:", error);

                    // Delete the uploaded file if it exists
                    safeDeleteFile(uploadedFile.path);

                    res.status(500).json({error: "Error importing database"});
                }
            }).catch((error) => {
                this.logger.error("Error checking admin status:", error);

                if (req.file) {
                    safeDeleteFile(req.file.path);
                }

                res.status(500).json({error: "Error checking admin status"});
            });
        });

        this.expressApp.use((req, res, next) => {
            if (req.path.startsWith('/api') ||
                req.path.startsWith('/users') ||
                req.path.startsWith('/docs') ||
                req.path.startsWith('/types') ||
                req.path.startsWith('/structures') ||
                req.path.startsWith('/database') ||
                req.path.startsWith('/.well-known') ||
                req.path.startsWith('/oidc') ||
                req.path.startsWith('/mcp')) {
                return next();
            }

            apiRateLimiter(req, res, next);
        });

        // Mount MCP server before the SPA catch-all so /mcp is handled
        if (process.env.MCP_ENABLED !== 'false') {
            this.mcpManager = new McpManager(
                this.expressApp,
                this.dataManager,
                this.logger,
                this.validator,
                this.oidcProvider,
                this.emailService,
            );
            this.logger.info('MCP server mounted at /mcp');
        } else {
            this.logger.info('MCP server disabled by MCP_ENABLED=false');
        }

        this.expressApp.use((req, res) => {
            // For all other routes (e.g. /reset-password), serve the index.html
            // document with the injected CSP nonce.
            sendVueIndex(res);
        });

        // Error handling middleware for the app (#117). Express error
        // middleware only sees errors from layers registered EARLIER, so
        // this must come after all routes and the SPA catch-all. Two
        // previous copies of this handler were registered before the routes
        // and therefore never fired.
        this.expressApp.use((err: any, req: Request, res: Response, next: NextFunction) => {
            this.logger.error(`Express error: ${err?.message ?? err}`, err);
            if (res.headersSent) {
                return next(err);
            }
            // #117: never echo internal error details to the client; the
            // full error is logged server-side.
            res.status(500).json({error: 'Internal server error'});
        });


    }

    private authenticate = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await authenticateRequest(req, this.dataManager, this.oidcProvider);
            if (!result) {
                const authHeader = req.headers['authorization'];
                if (!authHeader) {
                    res.status(401).json({error: "No authorization header"});
                } else if (!authHeader.toString().split(' ')[1]) {
                    res.status(401).json({error: "No token provided"});
                } else {
                    res.status(401).json({error: "Invalid token"});
                }
                return;
            }
            req.userid = result.userid;
            req.authMeta = result.auth;
            if (result.socketID) {
                // #119: the claimed socket id must belong to the
                // authenticated user, otherwise any client could suppress
                // another client's event delivery by claiming its id.
                if (this.socketServer.ownsSocket(result.socketID, result.userid)) {
                    req.socketID = result.socketID;
                } else {
                    // The user id is deliberately not logged: it can be
                    // derived from API-key verification results.
                    this.logger.warn('Dropping X-Socket-ID header not owned by the authenticated user');
                }
            }
            next();
        } catch (error) {
            res.status(500).json({error: "Authentication error"});
            return;
        }
    };

    /**
     * Emits websocket events for every record that was inserted or updated
     * by `importCollections`, so connected clients refresh their views
     * without requiring a manual reload. The event semantics mirror the
     * regular CRUD endpoints: structures go to all clients, users go to
     * admins, and documents go to their accessors plus admins.
     */
    private emitImportChangeEvents(sourceID: string | undefined, result: IImportResult): void {
        for (const structure of result.structures.created) {
            this.socketServer.sendEventToAllClients(sourceID, "newStructure", {newStructure: structure});
        }
        for (const structure of result.structures.updated) {
            this.socketServer.sendEventToAllClients(sourceID, "changedStructure", {changedStructure: structure});
        }
        for (const user of result.users.created) {
            // #112: never broadcast password hashes to connected admin
            // clients.
            this.socketServer.sendEventToAdmins(sourceID, "newUser", {newUser: stripUserPassword(user)});
        }
        for (const user of result.users.updated) {
            this.socketServer.sendEventToAdmins(sourceID, "changedUser", {changedUser: stripUserPassword(user)});
        }
        for (const document of result.documents.created) {
            this.socketServer.sendEventToDocumentAccessors(sourceID, document._id, "newDocument", {newDocument: document})
                .catch(err => this.logger.error("Error sending import newDocument event:", err));
        }
        for (const document of result.documents.updated) {
            this.socketServer.sendEventToDocumentAccessors(sourceID, document._id, "changedDocument", {changedDocument: document})
                .catch(err => this.logger.error("Error sending import changedDocument event:", err));
        }
    }

}

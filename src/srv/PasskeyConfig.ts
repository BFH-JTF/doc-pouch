import crypto from "crypto";
import {isIP} from "net";

/**
 * Passkey (WebAuthn) configuration, resolved once at startup from the
 * environment (#roadmap_passkeys.md, Phase 0).
 *
 * Passkeys are an alternative sign-in form factor for the SAME account:
 * the password stays a valid first factor and is never removed here.
 * The feature can be switched off entirely with OIDC_PASSKEY_ENABLED=false,
 * which also serves as the fallback when no valid RP ID can be derived
 * (WebAuthn requires a registrable domain as RP ID — a bare IP address is
 * rejected by browsers).
 */
export interface IPasskeyConfig {
    /** WebAuthn RP ID: the registrable domain credentials are scoped to. */
    rpID: string;
    /** Human-readable RP name shown in the browser's ceremony dialogs. */
    rpName: string;
    /** Origins a ceremony must have occurred on (scheme + host + port). */
    expectedOrigins: string[];
    /** Seconds a challenge stays valid, both for register and authn. */
    challengeTtlSeconds: number;
    /** Seconds the short-lived loginToken (OIDC + JWT hand-off) stays valid. */
    loginTokenTtlSeconds: number;
    /** Whether the authenticator must verify the user (PIN/biometric). */
    userVerification: "required" | "preferred" | "discouraged";
    /** HMAC key for challenge cookies and loginTokens (OIDC cookie key). */
    tokenKey: string;
    /** Secure flag for the challenge cookie (mirrors the OIDC cookies). */
    cookieSecure: boolean;
    /** Master switch: when false every passkey endpoint answers 503. */
    enabled: boolean;
}

type ResolutionResult = {
    config: IPasskeyConfig | null;
    /** Non-fatal startup warnings (already-escaped, single line each). */
    warnings: string[];
};

function parseOptionalInt(value: unknown, fallback: number): number {
    const parsed = parseInt(String(value ?? ""), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseUserVerification(value: unknown): IPasskeyConfig["userVerification"] {
    const normalized = String(value ?? "").trim().toLowerCase();
    if (normalized === "required" || normalized === "discouraged") {
        return normalized;
    }
    return "preferred";
}

/**
 * Browsers reject IP addresses as WebAuthn RP IDs (an RP ID must be a
 * registrable domain), so an IP-shaped rpID cannot work — unless the
 * operator explicitly configured it, which we then honor.
 */
function isIpHostname(hostname: string): boolean {
    const bare = hostname.replace(/^\[|\]$/g, "");
    return isIP(bare) !== 0;
}

/**
 * Mirrors the OIDC Secure-cookie resolution (NetworkManager #139): the
 * challenge cookie must follow the same effective flag, otherwise a
 * production deployment that opted out (`OIDC_COOKIE_SECURE=false` behind a
 * TLS-terminating proxy) would have its OIDC cookies accepted but its
 * passkey challenge cookie dropped by the browser.
 */
function resolvePasskeyCookieSecure(env: NodeJS.ProcessEnv): boolean {
    const configured = env.OIDC_COOKIE_SECURE?.trim().toLowerCase();
    if (configured === "true") return true;
    if (configured === "false") return false;
    return env.NODE_ENV === "production";
}

/**
 * Resolves the passkey configuration. Never throws: when no RP ID can be
 * derived (and none was configured) the feature is disabled with a warning,
 * because WebAuthn ceremonies would fail in the browser anyway.
 */
export function resolvePasskeyConfig(env: NodeJS.ProcessEnv = process.env): ResolutionResult {
    const warnings: string[] = [];

    const enabledFlag = env.OIDC_PASSKEY_ENABLED?.trim().toLowerCase();
    const explicitlyDisabled = enabledFlag === "false";

    const rpIdOverride = env.OIDC_PASSKEY_RP_ID?.trim();
    const issuer = env.OIDC_ISSUER?.trim() || "";

    let rpID = rpIdOverride || "";
    let derivedFromIssuer = false;
    if (!rpID) {
        try {
            rpID = new URL(issuer).hostname;
            derivedFromIssuer = true;
        } catch {
            rpID = "";
        }
    }
    // A derived IP-shaped RP ID cannot work in browsers: disable with a
    // clear warning instead of shipping endpoints that always fail.
    if (rpID && derivedFromIssuer && !rpIdOverride && isIpHostname(rpID)) {
        warnings.push(
            "Passkeys are disabled: the OIDC_ISSUER hostname is an IP address, which browsers reject as a WebAuthn RP ID."
            + " Serve DocPouch under a hostname and set OIDC_ISSUER accordingly, or override OIDC_PASSKEY_RP_ID."
        );
        return {config: null, warnings};
    }

    let expectedOrigins: string[] = [];
    try {
        if (issuer) {
            expectedOrigins = [new URL(issuer).origin];
        }
    } catch {
        expectedOrigins = [];
    }
    // Operators can add extra trusted origins (e.g. the origin users type
    // into their browser differs from OIDC_ISSUER behind a proxy).
    for (const extra of (env.OIDC_PASSKEY_ORIGINS || "").split(",")) {
        const trimmed = extra.trim();
        if (trimmed && !expectedOrigins.includes(trimmed)) {
            expectedOrigins.push(trimmed);
        }
    }

    const config: IPasskeyConfig | null = !explicitlyDisabled && rpID && expectedOrigins.length > 0
        ? {
            rpID,
            rpName: env.OIDC_PASSKEY_RP_NAME?.trim() || "DocPouch",
            expectedOrigins,
            challengeTtlSeconds: parseOptionalInt(env.OIDC_PASSKEY_CHALLENGE_TTL, 120),
            loginTokenTtlSeconds: parseOptionalInt(env.OIDC_PASSKEY_LOGIN_TOKEN_TTL, 120),
            userVerification: parseUserVerification(env.OIDC_PASSKEY_USER_VERIFICATION),
            tokenKey: env.OIDC_COOKIE_KEY?.trim() || crypto.randomBytes(32).toString("base64"),
            cookieSecure: resolvePasskeyCookieSecure(env),
            enabled: true,
        }
        : null;

    if (explicitlyDisabled) {
        warnings.push("Passkeys are disabled (OIDC_PASSKEY_ENABLED=false).");
        return {config, warnings};
    }
    if (!config) {
        warnings.push(
            "Passkeys are disabled: no WebAuthn RP ID could be derived."
            + (rpIdOverride ? "" : " OIDC_ISSUER must be a URL with a hostname (IP addresses are not valid RP IDs).")
            + " Set OIDC_PASSKEY_RP_ID and OIDC_PASSKEY_ORIGINS to enable."
        );
        return {config, warnings};
    }
    if (!rpIdOverride) {
        warnings.push(`Passkey RP ID derived from OIDC_ISSUER hostname: "${rpID}".`);
    }
    if (!env.OIDC_COOKIE_KEY?.trim()) {
        warnings.push("Passkey challenge cookies and login tokens use the per-process OIDC_COOKIE_KEY fallback; they will not survive restarts.");
    }
    return {config, warnings};
}

// ---------------------------------------------------------------------------
// HMAC-signed single-purpose payloads
// ---------------------------------------------------------------------------

/**
 * Produces `<base64url(payload)>.<base64url(hmac)>`. The payload carries its
 * own expiry (`exp` epoch ms), which `verifySignedPayload` enforces.
 */
export function signHmacPayload(key: string, payload: Record<string, unknown>): string {
    const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const mac = crypto.createHmac("sha256", key).update(body).digest("base64url");
    return `${body}.${mac}`;
}

/**
 * Verifies shape, HMAC and expiry of a `signHmacPayload` token. Returns the
 * decoded payload or null (invalid signature, wrong shape, expired).
 */
export function verifyHmacPayload(key: string, token: unknown, now: number = Date.now()): Record<string, unknown> | null {
    if (typeof token !== "string") return null;
    const separator = token.lastIndexOf(".");
    if (separator <= 0 || separator === token.length - 1) return null;
    const body = token.slice(0, separator);
    const mac = token.slice(separator + 1);
    const expected = crypto.createHmac("sha256", key).update(body).digest();
    let provided: Buffer;
    try {
        provided = Buffer.from(mac, "base64url");
    } catch {
        return null;
    }
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
        return null;
    }
    let payload: Record<string, unknown>;
    try {
        const decoded = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
        if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return null;
        payload = decoded as Record<string, unknown>;
    } catch {
        return null;
    }
    const exp = typeof payload.exp === "number" ? payload.exp : Number.NaN;
    if (!Number.isFinite(exp) || exp <= now) {
        return null;
    }
    return payload;
}

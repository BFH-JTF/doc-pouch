import type express from "express";
import type {Request, Response, NextFunction} from "express";
import type winston from "winston";
import type NeDbWrapper from "./NeDbWrapper.js";
import type {I_PasskeyEntry, I_PasskeySummary} from "../types.js";
import {
    generateRegistrationOptions,
    verifyRegistrationResponse,
    generateAuthenticationOptions,
    verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import {signHmacPayload, verifyHmacPayload} from "./PasskeyConfig.js";
import type {IPasskeyConfig} from "./PasskeyConfig.js";
import {baseRateLimitOptions, apiRateLimiter, authIpRateLimiter} from "./rateLimiters.js";
import {rateLimit} from "express-rate-limit";
import path from "path";
import fs from "fs";

const CHALLENGE_COOKIE = "dp_passkey_challenge";

/**
 * Passkey (WebAuthn) endpoints. Passkeys are an additional sign-in form
 * factor for the SAME account: the password remains a valid first factor
 * (docs/roadmap_passkeys.md). Two flows are wired:
 *
 *  - Self-service enrollment + management (authenticated):
 *      POST /auth/passkey/register/options | register/verify
 *      GET  /auth/passkey/list
 *      PATCH/DELETE /auth/passkey/:id
 *  - Sign-in ceremony (unauthenticated):
 *      POST /auth/passkey/authn/options | authn/verify
 *
 * The successful authentication ceremony returns a short-lived signed
 * `loginToken` that the OIDC interaction page (as `__passkey_login`) or the
 * JWT login endpoint (as `passkeyLoginToken`) redeems for a real session —
 * the WebAuthn verification itself never creates a session directly.
 *
 * Challenges are bound to the client with an HMAC-signed HttpOnly cookie
 * keyed with the same secret as the OIDC session cookies, so a challenge can
 * only be redeemed by the browser that received it (within its TTL).
 */
export default class PasskeyManager {
    private readonly logger: winston.Logger;
    private readonly dataManager: NeDbWrapper;
    private readonly config: IPasskeyConfig;
    private clientBundleCache: string | null | undefined;

    constructor(logger: winston.Logger, dataManager: NeDbWrapper, config: IPasskeyConfig) {
        this.logger = logger;
        this.dataManager = dataManager;
        this.config = config;
    }

    /** WebAuthn RP ID (registrable domain credentials are scoped to). */
    get rpId(): string {
        return this.config.rpID;
    }

    /** Trusted ceremony origins (scheme + host + port). */
    get expectedOrigins(): string[] {
        return this.config.expectedOrigins;
    }

    /** Issues the short-lived signed login token for a verified account. */
    issueLoginToken(accountId: string): string {
        return signHmacPayload(this.config.tokenKey, {
            accountId,
            exp: Date.now() + this.config.loginTokenTtlSeconds * 1000,
        });
    }

    /** Verifies a login token; returns the accountId or null. */
    verifyLoginToken(token: unknown): string | null {
        const payload = verifyHmacPayload(this.config.tokenKey, token);
        const accountId = typeof payload?.accountId === "string" ? payload.accountId : null;
        return accountId && accountId.length > 0 ? accountId : null;
    }

    // ------------------------------------------------------------------
    // Challenge cookie
    // ------------------------------------------------------------------

    private readChallengeCookie(req: Request): Record<string, unknown> | null {
        const header = req.headers.cookie;
        if (typeof header !== "string" || header.length === 0) return null;
        for (const part of header.split(";")) {
            const [name, ...rest] = part.trim().split("=");
            if (name !== CHALLENGE_COOKIE || rest.length === 0) continue;
            // The cookie value is signed payload (`body.mac`); restore the
            // '=' characters URL-encoding may have consumed.
            return verifyHmacPayload(this.config.tokenKey, rest.join("="));
        }
        return null;
    }

    private setChallengeCookie(res: Response, payload: Record<string, unknown>): void {
        res.cookie(CHALLENGE_COOKIE, signHmacPayload(this.config.tokenKey, payload), {
            httpOnly: true,
            sameSite: "lax",
            secure: this.config.cookieSecure,
            path: "/",
            maxAge: this.config.challengeTtlSeconds * 1000,
        });
    }

    private clearChallengeCookie(res: Response): void {
        res.clearCookie(CHALLENGE_COOKIE, {path: "/"});
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    private toSummary(entry: I_PasskeyEntry): I_PasskeySummary {
        return {
            _id: entry._id,
            name: entry.name,
            createdAt: entry.createdAt,
            lastUsedAt: entry.lastUsedAt,
            transports: entry.transports,
            deviceType: entry.deviceType,
            backedUp: entry.backedUp,
            aaguid: entry.aaguid,
        };
    }

    private disabled(res: Response): void {
        res.status(503).json({error: "Passkey support is disabled on this server."});
    }

    /**
     * The WebAuthn browser helper for the OIDC login page, served same-origin
     * so the strict CSP (`script-src 'self'`) can load it. Resolved from the
     * production copy step (dist/srv/passkey-client.js) or straight from
     * node_modules in development.
     */
    private resolveClientBundle(): string | null {
        if (this.clientBundleCache !== undefined) return this.clientBundleCache;
        const candidates = [
            path.resolve(process.cwd(), "dist/srv/passkey-client.js"),
            path.resolve(process.cwd(), "node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js"),
        ];
        for (const candidate of candidates) {
            try {
                this.clientBundleCache = fs.readFileSync(candidate, "utf8");
                return this.clientBundleCache;
            } catch {
                // try next candidate
            }
        }
        this.clientBundleCache = null;
        return null;
    }

    // ------------------------------------------------------------------
    // Routes
    // ------------------------------------------------------------------

    public registerRoutes(expressApp: express.Application, authenticate: (req: Request, res: Response, next: NextFunction) => void): void {
        // Dedicated budgets for the unauthenticated ceremony endpoints.
        // They deliberately do NOT draw from the authRateLimiter (5/15m)
        // that guards /users/login: the options endpoint is challenge
        // preparation (no credential check) and a verify attempt is
        // cryptographically infeasible to brute-force (256-bit credential
        // IDs, single-use challenges, per-request signatures), so a
        // legitimate user or tester must not lock passkey sign-in out for
        // the whole IP after a handful of ceremonies (found in production
        // testing: the shared budget 429'd the options call and masked the
        // real failure). The limiters are constructed here at the route
        // registration site so static analysis can trace them (see
        // rateLimiters.baseRateLimitOptions).
        const passkeyOptionsRateLimiter = rateLimit(baseRateLimitOptions(20, 'Too many passkey sign-in preparations, please try again later.'));
        const passkeyVerifyRateLimiter = rateLimit(baseRateLimitOptions(15, 'Too many passkey sign-in attempts, please try again later.'));

        // Browser bundle for the OIDC login page. Cache aggressively: the
        // content is versioned with the server build.
        expressApp.get("/auth/passkey/client.js", apiRateLimiter, (_req: Request, res: Response) => {
            const bundle = this.resolveClientBundle();
            if (bundle === null) {
                res.status(404).type("text/plain").send("passkey client bundle not available");
                return;
            }
            res.setHeader("Content-Type", "application/javascript; charset=utf-8");
            res.setHeader("Cache-Control", "public, max-age=3600");
            res.send(bundle);
        });

        // ---------------- enrollment (authenticated) ----------------

        expressApp.post("/auth/passkey/register/options", authenticate, apiRateLimiter, async (req: Request, res: Response) => {
            if (!this.config.enabled) return this.disabled(res);
            try {
                const user = await this.dataManager.getUserByID(req.userid);
                if (!user?._id) {
                    res.status(404).json({error: "User not found"});
                    return;
                }
                const existing = await this.dataManager.listPasskeysForUser(user._id);
                const options = await generateRegistrationOptions({
                    rpName: this.config.rpName,
                    rpID: this.config.rpID,
                    userName: user.name,
                    userDisplayName: user.name,
                    userID: new Uint8Array(Buffer.from(user._id, "utf8")),
                    attestationType: "none",
                    authenticatorSelection: {
                        residentKey: "preferred",
                        userVerification: this.config.userVerification,
                    },
                    excludeCredentials: existing.map(passkey => ({
                        id: passkey.credentialID,
                        transports: passkey.transports,
                    })),
                });
                this.setChallengeCookie(res, {
                    challenge: options.challenge,
                    type: "register",
                    userId: user._id,
                    exp: Date.now() + this.config.challengeTtlSeconds * 1000,
                });
                res.json(options);
            } catch (error) {
                this.logger.error("Passkey registration options failed:", error);
                res.status(500).json({error: "Failed to generate passkey registration options"});
            }
        });

        expressApp.post("/auth/passkey/register/verify", authenticate, apiRateLimiter, async (req: Request, res: Response) => {
            if (!this.config.enabled) return this.disabled(res);
            const attestation = req.body?.attResp;
            if (!attestation || typeof attestation !== "object"
                || typeof attestation.id !== "string"
                || !attestation.response?.clientDataJSON
                || !attestation.response?.attestationObject) {
                res.status(400).json({error: "Invalid registration response"});
                return;
            }
            const challenge = this.readChallengeCookie(req);
            if (!challenge || challenge.type !== "register" || typeof challenge.challenge !== "string") {
                res.status(400).json({error: "No active passkey registration. Start again."});
                return;
            }
            if (challenge.userId !== req.userid) {
                // The challenge was issued to a different session.
                this.clearChallengeCookie(res);
                res.status(403).json({error: "Registration challenge belongs to another session"});
                return;
            }
            try {
                const user = await this.dataManager.getUserByID(req.userid);
                if (!user?._id) {
                    res.status(404).json({error: "User not found"});
                    return;
                }
                if (await this.dataManager.getPasskeyByCredentialId(String(attestation.id))) {
                    res.status(409).json({error: "This passkey is already registered"});
                    return;
                }
                const verification = await verifyRegistrationResponse({
                    response: attestation,
                    expectedChallenge: challenge.challenge,
                    expectedOrigin: this.config.expectedOrigins,
                    expectedRPID: this.config.rpID,
                    requireUserVerification: this.config.userVerification === "required",
                });
                if (!verification.verified || !verification.registrationInfo) {
                    res.status(400).json({error: "Passkey registration could not be verified"});
                    return;
                }
                const info = verification.registrationInfo;
                const created = await this.dataManager.createPasskey({
                    userId: user._id,
                    name: typeof req.body?.name === "string" && req.body.name.trim()
                        ? req.body.name.trim().slice(0, 100)
                        : "Passkey",
                    credentialID: info.credential.id,
                    publicKey: Buffer.from(info.credential.publicKey).toString("base64url"),
                    counter: info.credential.counter ?? 0,
                    transports: info.credential.transports,
                    deviceType: info.credentialDeviceType,
                    backedUp: info.credentialBackedUp,
                    aaguid: info.aaguid,
                    createdAt: Date.now(),
                });
                this.clearChallengeCookie(res);
                this.logger.info(`Registered passkey for user ${user._id}`);
                res.json({ok: true, passkey: this.toSummary(created)});
            } catch (error: any) {
                if (error?.message === "DUPLICATE_CREDENTIAL") {
                    res.status(409).json({error: "This passkey is already registered"});
                    return;
                }
                this.logger.error("Passkey registration verification failed:", error);
                res.status(400).json({error: "Passkey registration could not be verified"});
            }
        });

        expressApp.get("/auth/passkey/list", authenticate, apiRateLimiter, async (req: Request, res: Response) => {
            if (!this.config.enabled) return this.disabled(res);
            try {
                const passkeys = await this.dataManager.listPasskeysForUser(req.userid);
                res.json(passkeys.map(entry => this.toSummary(entry)));
            } catch (error) {
                this.logger.error("Passkey list failed:", error);
                res.status(500).json({error: "Failed to list passkeys"});
            }
        });

        expressApp.patch("/auth/passkey/:id", authenticate, apiRateLimiter, async (req: Request, res: Response) => {
            if (!this.config.enabled) return this.disabled(res);
            const name = req.body?.name;
            if (typeof name !== "string" || !name.trim()) {
                res.status(400).json({error: "A passkey name is required"});
                return;
            }
            try {
                const updated = await this.dataManager.renamePasskey(String(req.params.id), req.userid, name.trim().slice(0, 100));
                if (!updated) {
                    res.status(404).json({error: "Passkey not found"});
                    return;
                }
                res.json({ok: true, passkey: this.toSummary(updated)});
            } catch (error) {
                this.logger.error("Passkey rename failed:", error);
                res.status(500).json({error: "Failed to rename passkey"});
            }
        });

        expressApp.delete("/auth/passkey/:id", authenticate, apiRateLimiter, async (req: Request, res: Response) => {
            if (!this.config.enabled) return this.disabled(res);
            try {
                const removed = await this.dataManager.deletePasskey(String(req.params.id), req.userid);
                if (!removed) {
                    res.status(404).json({error: "Passkey not found"});
                    return;
                }
                res.json({ok: true});
            } catch (error) {
                this.logger.error("Passkey delete failed:", error);
                res.status(500).json({error: "Failed to delete passkey"});
            }
        });

        // ---------------- sign-in ceremony (unauthenticated) ----------------

        expressApp.post("/auth/passkey/authn/options", passkeyOptionsRateLimiter, async (req: Request, res: Response) => {
            if (!this.config.enabled) return this.disabled(res);
            try {
                const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
                let allowCredentials: { id: string; transports?: string[] }[] | undefined;
                if (username) {
                    // Non-discoverable path: bind the ceremony to the named
                    // account's credentials. A missing enrollment answers 404
                    // so the login page can fall back to the password form.
                    const user = await this.dataManager.getUserByName(username);
                    if (!user?._id) {
                        res.status(404).json({error: "NO_PASSKEYS"});
                        return;
                    }
                    const passkeys = await this.dataManager.listPasskeysForUser(user._id);
                    if (passkeys.length === 0) {
                        res.status(404).json({error: "NO_PASSKEYS"});
                        return;
                    }
                    allowCredentials = passkeys.map(passkey => ({
                        id: passkey.credentialID,
                        transports: passkey.transports,
                    }));
                }
                const options = await generateAuthenticationOptions({
                    rpID: this.config.rpID,
                    userVerification: this.config.userVerification,
                    ...(allowCredentials ? {allowCredentials} : {}),
                });
                this.setChallengeCookie(res, {
                    challenge: options.challenge,
                    type: "authn",
                    exp: Date.now() + this.config.challengeTtlSeconds * 1000,
                });
                res.json(options);
            } catch (error) {
                this.logger.error("Passkey authentication options failed:", error);
                res.status(500).json({error: "Failed to generate passkey authentication options"});
            }
        });

        expressApp.post("/auth/passkey/authn/verify", authIpRateLimiter, passkeyVerifyRateLimiter, async (req: Request, res: Response) => {
            if (!this.config.enabled) return this.disabled(res);
            const assertion = req.body?.assertion;
            if (!assertion || typeof assertion !== "object"
                || typeof assertion.id !== "string"
                || !assertion.response?.clientDataJSON
                || !assertion.response?.authenticatorData
                || !assertion.response?.signature) {
                res.status(400).json({error: "Invalid authentication response"});
                return;
            }
            const challenge = this.readChallengeCookie(req);
            if (!challenge || challenge.type !== "authn" || typeof challenge.challenge !== "string") {
                res.status(400).json({error: "No active passkey login. Start again."});
                return;
            }
            try {
                const passkey = await this.dataManager.getPasskeyByCredentialId(String(assertion.id));
                // Generic failure for unknown credentials: no detail about
                // which part of the ceremony failed.
                if (!passkey) {
                    res.status(401).json({error: "Passkey sign-in failed"});
                    return;
                }
                const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
                if (username) {
                    // The named account must own the credential: prevents a
                    // user from signing in as somebody else with their own
                    // passkey on the non-discoverable path.
                    const claimed = await this.dataManager.getUserByName(username);
                    if (!claimed?._id || claimed._id !== passkey.userId) {
                        res.status(401).json({error: "Passkey sign-in failed"});
                        return;
                    }
                }
                const owner = await this.dataManager.getUserByID(passkey.userId);
                if (!owner?._id) {
                    // Orphaned credential (user deleted): refuse and offer
                    // cleanup by removing the credential record.
                    await this.dataManager.deletePasskeyById(passkey._id).catch(() => undefined);
                    res.status(401).json({error: "Passkey sign-in failed"});
                    return;
                }
                const verification = await verifyAuthenticationResponse({
                    response: assertion,
                    expectedChallenge: challenge.challenge,
                    expectedOrigin: this.config.expectedOrigins,
                    expectedRPID: this.config.rpID,
                    credential: {
                        id: passkey.credentialID,
                        publicKey: new Uint8Array(Buffer.from(passkey.publicKey, "base64url")),
                        counter: passkey.counter,
                        transports: passkey.transports,
                    },
                    requireUserVerification: this.config.userVerification === "required",
                });
                if (!verification.verified || !verification.authenticationInfo) {
                    res.status(401).json({error: "Passkey sign-in failed"});
                    return;
                }
                // Counter rollback: the authenticator reported a signature
                // counter that did not advance — a strong clone signal.
                // Refuse the sign-in and keep the stored counter untouched.
                const newCounter = verification.authenticationInfo.newCounter;
                if (passkey.counter > 0 && newCounter <= passkey.counter) {
                    this.logger.warn(`Passkey counter rollback detected for credential ${passkey._id}`);
                    res.status(401).json({error: "Passkey sign-in failed"});
                    return;
                }
                await this.dataManager.updatePasskeyCounter(passkey._id, newCounter, Date.now());
                this.clearChallengeCookie(res);
                this.logger.info(`Passkey sign-in succeeded for user ${owner._id}`);
                const accountId = owner._id;
                res.json({
                    ok: true,
                    loginToken: this.issueLoginToken(accountId),
                    accountId,
                    userName: owner.name,
                    isAdmin: owner.isAdmin || false,
                });
            } catch (error) {
                this.logger.error("Passkey authentication verification failed:", error);
                res.status(401).json({error: "Passkey sign-in failed"});
            }
        });
    }
}

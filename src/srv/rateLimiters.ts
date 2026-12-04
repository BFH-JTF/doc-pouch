import {rateLimit, ipKeyGenerator} from 'express-rate-limit';
import type {Request} from 'express';
import {parseDurationToSeconds} from './webTokenStuff.js';

const USERNAME_KEY_MAX_LENGTH = 128;

export function authKeyGenerator(req: Request): string {
    const submittedName: unknown = req.body?.name;
    const clientIp = req.ip ?? 'unknown';
    if (typeof submittedName !== 'string' || submittedName.length === 0) {
        return ipKeyGenerator(clientIp);
    }
    return `${ipKeyGenerator(clientIp)}:${submittedName.slice(0, USERNAME_KEY_MAX_LENGTH)}`;
}

// #119: rate limiting can be disabled explicitly (test environments).
// Production deployments no longer lose throttling silently just because
// NODE_ENV happens to be set to 'test' — that was a misconfiguration
// hazard; the skip now requires the explicit opt-in.
const rateLimitsDisabled = () => process.env.RATE_LIMIT_DISABLED === 'true';

/**
 * Parse a duration string (e.g. "15m", "1h", "30s") into milliseconds.
 * Falls back to the provided default (in ms) for unrecognized formats.
 * Valid values the parser understands (e.g. "1d") are honored even when
 * they numerically equal the fallback (#119: previously "1d" was
 * indistinguishable from an invalid string and silently became the
 * per-limiter default).
 */
function parseDurationToMs(duration: string, fallbackMs: number): number {
    const seconds = parseDurationToSeconds(duration, -1);
    return seconds === -1 ? fallbackMs : seconds * 1000;
}

/**
 * Parse a positive integer from an env var.
 * Falls back to the provided default for missing/invalid values.
 */
function parsePositiveInt(value: string | undefined, fallback: number): number {
    const n = parseInt(value || '', 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

const overrideMax = process.env.RATE_LIMIT_MAX;
const overrideWindow = process.env.RATE_LIMIT_WINDOW;

function resolveMax(defaultMax: number): number {
    return overrideMax ? parsePositiveInt(overrideMax, defaultMax) : defaultMax;
}

function resolveWindowMs(defaultDuration: string, defaultMs: number): number {
    const duration = overrideWindow ?? defaultDuration;
    const fallback = overrideWindow ? defaultMs : defaultMs;
    return parseDurationToMs(duration, fallback);
}

/**
 * Base option values shared by all limiter instances (with the global
 * RATE_LIMIT_MAX / RATE_LIMIT_WINDOW overrides applied). Exported so that
 * route registration sites can construct dedicated limiter instances of
 * their own with the repository-wide policy. Callers must call
 * rateLimit(...) themselves at the route registration — CodeQL's
 * js/missing-rate-limiting check only recognizes limiters it can trace to
 * a direct express-rate-limit call guarding the route; instances exported
 * from this module and imported elsewhere are reported as "not
 * rate-limited" (false positive; see alert #128 on PR #163).
 */
export function baseRateLimitOptions(max: number, message: string | object) {
    return {
        windowMs: resolveWindowMs('15m', 15 * 60 * 1000),
        max: resolveMax(max),
        standardHeaders: true,
        legacyHeaders: false,
        message,
        skip: rateLimitsDisabled,
    };
}

export const apiRateLimiter = rateLimit(baseRateLimitOptions(100, 'Too many requests from this IP, please try again later.'));

export const writeRateLimiter = rateLimit(baseRateLimitOptions(30, 'Too many write requests, please try again later.'));

export const authRateLimiter = rateLimit({
    ...baseRateLimitOptions(5, 'Too many authentication attempts, please try again later.'),
    keyGenerator: authKeyGenerator,
});

export const authIpRateLimiter = rateLimit(baseRateLimitOptions(30, 'Too many authentication attempts, please try again later.'));

export const forgotPasswordRateLimiter = rateLimit(baseRateLimitOptions(5, {error: "Too many password reset requests. Please try again later."}));

export const resetPasswordRateLimiter = rateLimit(baseRateLimitOptions(10, {error: "Too many password reset attempts. Please try again later."}));
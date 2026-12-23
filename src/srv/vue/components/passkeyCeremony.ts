/**
 * Shared WebAuthn ceremony plumbing for the passkey dialogs.
 *
 * Real-world authenticator bridges (KeePassXC-Browser, some platform
 * implementations) can silently stall a `navigator.credentials` request:
 * the promise then never settles and the invoking button spins forever
 * (found in production testing). `withCeremonyTimeout` bounds every
 * ceremony: it wires an `AbortSignal` into the browser request — so the
 * prompt is cancelled properly where the browser honors the signal — and
 * additionally races a hard timeout so the UI recovers even when the
 * signal is ignored.
 */

/** Security-key prompts can legitimately take a while; 2 minutes is the ceiling. */
export const PASSKEY_CEREMONY_TIMEOUT_MS = 120_000;

/**
 * Runs a ceremony with an abort signal and a hard timeout. `start` receives
 * the signal and MUST forward it to the underlying browser request
 * (simplewebauthn's `overrideGetOptions` / `overrideCreateOptions` hooks).
 */
export function withCeremonyTimeout<T>(start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new DOMException('The passkey prompt timed out.', 'TimeoutError'));
        }, PASSKEY_CEREMONY_TIMEOUT_MS);
    });
    return Promise.race([
        start(controller.signal),
        timeout,
    ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
    });
}

/**
 * Maps ceremony/API failures to user-presentable messages. The
 * docpouch-client (>= 1.5.0) attaches the numeric HTTP status to thrown
 * errors; simplewebauthn rejects with DOMExceptions named
 * NotAllowedError (dismissed prompt), AbortError or InvalidStateError.
 */
export function describePasskeyError(error: unknown, fallback: string): string {
    const status = (error as { status?: unknown } | null)?.status;
    if (status === 429 || (error instanceof Error && error.message.includes('429'))) {
        return 'Too many attempts — please wait a few minutes before trying again.';
    }
    const name = (error as { name?: unknown } | null)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') {
        return 'The passkey prompt timed out or was dismissed. Please try again.';
    }
    if (name === 'NotAllowedError') {
        return 'The passkey prompt was dismissed. Please try again.';
    }
    return fallback;
}

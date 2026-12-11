/**
 * Shared helpers for stripping password hashes from user records before
 * they cross a trust boundary (REST responses, WebSocket events, MCP tool
 * results). Mirrors the stripping the MCP tools already perform, so REST
 * and MCP expose the same shape (#112).
 */
export function stripUserPassword<T>(user: T): T {
    const {password: _password, ...rest} = user as Record<string, unknown>;
    return rest as T;
}

/**
 * Normalizes an `oidcGroups` membership list: trims entries, drops empty
 * and non-string entries, de-duplicates. Returns undefined when the input
 * is not an array (so "omit" and "replace" stay distinguishable).
 */
export function normalizeOidcGroups(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const seen = new Set<string>();
    const result: string[] = [];
    for (const entry of value) {
        if (typeof entry !== 'string') continue;
        const trimmed = entry.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        result.push(trimmed);
    }
    return result;
}

export function stripUserPasswords<T>(users: T[]): T[] {
    return users.map(user => (user && typeof user === 'object' ? stripUserPassword(user) : user));
}

/**
 * Strips password hashes from the `users` collection of a database export
 * payload, leaving all other collections untouched.
 */
export function stripUserPasswordsFromExport<T extends {users?: unknown[]}>(data: T): T {
    if (data.users) {
        data.users = stripUserPasswords(data.users);
    }
    return data;
}
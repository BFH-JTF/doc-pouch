/**
 * Canonical text for the bare numeric status codes the data layer rejects
 * with. Used by getErrorMessage as a fallback so MCP tools never leak an
 * opaque "Error code: N" string.
 */
const STATUS_TEXT: Record<number, string> = {
    400: 'Bad request',
    401: 'Unauthorized',
    403: 'Forbidden',
    404: 'Not found',
};

export function getErrorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    if (typeof error === 'number') {
        return STATUS_TEXT[error] ?? `Error code: ${error}`;
    }
    return String(error);
}

/**
 * The data layer rejects promises with bare numeric HTTP status codes
 * (e.g. reject(404), reject(403)). Map such a rejection to a tool-specific
 * message; returns null when the rejection is not one of the expected codes
 * so the caller can fall back to getErrorMessage.
 */
export function mapStatusRejection(error: unknown, messages: Record<number, string>): string | null {
    if (typeof error === 'number' && messages[error] !== undefined) {
        return messages[error];
    }
    return null;
}

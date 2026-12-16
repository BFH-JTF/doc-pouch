# Security Policy

## Reporting a Vulnerability

Do **not** open a public GitHub issue for security problems.

Please report vulnerabilities using GitHub's *private vulnerability reporting*
("Report a vulnerability" on this repository). Reports are only visible to the
maintainers until they are published.

When reporting, include:

- the affected version (or commit) you are running,
- your deployment context (exposed to the internet? user count?),
- a description of the issue and, if possible, a proof of concept,
- any measures an administrator can take in the meantime.

Maintainers will acknowledge reports within 7 days, coordinate a fix, and
publish a GitHub Security Advisory (and a CVE where applicable) together with
the patched release. We will credit reporters by name unless they prefer to
remain anonymous.

## Supported Versions

Only the most recent release is supported with security fixes. Users should
always run the latest release; the admin UI's version check (`/version/check`)
indicates when a newer release is available.

## Security-Relevant Notes for Operators

- Authorization is evaluated against the user record in the database on every
  request — neither JWT claims nor OIDC sessions carry privileges directly.
- Sessions are JWT-based and are not individually revocable. Rotating the JWT
  secret (environment configuration) immediately invalidates all issued
  tokens; force password resets after suspected account compromise.
- When `NODE_ENV=production`, the server refuses to start unless `JWT_SECRET`
  and `OIDC_COOKIE_KEY` are configured. Without them in development, a random
  per-process secret/key is used instead, so issued tokens and OIDC sessions
  do not survive restarts and can never be forged with a public constant.
- The initial `admin` account created on an empty database receives a strong
  random password that is printed once to the console at first startup (or
  the configured `ADMIN_INITIAL_PASSWORD`). It is not written to log files.
  Change it immediately after the first login.
- Users with `isAdmin: true` (super-admins) can export the complete database,
  including the password hashes of all users when the export request explicitly
  passes `includeHashes=true` (the admin UI's backup/export menu does so
  automatically). Hashes are stripped from exports and user listings otherwise.
  Restrict super-admin accounts
  to the minimum necessary, and audit them regularly.
- Every change of a user's `isAdmin`/`role` privilege is written to the server
  log (including denied attempts), so privilege escalation attempts and changes
  are traceable.

### Document Encryption at Rest (`DOCUMENT_ENCRYPTION_ENABLED`)

By default, documents are stored in plaintext on the server's disk; transport
is always protected by TLS in production deployments. When
`DOCUMENT_ENCRYPTION_ENABLED=true`, the sensitive payload fields of every
document (`title`, `description`, `content`) are stored as encrypted
envelopes (AES-256-GCM) in the database files. Existing plaintext documents
are migrated to encrypted envelopes at startup, and the server refuses to
start if stored envelopes cannot be decrypted with the configured key.

**What this protects against, and what it does not:**

- Protected: theft of the database directory alone, and read access by
  anyone who does not control the server (e.g. other users of the
  installation). A stolen `documents.db` file is useless without the key.
- Not protected: the server itself. DocPouch holds the key (or can obtain
  it from the environment) and must decrypt documents to serve them, so a
  compromised server or its administrator can still read documents. This
  is *not* end-to-end encryption. Anyone who can read the server's
  environment (or the key file) can decrypt everything.
- Routing metadata (`owner`, `type`, `subType`, sharing flags, document id)
  intentionally stays plaintext: authorization depends on it.
- Database exports (ZIP/JSON) are generated **in plaintext**, independent
  of this flag — handle export files like plaintext backups.
- Server-side search still works: queries are evaluated on decrypted data
  in memory, but they require the key, i.e. the same server access this
  feature cannot protect against.

**Key management:**

- Provide a 32-byte key via `DOCUMENT_ENCRYPTION_KEY` (base64/base64url,
  e.g. `openssl rand -base64 32`). This is the recommended option: the key
  never touches disk and stays out of database backups.
- If the variable is unset, the server generates a key on first start and
  stores it in `db/.encryption-key` (permissions 0600). This makes the
  feature work out of the box, but the key sits next to the database, so
  it only protects against theft of the database files *without* the key
  file. Back the key file up separately and never include it in database
  backups.
- Losing the key makes all encrypted documents permanently unreadable —
  there is no recovery path by design. Keep the key (or the key file) in a
  separate, secure backup.

## Dependency Security Posture

The production dependency tree of the Docker image (`npm ci --omit=dev`) is
kept free of known vulnerabilities; this is verified before every release
(`npm audit --omit=dev`).

Dev-only tooling (jest, semantic-release) carries a small, documented residual:
`semantic-release` embeds the `npm` CLI programmatically (via
`@semantic-release/npm`), and the CLI bundles its own private copies of
`tar`, `minimatch`, `glob` and related packages. Those bundled copies cannot be
patched by npm `overrides`, and no `npm` release with fixed bundled versions
exists yet. None of this code is reachable at runtime from the shipped server
image — it only executes in the CI release job. The residual alerts are
re-evaluated on every dependabot warning and will be cleared by upgrading
`semantic-release`/`npm` once a release bundles the fixed packages.
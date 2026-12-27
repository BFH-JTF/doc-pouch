# DocPouch

DocPouch is a light-weight, document-based database including user management. It provides a simple yet flexible way to
store and manage structured documents.

A client library can be found here: [docpouch-client](https://github.com/BFH-JTF/docpouch-client)

Ask AI about docPouch here: [![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/BFH-JTF/doc-pouch)

## Purpose and Use Cases

DocPouch is primarily intended for:
- **Development environments**: Ideal for prototyping and developing applications that need document storage
- **Testing environments**: Perfect for testing applications without setting up complex database systems
- **Secure internal environments**: Suitable for internal applications where security is not a major concern

> **Note**: DocPouch is not designed for high-performance production environments or applications requiring security
> features. The database is file and text-based, prioritizing simplicity and a small footprint over performance.
> Auth tokens are stored in localStorage for simplicity. This can be abused by Cross-Site Scripting.

DocPouch handles users, documents, and document structures.
### Users
A user entry describes a system user including the name, password, role, and email (if provided)

#### Roles

Every user has one of four roles. A higher role includes all rights of the lower ones:

| Role         | Stored as                             | Rights (in addition to the role below)                                                   |
|--------------|---------------------------------------|------------------------------------------------------------------------------------------|
| `member`     | `role: "member"` (default)            | read and write own documents and documents shared with them                              |
| `manager`    | `role: "manager"`                     | write documents of structures protected with `minRole: "manager"`                        |
| `admin`      | `role: "admin"`                       | create, change and remove structures; documents protected with `minRole: "admin"`        |
| `superadmin` | `isAdmin: true`                       | users and roles, protection rules, database export/import, documents of all users        |

Only super-admins change `isAdmin` or `role` (also on their own account). `GET /users/whoami` returns the effective
role.

#### Protected Structures

A super-admin can require a minimum role for creating, changing and removing the documents of a structure
(`type`/`subType`). The rule applies to owners and to users with shared access alike. Requests without the role
are rejected with HTTP `403` and the error code `ROLE_REQUIRED_FOR_STRUCTURE`.

| Endpoint                       | Method | Auth                   | Description                                                       |
|--------------------------------|--------|------------------------|-------------------------------------------------------------------|
| `/structures/protected/list`   | GET    | Any authenticated user | List all rules (`type`, `subType`, `minRole`)                     |
| `/structures/protected/set`    | POST   | Super-admin            | Body `{ type, subType, minRole }`, `minRole`: manager/admin/superadmin |
| `/structures/protected/remove` | DELETE | Super-admin            | Body `{ type, subType }`                                          |

The rules are part of the JSON database export and import.

### Documents

Documents store the main data. They can be all sort of data objects as long as they can be express in JSON. They can
follow their own structure or follow an existing document structure.

Documents have access control settings:

- **Private**: Only the owner and administrators can access the document.
- **Shared with Group**: All users in the owner's group can read the document.
- **Shared with Department**: All users in the owner's department can read the document.
- **Public**: All authenticated users can read the document.

All of these settings grant read-only access: modifying or deleting a document is restricted to its owner and administrators, regardless of sharing settings.

Owners can change these settings in the document editor.

#### Anonymous Documents

Documents can be created anonymously by setting the `anonymous` flag to `true` during creation. When a document is created
as anonymous:

- The document is owned by the admin user instead of the creating user
- The original creator cannot edit or delete the document after creation
- Only administrators can edit or delete anonymous documents
- The document content can still contain identifying information added by the user

This feature is useful for collecting feedback or other sensitive information where the submitter wants to remain anonymous
while still allowing administrators to manage the content.

##### Enabling Anonymous Documents

Anonymous document creation is **opt-in** and is controlled by the `ANONYMOUS_DOCUMENTS_ENABLED` environment variable.
When the flag is `false` (the default), `POST /docs/create` rejects any request body containing `"anonymous": true` with
HTTP `400` and the error code `ANONYMOUS_DOCUMENTS_DISABLED`.

When the flag is `true`:

- The OIDC session/access-token NeDB files are replaced by an in-memory store, so user login activity is not persisted
  to
  disk and cannot later be correlated with anonymous document creation.
- Document creation log lines are moved from `info` to `debug` and, for anonymous documents, the body of the log entry
  is redacted to a metadata-only summary (id, type, sub-type, sharing flags, owner). The full document content is never
  written to the application log.
- The original creator's user ID, name, email, IP and any other identifying metadata are never written to the
  application
  log in connection with an anonymous creation.

##### Per-Structure Allowlist

Even when `ANONYMOUS_DOCUMENTS_ENABLED=true`, anonymous document creation is only permitted for structures that an
administrator has explicitly flagged. This is managed through the **anonymous-structure allowlist**, a separate
collection that maps `(type, subType)` pairs to their anonymous-allowed status.

| Endpoint                       | Method | Auth                   | Description                                               |
|--------------------------------|--------|------------------------|-----------------------------------------------------------|
| `/structures/anonymous/list`   | GET    | Any authenticated user | List all type/subType pairs that allow anonymous creation |
| `/structures/anonymous/set`    | POST   | Admin only             | Add a type/subType pair to the allowlist                  |
| `/structures/anonymous/remove` | DELETE | Admin only             | Remove a type/subType pair from the allowlist             |

When a user creates an anonymous document (`anonymous: true`) whose `type`/`subType` pair is **not** in the allowlist,
the request is rejected with HTTP `400` and the error code `ANONYMOUS_NOT_ALLOWED_FOR_STRUCTURE`.

This two-level gate ensures that administrators must explicitly opt in **both** globally (`ANONYMOUS_DOCUMENTS_ENABLED`)
**and** per-structure (allowlist entry) before anonymous submissions are accepted for a given structure.

Operators running in this mode should additionally:

- Not set `LOG_LEVEL=debug` (the redaction in debug mode is metadata-only and does not protect the body of non-anonymous
  documents).
- Consider not persisting any other log sink (load balancer access logs, reverse-proxy logs) that would record the
  creator's identity alongside an anonymous request timestamp.

### Document Structures
Document structures describe how documents following this structure are structured and what information they hold.
They contain a separate DataElement for each field of the data structure in their `fields` property. Each field has
a stable machine-readable `name` and a human-readable `displayName` shown in the UI.

**Example for a document structure with two fields**
```
{
    "_id": "tt5vo04DN3jm8Bqe",
    "name": "City Info",
    "description": "A structure describing basic city information",
    "type": 99,
    "subType": 99,
    "fields": [
        {
            "name": "cityName",
            "displayName": "City name",
            "type": "string"
        },
        {
            "name": "inhabitants",
            "displayName": "# of inhabitants",
            "type": "number"
        }
    ]
}
```

#### Arrays of items

Arrays of items are specified using the type `array` and indicating the type of the array elements in `items`.

#### Referencing other document structures
Document structures can refer to other document structures to build more complex data interrelations.
To reference a document structure inside another structure, the `items` property of a field is used.

**Example for a document structure referencing another**
This structure consists of the name of the street plus an array of data structures named "Houses" described in the data
structure `g33vo0rPd3jmfBqe`.
The `items` field can therefore only be used in combination with the types `array` or `structure`.
```
{
    "_id": "tt5vo04DN3jm8Bqe",
    "name": "Street Info",
    "description": "A street with houses",
    "type": 99,
    "subType": 99,
    "fields": [
        {
            "name": "streetName",
            "displayName": "Street name",
            "type": "string"
        },
        {
            "name": "alternativeNames",
            "displayName": "Alternative names",
            "type": "array",
            "items": "string"
        },
        {
            "name": "houses",
            "displayName": "Houses",
            "type": "array",
            "items": "g33vo0rPd3jmfBqe"
        }
    ]
}
```
A fitting document structure for houses could look like this:
```
{
    "_id": "g33vo0rPd3jmfBqe",
    "name": "House Info",
    "description": "A single house",
    "type": 99,
    "subType": 99,
    "fields": [
        {
            "name": "hasFiberGlass",
            "displayName": "Has fiber glass connection",
            "type": "boolean"
        },
        {
            "name": "numInhabitants",
            "displayName": "Number of inhabitants",
            "type": "number"
        },
        {
            "name": "connectedToGasGrid",
            "displayName": "Is connected to the gas grid",
            "type": "boolean"
        }
    ]
}
```

#### Application in documents
A document is linked to a structure through its `type`/`subType` pair. The
structured data itself is stored directly in `content` as a JSON object or
array; the field names in `content` correspond to the `name` of the structure's
data elements:
```
{
  "type": 1,
  "subType": 0,
  "content": {
    "cityName": "Biel",
    "inhabitants": 55000
  }
}
```
The server validates that `content` is an object or an array and does not
enforce a per-field schema. An earlier draft of this document described a
`{ structureID, structuredData }` envelope; that envelope is not required and
is not used by the bundled UI or the DocPouch clients.

## Getting Started with Docker

### Image Tags

Images are published to `ghcr.io/bfh-jtf/doc-pouch`:

| Tag | Published for |
|---|---|
| `<version>`, `<major>.<minor>`, `latest` | Every release (cut automatically on each merge to `main`) |
| `sha-<commit>` | Every build, pinned to the exact commit |
| `<branch-name>` | Every push to a non-`main` branch (`/` becomes `-`, e.g. `feature-passkeys`) — pull a branch to test it without merging |
| `main` | Manual `workflow_dispatch` runs on the default branch |

Test servers can track the newest release with the `<major>.<minor>` tag (e.g. `2.1`) or test a branch directly with its branch-name tag.

### Using Docker Compose (Recommended)

To run DocPouch using Docker Compose, create a `docker-compose.yml` file with the following content:

```yaml
services:
  doc-pouch:
    image: ghcr.io/bfh-jtf/doc-pouch:latest
    ports:
      - "3030:3030"
    volumes:
      - "./db:/app/db"
      - "./log:/app/log"
    environment:
      - PORT=3030
      - MEMORY_ONLY=false
    restart: unless-stopped
```

Then, run the following command to start the application:

```bash
docker compose up -d
```

### Using Docker CLI

Alternatively, you can run DocPouch directly using the Docker CLI:

```bash
docker run -d \
  --name doc-pouch \
  -p 3030:3030 \
  -v ./db:/app/db \
  -v ./log:/app/log \
  ghcr.io/bfh-jtf/doc-pouch:latest
```

### Configuration

DocPouch can be configured using environment variables. These can be set in your Docker Compose file, as CLI arguments,
or in a `.env` file when running locally.

#### Core Configuration

| Variable      | Description                                                                                          | Default       |
|---------------|------------------------------------------------------------------------------------------------------|---------------|
| `PORT`        | The port the server will listen on.                                                                  | `3030`        |
| `MEMORY_ONLY` | Set to `true` to use an in-memory database (data will be lost on restart).                           | `false`       |
| `PREFIX`      | Prefix for database filenames.                                                                       | `docpouch-`   |
| `LOG_LEVEL`   | Application log level. One of `debug`, `info`, `warn`, `error`.                                      | `info`        |
| `NODE_ENV`    | Node environment. When set to `production`, the server enforces secure OIDC cookies and requires `JWT_SECRET`/`OIDC_COOKIE_KEY`; the CSP `upgrade-insecure-requests` directive is sent when the OIDC issuer uses HTTPS (see `CSP_UPGRADE_INSECURE_REQUESTS`). | `development` |
| `PUID`        | *(Docker image only)* Uid the mounted `./db`/`./log` directories are chowned to at startup and the server runs with. | `1000`        |
| `PGID`        | *(Docker image only)* Gid for the mounted `./db`/`./log` directories and the server process.         | `1000`        |

#### Security Configuration

| Variable          | Description                                                                                               | Default                            |
|-------------------|-----------------------------------------------------------------------------------------------------------|------------------------------------|
| `JWT_SECRET`      | Secret key used to sign JWT tokens. **Required in production** (`NODE_ENV=production` refuses to start without it). Unset in development: a random per-process secret is used. | *(random per-process)*             |
| `SESSION_TIMEOUT` | Session timeout for JWT tokens and OIDC sessions. Accepts duration strings like `24h`, `8h`, `30m`, `7d`. | `24h`                              |
| `ADMIN_INITIAL_PASSWORD` | Password for the `admin` account created on the first start (empty database). When unset, a strong random password is generated and printed once to the console. | *(random, printed once)*           |
| `CSP_UPGRADE_INSECURE_REQUESTS` | Controls the CSP `upgrade-insecure-requests` directive. Default: sent only when `NODE_ENV=production` **and** `OIDC_ISSUER` uses `https://`. Set `true` to force it on, `false` to force it off (plain-HTTP deployments where the directive breaks the admin UI, #164). | *(auto: production + HTTPS issuer)* |

#### Email Configuration (SMTP)

| Variable      | Description                                                                                              | Default                        |
|---------------|----------------------------------------------------------------------------------------------------------|--------------------------------|
| `BASE_URL`    | Public URL sent as the login link in welcome/password-reset emails. Defaults to the `OIDC_ISSUER` origin; falls back to `http://localhost:<PORT>`. | *(OIDC_ISSUER origin)*         |
| `SMTP_HOST`   | SMTP server host. If unset, email delivery is disabled; generated passwords are then **refused** unless `PASSWORD_IN_RESPONSE=true`. | *(disabled)* |
| `SMTP_PORT`   | SMTP server port.                                                                                        | `587`                          |
| `SMTP_SECURE` | Set to `true` for implicit TLS (typically port `465`); `false` uses STARTTLS on a plaintext connection.  | `false`                        |
| `SMTP_USER`   | SMTP username. When empty, no authentication is attempted.                                               | *(empty)*                      |
| `SMTP_PASS`   | SMTP password.                                                                                           | *(empty)*                      |
| `SMTP_FROM`   | Displayed sender, e.g. `"DocPouch <noreply@example.com>"`.                                               | `DocPouch <noreply@localhost>` |
| `PASSWORD_IN_RESPONSE` | Set to `true` to allow returning generated passwords in API/MCP responses when email delivery is unavailable (legacy fallback; off by default). | `false`        |
| `SMTP_REQUIRE_TLS` | Set to `true` to make email delivery fail instead of falling back to a plaintext connection when the SMTP server does not offer STARTTLS. Recommended when passwords are emailed. | `false` |

> **Note**: `SMTP_FROM` must be a real, deliverable address on a domain that actually exists in DNS and whose
> SPF/DKIM records authorize the configured SMTP server to send for it. Mail sent from a placeholder or
> not-yet-registered domain is accepted by the SMTP server but is then junked or silently dropped by strict
> receiving gateways (the recipient never sees it, and non-delivery reports are lost since the sender mailbox
> does not exist).

#### CORS Configuration

| Variable          | Description                                     | Default                       |
|-------------------|-------------------------------------------------|-------------------------------|
| `ALLOWED_ORIGINS` | Comma-separated list of allowed origins (CORS). | `*` (all origins allowed)     |
| `ALLOWED_HEADERS` | Comma-separated list of allowed headers.        | `Content-Type, Authorization` |

#### OIDC Configuration

| Variable                        | Description                                                                                                         | Default                                       |
|---------------------------------|---------------------------------------------------------------------------------------------------------------------|-----------------------------------------------|
| `OIDC_ISSUER`                   | Base URL of the OIDC provider.                                                                                      | `http://localhost:3030`                       |
| `OIDC_REGISTRATION_TOKEN`       | Legacy bootstrap token for dynamic client registration (`POST /oidc/reg`). When set, it is seeded at startup as the default registration token (revocable in the admin UI). Admins can mint further registration tokens at any time; without any token, dynamic registration is closed. | (none — admin-minted tokens only)              |
| `OIDC_REDIRECT_URI`             | Redirect URI for the built-in admin UI client. Leave unset to use the issuer root.                                  | `${OIDC_ISSUER}/`                             |
| `OIDC_POST_LOGOUT_REDIRECT_URI` | Post-logout redirect URI for the built-in admin UI client. Falls back to `OIDC_REDIRECT_URI`.                       | `${OIDC_ISSUER}/`                             |
| `OIDC_AUTO_CONSENT_CLIENTS`     | Comma-separated client IDs whose consent is granted silently (first-party apps only). All other clients are shown a consent screen. | `docpouch-admin-ui`                           |
| `OIDC_COOKIE_KEY`               | Secret key used to sign OIDC session cookies. **Required in production** (`NODE_ENV=production` refuses to start without it). Unset in development: a random per-process key is used. | *(random per-process)*                        |
| `OIDC_COOKIE_SECURE`            | Set to `true` when running the server directly with HTTPS. Leave unset when behind a TLS-terminating reverse proxy. | `false`                                       |

#### Passkey Configuration

Passkeys (WebAuthn) are an additional sign-in form factor for the same
account — usable on the OIDC login page and the bundled admin UI login;
passwords remain valid. Users enroll and manage passkeys in the admin UI
(Menu → Passkeys). See `docs/authentication.md` ("Passkeys") for details.

| Variable                        | Description                                                                                                         | Default                                       |
|---------------------------------|---------------------------------------------------------------------------------------------------------------------|-----------------------------------------------|
| `OIDC_PASSKEY_ENABLED`          | Master switch for passkey support. When `false`, every passkey endpoint answers `503`.                              | `true`                                        |
| `OIDC_PASSKEY_RP_ID`            | WebAuthn RP ID (registrable domain). Defaults to the hostname of `OIDC_ISSUER`; must be set explicitly when the issuer is not a plain hostname (IP addresses are rejected by browsers). | *(hostname of `OIDC_ISSUER`)*                 |
| `OIDC_PASSKEY_ORIGINS`          | Extra trusted ceremony origins (comma-separated) when users reach the server under a different origin than the issuer. | *(issuer origin)*                             |
| `OIDC_PASSKEY_RP_NAME`          | Name shown in the browser's passkey dialogs.                                                                        | `DocPouch`                                    |
| `OIDC_PASSKEY_CHALLENGE_TTL`    | Challenge validity in seconds.                                                                                      | `120`                                         |
| `OIDC_PASSKEY_LOGIN_TOKEN_TTL`  | Lifetime of the single-purpose passkey login token in seconds.                                                      | `120`                                         |
| `OIDC_PASSKEY_USER_VERIFICATION`| Whether the authenticator must verify the user: `required`, `preferred` or `discouraged`.                           | `preferred`                                   |

#### MCP Configuration

| Variable      | Description                                             | Default |
|---------------|---------------------------------------------------------|---------|
| `MCP_ENABLED` | Mount the MCP server at `/mcp`. Set `false` to disable. | `true`  |

#### Feature Flags

| Variable                      | Description                                                                                                                       | Default |
|-------------------------------|-----------------------------------------------------------------------------------------------------------------------------------|---------|
| `ANONYMOUS_DOCUMENTS_ENABLED` | Enable anonymous document creation. When `true`, documents can be created with `anonymous: true` for structures in the allowlist. | `false` |

#### Rate Limiting

DocPouch applies rate limits to protect against abuse. There are six limiters, each with its own built-in
default:

| Limiter          | Applies to                                   | Keyed by      | Default `max` | Default window |
|------------------|----------------------------------------------|---------------|---------------|----------------|
| `api`            | General read endpoints (`GET`)               | IP            | `100`         | `15m`          |
| `write`          | Mutating endpoints (`POST`/`PATCH`/`DELETE`) | IP            | `30`          | `15m`          |
| `auth`           | Login & interaction endpoints                | IP + username | `5`           | `15m`          |
| `authIp`         | Login & interaction endpoints                | IP            | `30`          | `15m`          |
| `forgotPassword` | Password-reset request endpoint              | IP            | `5`           | `15m`          |
| `resetPassword`  | Password-reset submission endpoint           | IP            | `10`          | `15m`          |

When a limit is exceeded the server responds with HTTP `429 Too Many Requests`. Rate limiting is automatically disabled
when `NODE_ENV=test`.

The `auth` limiter keys clients by the submitted username and IP address, so several people behind the same NAT
router are not locked out by each other's failed logins. Requests without a usable username (e.g. OIDC consent
steps) fall back to IP-only keying. The `authIp` limiter applies an additional IP-wide cap on top, so an
attacker rotating usernames from a single IP stays bounded at 30 login attempts per window.

The two environment variables below provide a **single global override** — when set, they apply to *all six*
limiters at once. When unset, the per-limiter defaults from the table above are used.

| Variable            | Description                                                                                      | Default         |
|---------------------|--------------------------------------------------------------------------------------------------|-----------------|
| `RATE_LIMIT_MAX`    | Maximum number of requests per window per key (IP, or IP + username for `auth`). Positive integer. | *(per limiter)* |
| `RATE_LIMIT_WINDOW` | Window duration. Accepts duration strings: `30s`, `15m`, `1h`, `2d`.                              | `15m`           |
| `RATE_LIMIT_DISABLED` | Set to `true` to disable ALL rate limiters (test environments only). Rate limiting does not key off `NODE_ENV`, so a production deployment keeps its throttling regardless of `NODE_ENV`. | `false`        |

> **Note**: Setting a single global override trades per-endpoint granularity for simplicity. For example, setting
> `RATE_LIMIT_MAX=50` raises the auth limit from 5 to 50 but lowers the API limit from 100 to 50. If you need
> different values per limiter, leave these unset and edit `src/srv/rateLimiters.ts` directly.

#### Trusted Proxy Resolution

`X-Forwarded-*` headers are only honored for trusted proxy hops; which hops are trusted is controlled by the
`TRUST_PROXY` environment variable.

| `TRUST_PROXY` value                     | Meaning                                                                          |
|-----------------------------------------|----------------------------------------------------------------------------------|
| *(unset)*                               | Trust only loopback proxies (nginx / Caddy / Traefik on the same host)            |
| `false`                                 | Ignore `X-Forwarded-*`; the client IP is the direct peer address                  |
| `true`                                  | Trust every hop — **unsafe**: lets a client spoof its IP and bypass IP rate limits |
| `1`, `2`, …                             | Trust the given number of proxy hops                                             |
| `loopback`, `linklocal`, `uniquelocal`  | Trust the predefined proxy-addr address groups                                    |
| `10.1.2.3, 192.168.0.0/16`              | Trust specific IP addresses / CIDR subnets (comma-separated)                      |

> **Note**: When the app runs inside Docker or behind a remote proxy whose address is not a loopback address, set
> `TRUST_PROXY` accordingly — for example `uniquelocal` or the proxy's static IP. Otherwise all clients appear to
> come from the proxy address and share the `api` / `write` buckets.
>
> **OIDC behind a non-loopback proxy**: with the default `TRUST_PROXY` resolution, `X-Forwarded-Proto` is stripped
> from every peer that is not on loopback. A TLS-terminating reverse proxy on the Docker bridge network (or any other
> host/container) therefore presents itself to the OIDC provider as plain HTTP, and with `NODE_ENV=production`
> (or `OIDC_COOKIE_SECURE=true`) every login fails with `Cannot send secure cookie over unencrypted connection`.
> Set `TRUST_PROXY` to match the proxy (e.g. `uniquelocal`, a CIDR like `172.16.0.0/12`, or a hop count like `1`),
> or set `OIDC_COOKIE_SECURE=false` as an explicit opt-out. DocPouch logs this misconfiguration at startup; see
> TROUBLESHOOTING.md for details.
>
> Forwarded headers sent by clients whose direct connection does not come from a trusted proxy hop are removed
> before request handling. They can therefore neither influence the client-IP resolution (rate limiting) nor the
> forwarded-header detection of the OIDC provider mounted under the same HTTP server.

#### Example Configuration

**Using Docker Compose:**

```yaml
services:
  doc-pouch:
    image: ghcr.io/bfh-jtf/doc-pouch:latest
    ports:
      - "3030:3030"
    volumes:
      - "./db:/app/db"
      - "./log:/app/log"
    environment:
      - PORT=3030
      - MEMORY_ONLY=false
      - PREFIX=myapp-
      - JWT_SECRET=your-secure-secret-here
      - SESSION_TIMEOUT=24h
      - ALLOWED_ORIGINS=https://example.com,https://app.example.com
      # RATE_LIMIT_MAX=100
      # RATE_LIMIT_WINDOW=15m
      # TRUST_PROXY=loopback
    restart: unless-stopped
```

**Using .env file for local development:**

```bash
PORT=3030
MEMORY_ONLY=false
PREFIX=docpouch-
JWT_SECRET=your-development-secret
SESSION_TIMEOUT=24h
ALLOWED_ORIGINS=http://localhost:5173,http://localhost:3000
ALLOWED_HEADERS=Content-Type, Authorization, X-Requested-With
# RATE_LIMIT_MAX=100
# RATE_LIMIT_WINDOW=15m
# TRUST_PROXY=loopback
```

**Using Docker CLI:**

```bash
docker run -d \
  --name doc-pouch \
  -p 3030:3030 \
  -v ./db:/app/db \
  -v ./log:/app/log \
  -e JWT_SECRET=your-secure-secret \
  -e SESSION_TIMEOUT=24h \
  -e ALLOWED_ORIGINS=https://example.com \
  -e RATE_LIMIT_MAX=100 \
  -e RATE_LIMIT_WINDOW=15m \
  ghcr.io/bfh-jtf/doc-pouch:latest
```

### Persisting Data

To persist your data and logs, ensure you mount volumes for `/app/db` and `/app/log` as shown in the examples above.

> **Container permissions**: the image entrypoint runs as root only long enough to fix the
> ownership of the mounted `./db` and `./log` directories, then drops to the unprivileged
> `node` user (uid/gid 1000) before starting the server. Bind mounts that were created
> root-owned by the Docker daemon (including files from installations that ran a root-based
> image before) are corrected automatically — no manual `chown` is required.
>
> If the mounted folders should be owned by a different host user, set the `PUID` and `PGID`
> environment variables (see [Configuration](#configuration)); the entrypoint then applies
> those ids and runs the server with them.

### Initial Credentials

On the first start, DocPouch creates a default administrator account:

- **Username**: `admin`
- **Password**: a strong random value, printed **once** to the console at first startup
  (or the value of `ADMIN_INITIAL_PASSWORD` if configured)

> **Security Note**: Store the printed password immediately, then change it after the first login.
> It is not written to any log file and is not shown again.

## API

DocPouch provides a RESTful API with an [OpenAPI documentation](https://bfh-jtf.github.io/doc-pouch/) and the following main endpoints:

### User Management
- `POST /users/login` - Authenticate a user and receive a JWT token
- `GET /users/list` - List user information (all users for admins, own info for regular users; password hashes are never returned)
- `GET /users/whoami` - Get information about the current authenticated user, including an `auth` object describing
  the credential (`type`: `jwt` | `oidc` | `apiKey`; for OIDC tokens also `clientId` and `scope`) and the user's
  RP-facing `oidcGroups` memberships. Resource servers
  that accept OIDC tokens SHOULD verify `auth.type === 'oidc'` and `auth.clientId === <their own client id>`
  to reject tokens issued to another client (#140)
- `POST /users/create` - Create a new user (admin only). Accepts the optional `oidcGroups` list (memberships published to
  OIDC relying parties via the `groups` scope; distinct from the document-sharing `group` field)
- `PATCH /users/update/{userID}` - Update user information. Setting `oidcGroups` replaces the whole list
  (empty array clears it) and, like `isAdmin`/`role`, requires super-admin privileges and is audit-logged
- `POST /users/forgot-password` - Request a password-reset email for an account
- `POST /users/reset-password` - Set a new password with a single-use reset token (from the emailed
  `${BASE_URL}/reset-password?token=...` link, which the admin UI handles automatically)
- `DELETE /users/remove/{userID}` - Remove a user and all their documents (admin only)

### Document Management

- `GET /docs/list` - List all documents readable by the user (including public ones)
- `POST /docs/fetch` - Get documents based on a query object (including public ones)
- `POST /docs/create` - Create a new document
    - Optional `anonymous` parameter (boolean) - If true, document will be owned by admin user. Requires
      `ANONYMOUS_DOCUMENTS_ENABLED=true` on the server AND the document's `type`/`subType` pair to be in the
      anonymous-structure allowlist. Otherwise rejected with HTTP 400 (`ANONYMOUS_DOCUMENTS_DISABLED` or
      `ANONYMOUS_NOT_ALLOWED_FOR_STRUCTURE`).
- `PATCH /docs/update/{documentID}` - Update an existing document
- `DELETE /docs/remove/{documentID}` - Remove a document

### Data Structure Management
- `GET /structures/list` - Get all data structures
- `POST /structures/create` - Create a new data structure (role admin or super-admin)
- `PATCH /structures/update/{structureID}` - Update an existing data structure (role admin or super-admin)
- `DELETE /structures/remove/{structureID}` - Remove a data structure (role admin or super-admin)
- `GET /structures/protected/list`, `POST /structures/protected/set`, `DELETE /structures/protected/remove` -
  Minimum roles per structure (see [Protected Structures](#protected-structures))

### Anonymous Structure Allowlist

- `GET /structures/anonymous/list` - List all structure type/subType pairs that allow anonymous document creation
- `POST /structures/anonymous/set` - Add a structure type/subType pair to the anonymous allowlist (admin only)
- `DELETE /structures/anonymous/remove` - Remove a structure type/subType pair from the anonymous allowlist (admin only)

### Database Management

- `GET /database/export` - Export database (admin only)
    - Query parameters:
        - `scope`: Export scope - `all` (default), `users`, `documents`, or `structures`
        - `format`: Export format - `zip` (default) or `json`
        - `includeHashes`: Include bcrypt password hashes in the exported user records - `false` (default) or `true`.
          Hashes are stripped unless this is set; pass `true` for backups whose restore must preserve credentials
          (the admin UI's export menu does this automatically).
    - Example: `GET /database/export?scope=users&format=json`
- `POST /database/import` - Import database (admin only)
    - Form data:
        - `file`: The file to import (JSON or ZIP)
    - Body parameters:
        - `scope`: Import scope - `all` (default), `users`, `documents`, or `structures`
        - `mode`: Import mode - `replace` (default), `add`, or `skip`

### Miscellaneous

- `GET /version/check` - Returns the result of the latest update check against the GitHub repository.
  Returns `200` with `{ hasUpdate, currentVersion, latestVersion }` or `503` if no check has run yet.

All API endpoints (except login) require authentication using JWT tokens, OIDC tokens, or API keys. You can find an
OpenAPI
specification in the `docpouch_openAPI.yaml` file.

> **Note**: API endpoints use standard HTTP response codes: `200` (OK), `204` (No Content), `403` (Forbidden), etc.

## Authentication

DocPouch supports three authentication methods:

1. **JWT** - Direct login via `/users/login`, tokens expire in 24h by default
2. **API Keys** - Long-lived tokens for MCP clients and scripts, created via the admin UI
3. **OIDC** - Standard OAuth2/OIDC flow with built-in login page

Additionally, **passkeys (WebAuthn)** are available as an extra sign-in form
factor for JWT and OIDC logins — enrolled and managed in the admin UI
(Menu → Passkeys). See [`docs/authentication.md`](docs/authentication.md)
for the full reference.

## OpenID Connect (OIDC)

DocPouch ships with a built-in OpenID Connect provider. Authentication is shared with JWT — clients can pick the
method that fits their use case, and both methods talk to the same user database.

The `docpouch-client` library handles the entire OIDC flow automatically. The shipped admin UI uses the same
library. See [`docs/authentication.md`](docs/authentication.md) for the full reference, including a step-by-step
description of the flows below.

### Endpoints

The OIDC provider is mounted at `/oidc` and follows the standard OpenID Connect / OAuth2 routes:

| Route                   | Purpose                                                          |
|-------------------------|------------------------------------------------------------------|
| `GET /oidc/auth`        | Authorization endpoint (DocPouch serves the login page)          |
| `POST /oidc/token`      | Token endpoint (authorization_code, refresh_token)               |
| `GET /oidc/userinfo`    | UserInfo endpoint                                                |
| `GET /oidc/jwks`        | JSON Web Key Set used to verify ID tokens                        |
| `GET /oidc/end_session` | RP-initiated logout                                              |
| `POST /oidc/revocation` | Token revocation                                                 |
| `POST /oidc/introspection` | RFC 7662 token introspection — a client may only introspect tokens issued to itself (#140) |
| `POST /oidc/par`        | Pushed Authorization Requests                                    |
| `POST /oidc/reg`        | Dynamic client registration (requires a registration token — see below) |
| `GET /oidc/reg/{id}`    | Read/update/delete a registered client                           |

Resource servers that receive DocPouch access tokens can verify them via token introspection (RFC 7662):

```
POST /oidc/introspection
Content-Type: application/x-www-form-urlencoded

token=<access token>&client_id=<your client id>&token_type_hint=access_token
```

The response contains `active`, `client_id`, `sub`, `scope`, `exp`, etc. A token issued to *another* client
answers `{active: false}` — `client_id` on an active token is always the caller's own client id, so backends can
enforce that a session/token was obtained through *their* client instead of replaying one from another tool (#140).
`GET /users/whoami` exposes equivalent information (`auth.type`, `auth.clientId`, `auth.scope`) for callers of
that endpoint.

In addition, the server exposes a few DocPouch-specific endpoints:

- `GET /api/oidc-client-config` - returns the OIDC config for the built-in admin UI client
  (`{ configured, issuer, clientId, redirectUri, postLogoutRedirectUri, scope }`).
- `GET /api/oidc-clients`, `POST /api/oidc-clients`, `GET/PATCH/DELETE /api/oidc-clients/{id}` - admin-managed
  OIDC applications (list, register, update, revoke; see below).
- `GET /api/oidc-registration-tokens`, `POST /api/oidc-registration-tokens`,
  `DELETE /api/oidc-registration-tokens/{token}` - admin-managed dynamic registration tokens (see below).
- `GET /.well-known/openid-configuration` - discovery document (proxied to the OIDC provider).
- `GET /interaction/:uid` and `GET /interaction/:uid/details` - serve the login / consent / logout interaction
  pages that DocPouch hosts on behalf of the OIDC provider.
- `GET /oidc/logout-redirect` - clears the OIDC session cookies after `end_session` and redirects to the
  RP-supplied `post_logout_redirect_uri`.

### Built-in admin UI client

DocPouch automatically registers a fixed OIDC client (`client_id: docpouch-admin-ui`) for the bundled admin UI.
It uses PKCE (`token_endpoint_auth_method: none`) so the UI can log in without storing a client secret. The
redirect and post-logout URIs are derived from trusted server configuration — the issuer root by default,
overridable with `OIDC_REDIRECT_URI` and `OIDC_POST_LOGOUT_REDIRECT_URI`. Request headers (such as `Host` or
`X-Forwarded-Proto`) never influence the registered URIs. `GET /api/oidc-client-config` is what the UI uses
to discover this client.

### Consent

Clients listed in `OIDC_AUTO_CONSENT_CLIENTS` (by default only `docpouch-admin-ui`) are granted consent
silently during login. Every other client — including all clients registered through dynamic registration —
must be approved by the signed-in user on the consent screen that DocPouch serves during the authorization
flow. Denying on that screen aborts the request with `access_denied`.

### Registering your own client

External tools (or you, when integrating DocPouch into your own application) have two ways to get registered:

**Manual registration by an administrator.** Under `Menu → OIDC Applications`, administrators can register,
review, update and revoke OIDC clients. Redirect URIs must use `https` (plain `http` is only allowed for
loopback hosts such as `localhost`). This is the recommended path in most deployments — the integrator hands
over the redirect URIs, the admin registers them, and no registration token ever changes hands.

**Dynamic client registration (RFC 7591).** Alternatively, the integrator registers the client themselves using
a *registration token* (an RFC 7591 initial access token) that the administrator minted for them. The legacy
`OIDC_REGISTRATION_TOKEN` environment variable is honored as the default (bootstrap) token; without any token,
dynamic registration stays closed. Note that clients registered this way always go through the user-facing
consent screen described above.

```ts
import DbPouchClient from 'docpouch-client';

const client = new DbPouchClient('http://localhost:3030', 3030);

await client.registerOidcClient({
  client_name: 'My App',
  redirect_uris: ['http://localhost:8080/callback'],
  post_logout_redirect_uris: ['http://localhost:8080/'],
  grant_types: ['authorization_code'],
  response_types: ['code'],
  token_endpoint_auth_method: 'client_secret_basic',
  application_type: 'web',
}, 'YOUR_REGISTRATION_TOKEN');
```

After registration you can also read, update, and delete the registration via the
`client.getOidcClient(...)`, `client.updateOidcClient(...)`, and `client.deleteOidcClient(...)` methods.

Newly registered clients may request the scopes `openid profile email groups` (plus `offline_access` where the
registration allows it). The `profile` scope issues `name`, `preferred_username` (the login username — the claim
most relying parties map to their username field) and `updated_at`; the `email` scope issues `email` and
`email_verified`. The `groups` scope carries the user's RP-facing group memberships as a `groups` claim.
Scope-mapped claims are served by `/oidc/userinfo` and duplicated into the ID token, so standard OIDC libraries
and RPs that only decode the ID token both work; see [`docs/authentication.md`](docs/authentication.md) for the
exact shape. Requests still pass the user-facing consent screen, and admins can restrict the allowed scopes of
any client afterwards.

**Public vs confidential clients.** Clients are public by default (PKCE, no secret) — the right profile for
SPAs and mobile apps. Server-side applications that require a shared secret (e.g. Filebrowser, Grafana) can be
registered as **confidential** clients with `tokenEndpointAuthMethod: "client_secret_basic"` (HTTP Basic) or
`"client_secret_post"` (form body). DocPouch generates the secret server-side and shows it exactly once;
administrators can rotate it any time (`POST /api/oidc-clients/{id}/rotate-secret`), and the same PATCH field
switches a client's profile. The `docpouch-client` library's `registerOidcClient` also accepts
`client_secret_basic`/`client_secret_post` for dynamic registration, where the provider generates the secret
like any RFC 7591 server would.

### Logout

For **JWT authentication**, use:

```ts
await client.logout();
// Clears tokens, disconnects WebSocket. No server-side session to destroy.
```

For **OIDC authentication**, use:

```ts
await client.logout();
// For OIDC, this redirects the browser to the provider's /end_session endpoint.
// The provider destroys the server-side session, redirects to the
// post_logout_redirect_uri, and DocPouch clears the remaining OIDC cookies
// via its /oidc/logout-redirect handler.
```

`docpouch-client.logout()` handles both authentication methods automatically — there is no need to build the
end_session URL yourself. The full flow is documented in [`docs/authentication.md`](docs/authentication.md#logout).

### Key Details

- **PKCE**: Handled automatically by `docpouch-client` (64-char verifier → SHA-256 → base64url S256 challenge).
- **Token refresh**: Automatic when `Date.now() >= tokenExpiry - 60s`.
- **Auth method**: `client.getAuthMethod()` returns `'jwt' | 'oidc' | 'none'`.
- **Check auth**: `client.isAuthenticated()` checks token validity based on method.
- **Supported scopes**: `openid`, `profile`, `email`, `offline_access` (plus the DocPouch extension `groups`).
- **Discovery**: `GET /.well-known/openid-configuration` and `GET /oidc/jwks`.
- **Reverse proxy**: The OIDC provider is configured with `proxy: true`, so it works correctly behind nginx /
  Caddy / Traefik. The effective client IP (used for rate limiting and forwarded-host validation) is resolved
  according to the `TRUST_PROXY` environment variable (default: loopback).

## Real-Time Updates

DocPouch supports WebSocket-based real-time updates using Socket.io. Events are triggered for documents, users,
and structures. See [`docs/socketIoApi.md`](docs/socketIoApi.md) for the full event reference.

To simplify integration, use the official client library: [docpouch-client](https://github.com/BFH-JTF/docpouch-client),
which handles authentication, connection, and event handling.

A complete, runnable Relying Party demo that integrates DocPouch via OIDC using `docpouch-client` is provided in
[`docs/demo`](docs/demo).

## MCP for AI Agents

DocPouch includes an embedded [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server that allows AI
agents and LLM-powered tools to interact with documents, structures, and users. The MCP server is enabled by default at
`/mcp` and uses the same JWT/OIDC authentication as the REST API.

Quick connection example:

```bash
TOKEN=$(curl -s -X POST http://localhost:3030/users/login \
  -H "Content-Type: application/json" \
  -d '{"name":"admin","password":"your-password"}' | jq -r '.token')

curl -X POST http://localhost:3030/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"1.0.0"}}}'
```

Set `MCP_ENABLED=false` to disable. See [`docs/mcp.md`](docs/mcp.md) for the full tool reference and security notes.

## Frontend UI

The DocPouch frontend provides an intuitive interface for managing documents, users, and data structures:

### Main Features
- **User Management**: Create, view, update, and delete user accounts (admin only)
- **Document Management**: View, edit, and delete documents with structured content
    - Multi-select and bulk delete of documents
    - Anonymous document creation (owned by admin)
- **Document Structure Management**: View document structures with various field types
- **Database Export / Import**: Export to JSON or ZIP; import from JSON (full or scoped) or ZIP
- **Update Notifications**: A background check against the GitHub release informs the user when a newer
  version is available
- **OIDC Login**: The built-in admin UI can log in via DocPouch's OIDC provider, in addition to username/password

The frontend automatically runs a one-time database consistency check on connect (admin only) and shows a warning
for documents whose owner or structure reference no longer exists.

## Support the Project

If you find DocPouch useful, consider supporting the project:

<p align="center">
  <a href="https://www.buymeacoffee.com/pantek">
    <img src="https://img.buymeacoffee.com/button-api/?text=Buy%20me%20a%20coffee/tea&emoji=&slug=pantek&button_colour=40DCA5&font_colour=ffffff&font=Comic&outline_colour=000000&coffee_colour=FFDD00" alt="Buy me a coffee/tea" />
  </a>
</p>

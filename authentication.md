# Authentication in DocPouch

DocPouch provides three authentication methods that share the same user database (NeDB):

1. **Direct Login (JWT)** - Simple token-based auth, client builds own login UI
2. **OpenID Connect (OIDC)** - Standard OAuth2/OIDC flow with DocPouch's login page
3. **API Keys** - Long-lived tokens for MCP clients and scripts

All methods can coexist simultaneously. Clients choose based on their needs.
On top of these, **passkeys (WebAuthn)** are available as an additional
sign-in form factor for methods 1 and 2 — see the
[Passkeys section](#passkeys-webauthn).

---

## Option 1: Direct Login (JWT)

**Best for**: Simple integrations, SPAs, when you want full control over the login UI.

### How it works

1. Client builds their own login form
2. POST credentials to `/users/login`
3. Receive JWT token in response
4. Use token in `Authorization: Bearer <token>` header for API requests

### API Usage

```bash
# Login
curl -X POST http://localhost:3030/users/login \
  -H "Content-Type: application/json" \
  -d '{"name": "admin", "password": "yourpassword"}'

# Response
# {
#   "token": "eyJhbGci...",
#   "isAdmin": false,
#   "userName": "admin"
# }

# Use token for API calls
curl http://localhost:3030/docs/list \
  -H "Authorization: Bearer YOUR_JWT_TOKEN"

# Get information about the current user
curl http://localhost:3030/users/whoami \
  -H "Authorization: Bearer YOUR_JWT_TOKEN"
```

### For JavaScript apps

```javascript
// Login
const response = await fetch('http://localhost:3030/users/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'admin', password: 'password' })
});
const { token, isAdmin, userName, _id } = await response.json();

// Store token (localStorage, sessionStorage, or memory)
localStorage.setItem('authToken', token);

// Use in API calls
const apiResponse = await fetch('http://localhost:3030/docs/list', {
    headers: { 'Authorization': `Bearer ${token}` }
});

// Get information about the current user
const userResponse = await fetch('http://localhost:3030/users/whoami', {
    headers: { 'Authorization': `Bearer ${token}` }
});
const userInfo = await userResponse.json();
```

The login response also includes the user's `_id`. `docpouch-client` does this for you; the field is documented
here for users building their own HTTP clients.

### Pros/Cons

**Pros**: Simple (single API call), full UI control, no redirects
**Cons**: Token storage security (XSS risk with localStorage), no standard discovery

---

## Option 2: API Keys (Long-Lived)

**Best for**: MCP clients, scripts, and services that need persistent authentication without interactive login.

### How it works

1. User generates an API key via the DocPouch admin UI (Menu → API Keys)
2. Key is shown once - copy and store it securely
3. Use the key as Bearer token in `Authorization` header

### Key Format

- Prefix: `docpouch_key_`
- Format: `docpouch_key_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`
- 32 random bytes (64 hex characters) after prefix
- Stored as bcrypt hash (never plaintext)

### API Usage

```bash
# Create API key (via UI only - no direct API for security)
# The key is shown ONCE at creation

# Use API key for MCP or other requests
curl http://localhost:3030/mcp \
  -H "Authorization: Bearer docpouch_key_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
```

### Key Management

Users can:

- Create up to 10 API keys
- Set optional expiry (30, 90, 180, 365 days, or never)
- View key metadata (name, prefix, creation date, last used, expiry)
- Revoke keys at any time

Admins can:

- View all API keys across all users
- Revoke any user's API keys

### API Endpoints

```bash
# Create a new API key
POST /api-keys/create
Authorization: Bearer <user_token>
Body: { "name": "My MCP Key", "expiresInDays": 90 }

# Response
{
  "key": "docpouch_key_xxxxxxxxxxxxxxxx...",
  "keyPrefix": "xxxxxxxx",
  "name": "My MCP Key",
  "createdAt": 1750000000000,
  "expiresAt": 1750860000000
}

# List your API keys
GET /api-keys/list
Authorization: Bearer <user_token>

# Response
[
  {
    "_id": "apikey_xxx",
    "name": "My MCP Key",
    "keyPrefix": "xxxxxxxx",
    "createdAt": 1750000000000,
    "lastUsedAt": 1750010000000,
    "expiresAt": 1750860000000
  }
]

# Delete your API key
DELETE /api-keys/:keyId
Authorization: Bearer <user_token>
```

### Pros/Cons

**Pros**: No expiration concerns, works for services/scripts, no interactive login needed
**Cons**: Key must be stored securely (no refresh), no built-in revocation without admin help

---

## Option 3: OpenID Connect (OIDC)

**Best for**: Standard compliance, when you want to use DocPouch's login page, or integrate with other OIDC systems.

### Architecture

```
┌──────────────────┐      ┌──────────────────┐      ┌──────────────────┐
│   Client App     │      │   DocPouch OIDC  │      │    DocPouch      │
│   (your app)    │─────▶│   Provider       │─────▶│   NeDB Users     │
│                  │      │   (oidc-provider)│      │                  │
└──────────────────┘      └──────────────────┘      └──────────────────┘
        │                         │
        │   1. Register client   │
        │   2. Redirect to login │ (DocPouch serves login page!)
        │   3. Token exchange    │
        │   4. Access token      │
        └────────────────────────┘
```

### Step 1: Register Your Client

There are two ways to register a client:

**a) Dynamic client registration (RFC 7591).** Requires a registration token (contact the admin for a token):

```bash
curl -X POST http://localhost:3030/oidc/reg \
  -H "Authorization: Bearer YOUR_REGISTRATION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "client_name": "My App",
    "redirect_uris": ["http://localhost:8080/callback"],
    "post_logout_redirect_uris": ["http://localhost:8080/"],
    "response_types": ["code"],
    "grant_types": ["authorization_code"],
    "token_endpoint_auth_method": "client_secret_basic"
  }'
```

**Response**:
```json
{
  "client_id": "abc123...",
  "client_secret": "secret456...",
  "registration_access_token": "token...",
  "registration_client_uri": "...",
  "post_logout_redirect_uris": ["http://localhost:8080/"]
}
```

> If you want RP-initiated logout (`/end_session`) to redirect the user back to your app afterwards, you **must**
> register at least one `post_logout_redirect_uri` matching the value you pass to `end_session`.

The server also registers a built-in client named `docpouch-admin-ui` (the bundled admin UI). You do not need to
do anything to provision it; it is created automatically the first time the server boots. It is exposed through
`GET /api/oidc-client-config`, which returns:

```json
{
  "configured": true,
  "issuer": "http://localhost:3030",
  "clientId": "docpouch-admin-ui",
  "redirectUri": "http://localhost:3030/",
  "postLogoutRedirectUri": "http://localhost:3030/oidc/logout-redirect",
  "scope": "openid profile email offline_access"
}
```

You can read, update, or delete your own registration later through `GET/PUT/DELETE /oidc/reg/{clientId}` using
the returned `registration_access_token`.

**b) Manual registration by an administrator.** Ask an admin to register the application for you, either in the
admin UI (`Menu → OIDC Applications`) or through the admin API:

```bash
curl -X POST http://localhost:3030/api/oidc-clients \
  -H "Authorization: Bearer YOUR_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "clientName": "My App",
    "redirectUris": ["http://localhost:8080/callback"],
    "postLogoutRedirectUris": ["http://localhost:8080/"],
    "allowOfflineAccess": true,
    "tokenEndpointAuthMethod": "client_secret_basic"
  }'
```

`clientId` is optional (a random one is generated when omitted). Administrators can list applications
(`GET /api/oidc-clients`), rename them or replace their redirect URI lists (`PATCH /api/oidc-clients/{id}`) and
revoke them (`DELETE /api/oidc-clients/{id}` — deleting a client revokes future sign-ins and its registration
access token). Redirect URIs must use `https`, except on loopback hosts (`localhost`, `127.0.0.1`, `::1`), where
plain `http` is accepted. All of these operations require administrator privileges.

#### Public vs confidential clients

`tokenEndpointAuthMethod` selects the client profile:

| Value | Profile | Token endpoint authentication |
|---|---|---|
| `none` *(default)* | Public client | PKCE only, no secret |
| `client_secret_basic` | Confidential | `client_id` + `client_secret` via HTTP Basic auth |
| `client_secret_post` | Confidential | `client_id` + `client_secret` in the request body |

Confidential clients suit server-side applications (e.g. Filebrowser, Grafana) that can keep a secret on the
server; public clients suit SPAs and mobile apps. For confidential clients the server **generates** the
`client_secret` and returns it **exactly once** in the `POST /api/oidc-clients` response (field
`clientSecret`) — it is never readable again through the API, only rotatable:

- `POST /api/oidc-clients/{id}/rotate-secret` issues a fresh secret (returned once) and invalidates the
  previous one immediately. Public clients have no secret to rotate.
- `PATCH /api/oidc-clients/{id}` accepts `tokenEndpointAuthMethod` to switch profiles: switching to a
  confidential method mints a fresh secret (returned once), switching back to `none` clears the stored secret.
- Listings (`GET /api/oidc-clients`, `GET /api/oidc-clients/{id}`) expose `tokenEndpointAuthMethod` but never
  the secret.

**Registration tokens (RFC 7591 initial access tokens).** Administrators can also mint and revoke registration
tokens in the admin UI (`OIDC Applications → Registration Tokens`) or through the API:

```bash
curl -X POST http://localhost:3030/api/oidc-registration-tokens \
  -H "Authorization: Bearer YOUR_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"label": "toolchain-integration", "expiresInDays": 30}'
```

The full token value is returned exactly once; later listings only show a masked value. A token without an
expiry never expires. `DELETE /api/oidc-registration-tokens/{token}` revokes a token immediately. When
`OIDC_REGISTRATION_TOKEN` is set in the environment, it appears in the listing flagged as *bootstrap*: it is
re-created on every restart as long as the env var remains set, so removing it permanently also requires
unsetting the variable.

### Step 2: Initiate Authorization Flow

Redirect user to DocPouch's login page:

```
https://localhost:3030/oidc/auth?
  client_id=YOUR_CLIENT_ID&
  redirect_uri=http://localhost:8080/callback&
  response_type=code&
  scope=openid%20profile&
  state=RANDOM_STRING&
  code_challenge=PKCE_CHALLENGE&
  code_challenge_method=S256
```

**DocPouch serves a login page** - no need to build one!

> **Consent screen**: clients other than the first-party applications listed in
> `OIDC_AUTO_CONSENT_CLIENTS` (by default only `docpouch-admin-ui`) must be
> approved by the signed-in user. After the login form, DocPouch serves a
> consent screen listing the requested scopes; approving it continues the flow,
> while denying aborts the authorization with `access_denied` and no code is
> issued. Note that dynamically registered clients are not granted
> `offline_access` unless the administrator extends their allowed scopes.

### Step 3: Handle the Callback

After login, user is redirected back with an authorization code:

```javascript
// Parse the callback URL
const urlParams = new URLSearchParams(window.location.search);
const code = urlParams.get('code');
const state = urlParams.get('state');

// Verify state matches what you sent (CSRF protection)
// Then exchange code for tokens
const tokenResponse = await fetch('http://localhost:3030/oidc/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code,
        redirect_uri: 'http://localhost:8080/callback',
        client_id: 'YOUR_CLIENT_ID',
        client_secret: 'YOUR_CLIENT_SECRET',
        code_verifier: 'YOUR_PKCE_VERIFIER' // If using PKCE
    })
});

const tokens = await tokenResponse.json();
// tokens.access_token, tokens.refresh_token, tokens.id_token
```

### Step 4: Use the Access Token

```javascript
// Get user info
const userInfo = await fetch('http://localhost:3030/oidc/userinfo', {
    headers: { 'Authorization': `Bearer ${tokens.access_token}` }
});

// Call DocPouch APIs
const docs = await fetch('http://localhost:3030/docs/list', {
    headers: { 'Authorization': `Bearer ${tokens.access_token}` }
});
```

### Step 5: Refresh Tokens (Optional)

```javascript
const refreshResponse = await fetch('http://localhost:3030/oidc/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: 'YOUR_CLIENT_ID',
        client_secret: 'YOUR_CLIENT_SECRET'
    })
});
```

#### Refresh token rotation and reuse detection

Refresh tokens issued by DocPouch's OIDC provider are **rotated**: every accepted `refresh_token` grant that
rotates returns a new refresh token and the presented one is burned. Public clients (`token_endpoint_auth_method:
none`) always rotate (#141). Confidential clients rotate once at least 70% of the refresh token's TTL has
elapsed (an RTT-friendly heuristic; the total lifetime of a rotation chain is capped at one year). Clients must
replace their stored refresh token with the new one from each response whenever one is returned.

Replaying a rotated-out refresh token triggers **reuse detection**: the whole grant chain — including the
replacement tokens — is revoked and the replay is rejected with `invalid_grant`. If a refresh token leaks, the
chain is therefore compromised shortly after (or through the legitimate client's next refresh), and neither the
stolen nor the genuine token remain usable. The total lifetime of a rotation chain is capped at one year.

#### Token introspection (RFC 7662)
<!-- #140 -->

Resource servers that receive DocPouch access tokens (e.g. a backend exchanging a token for its own session)
should verify **which client the token was issued for** before trusting it — otherwise a token issued to one
tool can be replayed against another (token substitution):

```bash
POST /oidc/introspection
Content-Type: application/x-www-form-urlencoded

token=<access token>&client_id=<YOUR_CLIENT_ID>&token_type_hint=access_token
```

The response contains `active`, `client_id`, `sub`, `scope`, `exp`, `iss`. DocPouch applies a strict policy:
a client — public or confidential — can only introspect tokens that were issued to **itself**. A foreign token
answers `{active: false}` instead of an error, so no information about other clients' tokens is leaked.
Verify `active === true` and `client_id === <YOUR_CLIENT_ID>`, otherwise reject the token.

As an alternative for callers of `GET /users/whoami`, the response includes an `auth` object
(`{ type, clientId, scope }`) describing the credential — `auth.clientId` is the OIDC client the token was
issued to, JWT and API-key credentials report their respective `type`.

### OIDC Discovery

```bash
# Get OpenID Connect configuration
curl http://localhost:3030/.well-known/openid-configuration

# Get JSON Web Key Set for token verification
curl http://localhost:3030/oidc/jwks
```

---

## Passkeys (WebAuthn)

Passkeys let users sign in with a platform authenticator (Touch ID, Windows
Hello, a security key) **in addition to** their password. A passkey is an
alternative sign-in form factor for the *same* account — not a second factor
and never a replacement for the password. They work on both interactive login
paths: the OIDC login page and the direct JWT login (bundled admin UI).

### Enrolling passkeys

Logged-in users manage their own passkeys in the admin UI under
**Menu → Passkeys**: enroll (with a friendly name), rename, and delete.
Enrollment requires a browser that supports WebAuthn in a secure context
(HTTPS or `localhost`).

### Signing in with a passkey

- **OIDC login page:** a "Sign in with a passkey" button runs a discoverable
  (usernameless) ceremony. A "use a passkey for a specific account" option
  covers non-discoverable credentials by username. On any failure the page
  falls back to the password form.
- **JWT (bundled admin UI):** the login dialog offers the same button; a
  successful ceremony is exchanged for the usual JWT session.

### How it works

1. The client fetches ceremony options from `POST /auth/passkey/authn/options`
   (no authentication; optional `{username}` for the non-discoverable path).
2. The browser performs the WebAuthn ceremony against the challenge.
3. `POST /auth/passkey/authn/verify` verifies the assertion and returns a
   **short-lived, single-purpose `loginToken`**.
4. The client redeems the token: `POST /interaction/:uid` with
   `__passkey_login` (OIDC flow) or `POST /users/login` with
   `passkeyLoginToken` (JWT). Both responses are identical to a password
   sign-in — downstream consumers cannot tell the difference.

Challenges are bound to the issuing browser via an HMAC-signed HttpOnly
cookie (same secret as the OIDC session cookies) and expire after
`OIDC_PASSKEY_CHALLENGE_TTL` seconds. A replayed assertion or a stale
signature counter is refused.

### Rate limiting

The ceremony endpoints use dedicated budgets that are independent of the
tight 5/15-minute password-login budget: challenge preparation
(`POST /auth/passkey/authn/options`) allows 20 requests per 15 minutes per
IP, and verification (`POST /auth/passkey/authn/verify`) allows 15 per
15 minutes per IP (additionally subject to the 30-per-15-minutes IP-wide
authentication cap). Verification remains the strictly limited step —
assertions are cryptographically infeasible to brute-force, so the budget
only bounds server cost, not guessing odds.

### Management endpoints (authenticated)

```bash
# Start enrollment
POST /auth/passkey/register/options
# Complete enrollment
POST /auth/passkey/register/verify   { "name": "Work Laptop", "attResp": { ... } }
# List own passkeys
GET  /auth/passkey/list
# Rename / delete (own passkeys only)
PATCH  /auth/passkey/:id   { "name": "New name" }
DELETE /auth/passkey/:id
```

`GET /users/whoami` additionally reports the enrollment count as
`passkeyCount`. Passkeys are included in `scope=all` database exports
(`docpouch-passkeys.json` in ZIP exports) and re-imported with the usual
`replace`/`add`/`skip` modes.

### Configuration

| Variable | Default | Description |
|---|---|---|
| `OIDC_PASSKEY_ENABLED` | `true` | Master switch. When disabled, every passkey endpoint answers `503`. |
| `OIDC_PASSKEY_RP_ID` | hostname of `OIDC_ISSUER` | WebAuthn RP ID. Must be a registrable domain — IP addresses are rejected by browsers; set this explicitly when the issuer URL is not a hostname. |
| `OIDC_PASSKEY_ORIGINS` | *(issuer origin)* | Extra trusted ceremony origins (comma-separated), e.g. when users reach the server under a different origin than `OIDC_ISSUER`. |
| `OIDC_PASSKEY_RP_NAME` | `DocPouch` | Name shown in the browser's ceremony dialogs. |
| `OIDC_PASSKEY_CHALLENGE_TTL` | `120` | Challenge validity in seconds. |
| `OIDC_PASSKEY_LOGIN_TOKEN_TTL` | `120` | Lifetime of the single-purpose login token in seconds. |
| `OIDC_PASSKEY_USER_VERIFICATION` | `preferred` | Whether the authenticator must verify the user (`required`/`preferred`/`discouraged`). |

> **Note:** changing the server's public hostname invalidates enrolled
> passkeys (credentials are bound to the RP ID); users fall back to their
> passwords and can re-enroll. See `docs/roadmap_passkeys.md` for the full
> design and security notes.

---

## Security Comparison

| Feature             | Direct Login (JWT)  | API Keys                        | OIDC                                 |
|---------------------|---------------------|---------------------------------|--------------------------------------|
| Login UI            | Client builds it    | No login needed                 | **DocPouch provides it** ✓           |
| Complexity          | Simple (1 API call) | Simple (no login)               | Moderate (redirects, token exchange) |
| Token storage       | Client's choice     | Secure key storage              | Standard (access + refresh tokens)   |
| PKCE support        | N/A                 | N/A                             | Yes (recommended for SPAs)           |
| Discovery           | None                | None                            | `.well-known/openid-configuration` ✓ |
| SSO across apps     | No                  | No                              | Yes ✓                                |
| Standard compliance | Custom              | Custom                          | OIDC/OAuth2 standard ✓               |
| Long-lived tokens   | No (24h default)    | Yes (no expiry or up to 1 year) | Yes (refresh tokens)                 |

---

## Recommendation

- **MCP clients / scripts / services**: Use **Option 2 (API Keys)**
- **Simple integrations / want full UI control**: Use **Option 1 (JWT)**
- **Standard compliance / want our login page / SSO**: Use **Option 3 (OIDC)**

---

## Scopes Reference

**The following are the only scopes supported by docPouch.** No other scopes are accepted.

| Scope            | Description                                       |
|------------------|---------------------------------------------------|
| `openid`         | OpenID Connect authentication (required for OIDC) |
| `profile`        | Include `name`, `preferred_username` and `updated_at` in the claims |
| `email`          | Include `email` and `email_verified` in the claims |
| `offline_access` | Issue refresh tokens                              |
| `groups`         | Include the user's group memberships in the claims |

The `sub` claim is always included in token and user info responses regardless of scope. The `profile` and `email`
scopes control whether the matching claims are issued. `preferred_username` carries the login username (DocPouch has
no separate display-name field, so `name` and `preferred_username` are identical), and `updated_at` is the last
modification time of the user record (UNIX seconds; omitted for users untouched since record timestamps were
introduced). `email_verified` is always `true` when an email address is issued: DocPouch enforces mailbox
reachability at user-creation time (account creation rolls back when the generated password cannot be delivered).

Scope-mapped claims are served twice — by the `/oidc/userinfo` endpoint **and** duplicated into the ID token
(`conformIdTokenClaims: false`), so relying parties that only decode the ID token work out of the box.

#### The `groups` scope

Users have two kinds of group data. The **document-sharing** fields (`group` within a `department`) control who can
read shared documents *inside* DocPouch and are **never** exposed to relying parties. The **RP-facing memberships**
(`oidcGroups`) are a separate, admin-managed list of free-form labels published through the `groups` claim.

When a client requests the `groups` scope and the user approves it (consent screen), the claim is returned by
`/oidc/userinfo` alongside `sub` and duplicated into the ID token (see above), just like `name`/`email` —
RPs can rely on the claim being available in both places:

```json
{
  "sub": "p3O5LB4T6C4PgkvW",
  "groups": ["toolchain-editors", "lab-data-users"]
}
```

- `groups` is always an array (empty means the user has no memberships), and is present exactly when the scope was
  granted.
- Memberships are managed by super-admins via the user management UI/API (`POST /users/create`,
  `PATCH /users/update/:userID` with the `oidcGroups` field — the whole list is replaced; an empty array clears it;
  self-updates cannot change it, and changes are audit-logged like privilege changes), via
  `GET /users/whoami` (own memberships, read-only), or through the MCP tools (`create_user` / `update_user`).
- Newly registered clients may request the `groups` scope by default (the consent screen is the gate); admins can
  withdraw it per client by restricting the client's allowed scopes.

---

## Environment Variables

| Variable                        | Description                                                                                           | Default                                          |
|---------------------------------|-------------------------------------------------------------------------------------------------------|--------------------------------------------------|
| `OIDC_REGISTRATION_TOKEN`       | Legacy bootstrap token for dynamic client registration. When set, it is seeded as the default registration token at startup (listed and revocable in the admin UI / at `GET /api/oidc-registration-tokens`). When unset (or blank), dynamic registration is still possible with tokens minted by an administrator, and otherwise closed. | (none — admin-minted tokens only)                |
| `OIDC_ISSUER`                   | Base URL of the OIDC provider.                                                                        | `http://localhost:3030`                          |
| `OIDC_REDIRECT_URI`             | Default redirect URI for the built-in admin UI client.                                                | `${OIDC_ISSUER}/`                                |
| `OIDC_POST_LOGOUT_REDIRECT_URI` | Default post-logout redirect URI for the built-in admin UI client. Falls back to `OIDC_REDIRECT_URI`. | `${OIDC_ISSUER}/`                                |
| `OIDC_AUTO_CONSENT_CLIENTS`     | Comma-separated client IDs granted silent consent (first-party apps only). All other clients show a consent screen. | `docpouch-admin-ui`                |
| `OIDC_COOKIE_KEY`               | Secret for OIDC session cookies. **Required in production**; unset in development a random per-process key is used. | *(random per-process)*                           |
| `OIDC_COOKIE_SECURE`            | Secure flag for OIDC cookies. `true` when running directly with HTTPS; `false` explicitly opts out (e.g. reverse proxy outside the trusted proxy chain); unset follows `NODE_ENV=production`. | `false` (auto-`true` when `NODE_ENV=production`) |

Copy `.env.example` to `.env` and configure these values. When `NODE_ENV=production` and `OIDC_COOKIE_SECURE` is
unset, OIDC cookies are Secure automatically; setting `OIDC_COOKIE_SECURE=false` disables them even in production.
The OIDC provider also sets `proxy: true` to behave correctly behind a reverse proxy. If TLS terminates on a proxy
that is **not** in the `TRUST_PROXY` trust chain (e.g. a separate Compose container), its `X-Forwarded-Proto` is
stripped, the provider sees plain HTTP, and login fails with `Cannot send secure cookie over unencrypted
connection` — set `TRUST_PROXY` (e.g. `uniquelocal` or a hop count) or `OIDC_COOKIE_SECURE=false`; a startup
warning names this conflict (see TROUBLESHOOTING.md).

---

## Troubleshooting

### OIDC: "Invalid client" error
- Verify `client_id` is correct
- Check that the client hasn't been deleted
- Ensure `redirect_uri` matches exactly what was registered

### OIDC: PKCE verification failed
- Ensure `code_verifier` matches the original `code_challenge`
- Check that S256 method is used (recommended over "plain")

### OIDC: Login page not loading
- Check that the interaction UID is valid (not expired)
- Verify the OIDC provider is mounted at `/oidc`

### JWT: Token expired
- JWT tokens are stateless; you'll need to re-login when they expire
- Consider implementing a refresh mechanism in your client

## Logout

### JWT Logout (Client-Side Only)
For JWT authentication, no server-side logout is needed:

```javascript
await client.logout();
// Only clears localStorage, no redirect needed
```

### OIDC Logout (Server-Side)

For OIDC authentication, DocPouch implements the standard RP-initiated logout flow at `/oidc/end_session`.
DocPouch serves a custom confirmation page (with a `Cancel` button) and a custom success page (with a
`Return to application` button). After `end_session` finishes, the user is bounced through
`/oidc/logout-redirect`, which clears the residual OIDC cookies (`_session`, `_interaction`, `_interaction_resume`)
and then redirects to the registered `post_logout_redirect_uri`.

```
GET /oidc/end_session?
  post_logout_redirect_uri=https://your-app.example.com/&
  id_token_hint=eyJhbGci...&
  state=xyz
```

**Parameters:**

- `post_logout_redirect_uri`: Where to redirect after logout. **Must be one of the URIs registered in the
  client's `post_logout_redirect_uris`.**
- `id_token_hint`: Optional ID token (for logout confirmation; some providers require it).
- `state`: Optional value that is passed through to the `post_logout_redirect_uri`.

**Response:**

- On success: redirect to `post_logout_redirect_uri` (after `end_session` resolves and the
  `/oidc/logout-redirect` cookie-clearing hop).
- On error: redirect to `post_logout_redirect_uri?error=...` (and `error_description`).

**Example using `docpouch-client` (recommended):**

```javascript
import DbPouchClient from 'docpouch-client';

const client = new DbPouchClient('http://localhost:3030', 3030);
client.setOidcConfig(config);

await client.logout();
// For OIDC: redirects the browser to /oidc/end_session, which destroys the
// server-side session, clears OIDC cookies via /oidc/logout-redirect, and
// returns the user to your post_logout_redirect_uri. The library also
// exposes onLogout() / onOidcLogout() callbacks you can use to react to
// the redirect.
```

**Example building the URL manually (not recommended):**
```javascript
// Get OIDC config
const config = await fetch('/api/oidc-client-config').then(r => r.json());

// Get current ID token (from storage)
const idToken = localStorage.getItem('id_token');

// Redirect to logout
const logoutUrl = `${config.issuer}/end_session?post_logout_redirect_uri=${encodeURIComponent(window.location.origin)}`;
if (idToken) {
    logoutUrl += `&id_token_hint=${idToken}`;
}
window.location.href = logoutUrl;
```

### CORS errors
- Ensure your DocPouch server allows your app's origin in `ALLOWED_ORIGINS`

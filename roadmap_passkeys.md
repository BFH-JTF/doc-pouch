# Roadmap: Passkey support for docPouch logins

> Status: **implemented on the `feature/passkeys` branch** (scenario A, both login
> paths). This document captures the design and the agreed answers to the open
> questions so the work can be reviewed and picked up without re-deriving the
> decisions. It was originally written for an OIDC-only scope and has been
> extended per decision 0.

## Goal

Add WebAuthn-based passkey support to **both** sign-in paths of docPouch:

1. the built-in OpenID Connect login page (`/interaction/:uid`), and
2. the direct JWT login (`POST /users/login`, used by the bundled admin UI).

Users can sign in with a platform authenticator (Touch ID, Windows Hello, a
security key, …) **in addition to** — never instead of — their password. The
bundled admin UI gains self-service passkey enrollment and management.

> Scenario B ("passkeys as a *replacement* for userID/password") was
> explicitly deferred: the recovery/bootstrap surface it opens (passwordless
> accounts, admin-assisted re-enrollment, schema changes) is far-reaching and
> is not started. Nothing in this document removes a password.

## Locked design decisions

0. **Scope:** passkey sign-in works on **both** login paths (OIDC interaction
   and JWT `/users/login`). The originally OIDC-only scope was widened before
   implementation; the shared endpoint layer makes the second path cheap.
1. **Discoverability:** both discoverable (usernameless) and non-discoverable
   (username-then-passkey) credentials are supported. The login UIs call the
   no-body endpoint first; if the named account has no passkeys, the endpoint
   answers `404 NO_PASSKEYS` and the UI falls back to the password form.
2. **Storage:** a **separate `passkeys.db` NeDB collection**, not embedded in
   the user document. Clean queries, easier export/import, lean user records.
3. **First factor:** the **password remains a valid first factor**. A passkey
   is an alternative form factor, **not** a 2FA second factor.
4. **Enrollment UX:** **self-service from the bundled admin UI**
   (Menu → Passkeys), not a login-time enrollment prompt. Logged-in users
   add/rename/delete their own passkeys.
5. **Library:** `@simplewebauthn/server` v14 on the backend,
   `@simplewebauthn/browser` v14 on the clients (bundled by Vite for the UI;
   served same-origin as `/auth/passkey/client.js` for the OIDC login page).
6. **RP ID:** derived from the **hostname of `OIDC_ISSUER`** by default;
   overridable with `OIDC_PASSKEY_RP_ID`, extra origins via
   `OIDC_PASSKEY_ORIGINS`. The feature self-disables with a startup warning
   when no valid RP ID can be derived (a bare IP is not a registrable domain)
   or when `OIDC_PASSKEY_ENABLED=false`.
7. **docpouch-client:** not extended for this feature. The admin UI and the
   login dialog call the new endpoints directly (`fetch` +
   `@simplewebauthn/browser`), so no client-package release is required.
8. **Tests:** the Jest suite ships a **software authenticator**
   (`test/setup/virtualAuthenticator.ts`) that performs real WebAuthn
   ceremonies (ECDSA P-256 signatures, `fmt: 'none'` attestation, hand-rolled
   CBOR) — the server's `@simplewebauthn` verification runs unmocked.

## Architecture

```
                                     ┌───────────────────────────────┐
   ┌──────────────────┐              │        DocPouch server        │
   │  RP (admin UI /  │── /oidc/auth ─▶ oidc-provider                │
   │  external app)   │              │  ├─ /interaction/:uid         │
   └──────────────────┘              │  │   (login page, passkey ✓)  │
                                     │  │                            │
   ┌──────────────────┐              │  ├─ POST /auth/passkey/       │
   │  Vue admin UI    │── /users/login│  │   register/options|verify │ (auth)
   │  (LoginDialog +  │  (passkey ✓) │  ├─ GET/PATCH/DELETE          │
   │  PasskeyManager) │              │  │   /auth/passkey/...        │ (auth)
   └──────────────────┘              │  ├─ POST /auth/passkey/       │
                                     │  │   authn/options|verify     │ (no auth)
                                     │  │                            │
                                     │  NeDB: users, passkeys        │
                                     └───────────────────────────────┘
```

The WebAuthn ceremonies never create a session themselves. A successful
`/auth/passkey/authn/verify` returns a **short-lived signed `loginToken`**
(HMAC over `{accountId, exp}`, keyed with `OIDC_COOKIE_KEY`) that is redeemed:

- by the OIDC login page via a hidden form POST of `__passkey_login` to
  `POST /interaction/:uid`, which funnels through the **same**
  `finishInteractionLogin` tail (grant resolution + `interactionFinished`)
  as the password branch, and
- by the admin UI via `POST /users/login {passkeyLoginToken}`, which issues
  the **same** JWT as the password branch.

Challenges are bound to the issuing browser with an HMAC-signed HttpOnly
cookie (`dp_passkey_challenge`, same trust root as the OIDC cookies), so a
challenge can only be redeemed by the browser that received it and only
within `OIDC_PASSKEY_CHALLENGE_TTL` seconds.

## Implemented changes (file by file)

| File | Change |
|---|---|
| `package.json` | Add `@simplewebauthn/server`, `@simplewebauthn/browser`. Copy the browser UMD bundle to `dist/srv/passkey-client.js` in `build:backend`. |
| `src/srv/PasskeyConfig.ts` | **new** — env resolution (`OIDC_PASSKEY_*`), fail-safe RP ID derivation, HMAC payload sign/verify helpers. |
| `src/srv/PasskeyManager.ts` | **new** — `/auth/passkey/*` endpoints, challenge-cookie handling, loginToken issue/verify. |
| `src/srv/NeDbWrapper.ts` | New `passkeys` collection (+ unique `credentialID` index); CRUD + `importPasskeys`; export/import round-trip; `getUserByName`. |
| `src/srv/NetworkManager.ts` | Route registration; `POST /interaction/:uid` passkey branch + extracted `finishInteractionLogin` tail; login-page template injection (`__PASSKEY_*`); `POST /users/login` passkey branch; `passkeyCount` in `/users/whoami`; passkeys in DB export/import (JSON + ZIP). |
| `src/srv/oidc-login.html` | "Sign in with a passkey" (discoverable) + "use a passkey for a specific account" (non-discoverable); password form preserved as fallback. |
| `src/srv/vue/components/LoginDialog.vue` | Passkey sign-in button on the JWT path (browser-support detection, `404 NO_PASSKEYS` fallback messaging). |
| `src/srv/vue/components/PasskeyManagementDialog.vue` | **new** — self-service enrollment, rename, delete. |
| `src/srv/vue/App.vue` | Menu → Passkeys dialog. |
| `src/types.ts` | `I_PasskeyEntry` / `I_PasskeySummary` (server types; client stays untouched per decision 7). |
| `test/setup/virtualAuthenticator.ts` | **new** — software WebAuthn authenticator for tests. |
| `test/http/passkey.test.ts` | **new** — 17 cases covering enrollment, ownership, both sign-in paths, single-use challenges, counter rollback, tampered tokens, OIDC end-to-end, password regression. |
| `docs/authentication.md`, `README.md`, `.env.example` | Passkey section, config table entries. |

## Security properties

- **Challenge binding:** HMAC-signed HttpOnly cookie, single-use (cleared on
  verify), TTL-bound, keyed with `OIDC_COOKIE_KEY` (fails closed in
  production when that is unset).
- **loginToken:** HMAC-signed, ≤ `OIDC_PASSKEY_LOGIN_TOKEN_TTL` seconds
  (default 120), bound to an accountId; tampering fails the signature check.
  Redeemed only at the two documented endpoints.
- **Ownership:** enrollment and management require an authenticated session;
  list/rename/delete are strictly scoped to the calling user.
- **User binding:** the non-discoverable path requires the named account to
  own the credential; orphaned credentials (deleted user) are refused and
  cleaned up.
- **Cloning:** signature-counter rollback is refused and the stored counter
  stays untouched.
- **No enumeration regression:** unknown usernames on the password path are
  unaffected; the non-discoverable passkey path reveals passkey enrollment
  for a *named* account (accepted trade-off, mirrored by the `NO_PASSKEYS`
  contract that lets UIs fall back cleanly).
- **CSP:** the login page loads `/auth/passkey/client.js` same-origin, which
  the existing `script-src 'self' 'nonce-…'` policy allows.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `OIDC_PASSKEY_ENABLED` | `true` | Master switch; endpoints answer 503 when disabled. |
| `OIDC_PASSKEY_RP_ID` | hostname of `OIDC_ISSUER` | WebAuthn RP ID (registrable domain). |
| `OIDC_PASSKEY_ORIGINS` | — | Extra trusted ceremony origins (comma-separated). |
| `OIDC_PASSKEY_RP_NAME` | `DocPouch` | Name shown in browser dialogs. |
| `OIDC_PASSKEY_CHALLENGE_TTL` | `120` | Challenge cookie lifetime (seconds). |
| `OIDC_PASSKEY_LOGIN_TOKEN_TTL` | `120` | loginToken lifetime (seconds). |
| `OIDC_PASSKEY_USER_VERIFICATION` | `preferred` | `required` \| `preferred` \| `discouraged`. |

## Out of scope (explicit non-goals — scenario B territory)

- Removing or bypassing the password; passwordless accounts.
- 2FA combining password + passkey (parallel first factors only).
- Login-time enrollment prompts for first-time users.
- Admin-managed passkeys (admins can already reset passwords; per-user
  passkey administration would need its own design).
- Attestation parsing beyond `attestationType: 'none'`; enterprise attestation / MDS.

## Known operational notes

- **HTTPS:** browsers only expose WebAuthn in secure contexts (HTTPS, or
  `localhost` for development). Plain-HTTP non-loopback deployments keep the
  password-only login.
- **RP ID stability:** enrolled credentials are bound to the RP ID. Changing
  the public hostname later invalidates existing passkeys (they fail the
  ceremony and users fall back to passwords).
- **Reverse proxies:** if users reach the server under a different origin
  than `OIDC_ISSUER`, add it to `OIDC_PASSKEY_ORIGINS`.
- **Export/import:** passkeys ride along in `scope=all` exports
  (`docpouch-passkeys.json` in ZIP exports) and are re-imported
  (`replace`/`add`/`skip`), so migrations keep enrollments.

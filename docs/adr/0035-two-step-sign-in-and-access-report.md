# ADR 0035: Two-step sign-in for local accounts, and the access report

- Status: Accepted for the build (build plan task P6-05, first part). SAML/OIDC single sign-on, directory sync
  and queue-scoped roles are later parts of P6-05.
- Date: 2026-12-16
- Owner: `services/web-admin` (sign-in, console), migration `111_mfa.sql`
- Builds on: ADR 0003 (service contracts), ADR 0027 (audit log), ADR 0028 (public API keys)

## Context

P6-05's "done when" includes "A second factor is enforced for administrators" and "An access report lists who
can do what". The console signs people in with a password (Argon2id) and keeps a server-side session (Valkey,
cookie for browsers, bearer token for the native apps). An appliance runs on a closed network, so the second
factor must work with no outside service: no SMS, no e-mail, no push provider.

## Decision

### 1. Authenticator-app codes (TOTP) and recovery codes

- RFC 6238 TOTP: HMAC-SHA1, 6 digits, 30-second steps, one step either way accepted. This is what every common
  authenticator app (Microsoft, Google, 1Password and others) reads from an `otpauth://` link or QR code.
  The console draws the QR code itself (`web/src/lib/qr.ts`), so the secret never leaves the appliance.
- Each code works once: `auth_mfa.last_step` keeps the newest step used and `auth_mfa_take_step` refuses any step
  that is not newer (no replay of a code seen over someone's shoulder).
- Ten recovery codes (10 characters from an alphabet without look-alikes) are shown once and stored only as
  SHA-256 hashes; each works once. New ones need a current code.

### 2. Where the secret lives

`auth_mfa` (one row per person) has FORCE RLS. Its `secret` column is granted to nobody but `zen_definer`, the
owner of the `auth_mfa_*` functions; the app role may read only whether a person in its own company has it on.
web-admin computes and checks codes. With `MFA_ENCRYPTION_KEY` (32 bytes, base64 or hex, in
`deploy/compose/secrets/web-admin.env`) secrets are also sealed with AES-256-GCM (`enc1:` prefix). The key is
optional because losing it locks out every enrolled person; without it the database's own access rules protect
the secret.

### 3. Signing in

1. Password as before. A person without the second step gets a session (unchanged).
2. A person with it gets `{ok: false, mfa: "verify", mfa_token}` instead of a session. The token is a pending
   session (same store, 5-minute lifetime) that signs nobody in: the request hook ignores it.
3. `POST /auth/login/mfa` with the token and a code (or a recovery code) creates the real session. A wrong code
   replaces the token and counts; after 5 wrong codes the person starts again with the password. Each wrong code
   is audited (`auth.mfa_failed`). Password attempts stay at 10 a minute per address, so guesses are bounded by
   both limits.
4. The native apps have no pending step: they send `code` (or `recovery_code`) with the password to
   `/auth/token` and get `mfa_required` or `mfa_setup_required` otherwise.

`last_login_at` is now recorded when the session is created, not when the password is accepted.

### 4. Who must use it

- A company setting, `auth_mfa_policy.require_for_admins` (default off), on the "Sign-in and access" page under
  the Audit log. When on, a company administrator without it gets `mfa: "setup"` at sign-in and sets it up as
  part of signing in (QR code, first code, recovery codes); a native app gets `mfa_setup_required` until then.
  People already signed in keep their session until it ends.
- Platform (system) administrators follow the appliance setting `MFA_REQUIRE_PLATFORM_ADMIN=1` (default off).
- Anyone may turn it on for themselves under Account. Turning it off needs the password and a code, and is
  refused while it is required for that person.
- A company administrator (or a platform admin) can reset someone's second step when they lose their phone
  (`auth.mfa_reset` in the audit log). If it is required for them they set it up again at their next sign-in.

The default is off so existing installs, scripts and the phase tests keep signing in unchanged; turning it on is
the customer's choice on the page.

### 5. The access report

`GET /tenants/{tid}/access-report` (and `.csv`) lists, per person: roles, status, two-step sign-in, last sign-in,
extension, queues they answer and supervise, recording playback and deletion rights, and the console capabilities
their roles give; then the company's API keys and their scopes. Each request is audited
(`security.access_report`).

The capabilities come from one table in `routes/access.ts`, each with a probe request that needs exactly that
capability. `server/test/access.test.ts` calls every probe as every role and fails when the table and the routes
disagree, so the report cannot drift from what the system really allows.

## Consequences

- No outside service, no new dependency (Node's crypto; the QR encoder is about 200 lines in the console).
- Losing both the phone and the recovery codes needs an administrator's reset; losing the only administrator's
  phone and codes needs a platform admin (or, on an appliance, the operations runbook).
- Not in this part: SAML and OIDC sign-in (Microsoft Entra ID needs the customer's tenant, so its acceptance is
  external), directory sync, password policy settings beyond the current minimum, session lists, and roles scoped
  to queues (the report states that supervisors see every queue of the company).

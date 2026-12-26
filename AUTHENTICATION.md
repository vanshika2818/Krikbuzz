# Krikbuzz Authentication and Authorization

## Password hashing

New passwords are hashed with bcrypt cost 12. Public signup requires a name, normalized email, and a password of at least 12 characters and at most 72 UTF-8 bytes, which is bcrypt's input limit. Login uses `bcrypt.compare`, so existing bcrypt hashes from the earlier cost-10 flow continue to work. Password hashes are selected only inside authentication code and are never included in API responses or application logs.

Duplicate email addresses are protected by PostgreSQL's unique constraint. A duplicate signup returns HTTP 409, including concurrent requests that reach the unique constraint. Invalid request fields return HTTP 400. Login uses the same safe error message for an unknown account and an incorrect password.

## JWT authentication

The API requires `JWT_SECRET` at startup and rejects secrets shorter than 32 bytes. Tokens use HS256, the `krikbuzz-live` issuer, the `krikbuzz-api` audience, a subject user ID, and a 15-minute expiration. Verification pins the accepted algorithm and checks issuer, audience, signature, and expiration.

The client sends `Authorization: Bearer <token>`. The reusable middleware in `server/auth.js` verifies the token, finds its session, rejects expired or revoked sessions, then reloads the user's current database role. The role is not trusted from a stale token claim. Routes return 401 for missing, invalid, expired, or revoked sessions, and 403 when the current role lacks permission.

Signup always writes the `FAN` role; a `role` field in the request is ignored. Predictions, chat posting, and match Q&A require authentication. `POST /api/matches/:id/simulate` requires the current `ADMIN` role. Match reading, ball history, leaderboard, health, and WebSocket match feed remain public.

## Session storage and logout

The `AuthSession` table stores the opaque session UUID, user ID, expiry, creation time, and optional revocation time. It does not store the raw JWT. `POST /api/auth/logout` sets `revokedAt`; subsequent requests using that token receive 401. `GET /api/auth/me` returns the current safe user profile. The frontend calls it on page load to restore a signed-in session and clears only Krikbuzz's two local-storage keys when a session expires or the user signs out.

The bearer token is kept in browser `localStorage` to preserve the existing token API contract. A successful script injection could read it, so this implementation still depends on preventing XSS. A later cookie-based design would need HttpOnly/SameSite cookies and CSRF protection. There are no refresh tokens; users sign in again after 15 minutes.

Tokens issued before this phase do not contain a server-side session ID, so they are rejected by the new middleware. Existing account records and password hashes are preserved; users sign in once again after deployment.

## Rate limiting

Signup allows 5 attempts per IP per 15 minutes; login allows 10 per IP per 15 minutes. Rate-limited responses use HTTP 429 and `Retry-After`. The current limiter is in-process memory, so limits reset on restart and are not shared between multiple API instances. Add Redis-backed limits before horizontal scaling.

## Admin creation

Public signup cannot create or promote an administrator. Provision an administrator through a trusted local shell with `ADMIN_NAME`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD` set in the environment, then run:

```sh
npm run admin:create
```

Use a new email and a unique password of at least 16 characters. The command hashes the password with bcrypt cost 12 and creates an `ADMIN` row. It refuses to change an account that already exists. It prints no credentials. Keep the variables in the ignored `.env` only for the provisioning operation and remove them afterward; `.env.example` contains placeholders only.

## Security architecture

- The server owns role assignment and permission checks; the browser's cached profile is display state only.
- Existing bcrypt hashes remain usable, while new account hashes use cost 12.
- PostgreSQL uniqueness protects duplicate accounts; session rows provide logout revocation.
- Every protected request reloads the session and current user role, so revoked sessions and role changes take effect immediately.
- API messages avoid revealing whether an email exists during login. Password hashes and credentials are not returned or intentionally logged.
- The additive session migration preserves existing users, matches, and deliveries. It does not reset the database.

## Automated verification

Run:

```sh
npm run test:auth
```

The suite creates a random isolated PostgreSQL schema, deploys the existing migrations there, runs a temporary API instance, checks auth/RBAC/rate limits/password-hash compatibility/WebSocket persistence, and drops only that temporary schema in cleanup. It never runs `migrate reset` and does not use the live application's `public` schema.

## Known limitations

- Rate limits are per process, not distributed.
- Tokens in `localStorage` remain exposed to any successful XSS.
- Sessions expire after 15 minutes and do not support refresh.
- Password changes, account recovery, MFA, and an admin management UI are not implemented.
- Expired session rows are not yet removed by a scheduled cleanup job.
- The authentication test suite requires PostgreSQL privileges to create and drop a temporary schema.

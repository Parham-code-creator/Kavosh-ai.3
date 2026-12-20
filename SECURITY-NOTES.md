# Kavosh AI3 — Security and deployment notes

## Current development branch
- Branch: `next-v2-all-phases`
- Production branch `main` is intentionally unchanged.
- This branch is a work-in-progress integration branch, not yet approved for production deployment.

## Required server environment
- `DATABASE_URL`: Render PostgreSQL internal connection string.
- `EITAA_BOT_TOKEN`: required to validate Eitaa Mini App initData. Eitaa sign-in now fails closed if this is missing or the initData signature/time window is invalid.
- `SESSION_SECRET`: required; generate a random secret of at least 32 characters. It signs HttpOnly session cookies.
- `ADMIN_EITAA_IDS`: comma-separated Eitaa numeric IDs allowed to administer the application. Do not use phone numbers or display names for authorization.
- `CORS_ORIGINS`: comma-separated exact origins allowed to call the API cross-origin. Leave unset if the frontend and API are same-origin.
- `ADMIN_EITAA_IDS`: planned server-side allowlist for administrator identities; do not rely on browser-side `isAdmin` flags.
- Provider credentials (Gemini, image, email/SMS, payment) must be configured only as Render environment variables. Never commit secrets.

## Security work remaining before production
- Issue and verify server-side sessions for all supported login methods.
- Enforce authenticated identity and role checks on private, financial, and administrative routes.
- Replace client-supplied user IDs as authorization evidence.
- Add rate limits and OTP attempt limits.
- Add CSRF/origin protections and restrict CORS.
- Move uploads to durable object storage with validation and size limits.
- Add transactional database tables for accounts, purchases, payments, messages, and media metadata.
- Add automated integration tests and verify payment callbacks with the payment provider.

## Deployment warning
Do not deploy this branch to the production Render service until the remaining security and integration work is complete and tested. Keep `main` as the rollback point.

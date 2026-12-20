# Kavosh AI3 — Security and deployment notes

## Development status
- Development branch: `next-v2-all-phases`.
- Production branch `main` remains unchanged.
- This is an integration branch under test; do not merge or deploy it to the production service yet.

## Runtime
- Node.js 20 or newer is required (Nodemailer 10.x).
- Start command: `npm start`.

## Required Render environment
- `DATABASE_URL`: Render PostgreSQL internal connection string.
- `SESSION_SECRET`: random secret with at least 32 characters; signs HttpOnly session cookies.
- `ADMIN_EITAA_IDS`: comma-separated Eitaa numeric IDs allowed to administer the application.
- `EITAA_BOT_TOKEN` (or supported legacy `EITAA_TOKEN`): validates Eitaa Mini App initData.
- `CORS_ORIGINS`: comma-separated exact origins only when a separate frontend origin needs API access; leave unset for same-origin hosting.
- Provider credentials such as `GEMINI_API_KEY`, `GROQ_API_KEY`, `AI_HORDE_API_KEY`, `HF_TOKEN`, SMTP/SMS credentials, and SEP terminal credentials belong only in Render environment variables. Never commit or share their values.

## Implemented on this branch
- Signed HttpOnly session cookies for password and Eitaa login.
- Password hashing with Node.js scrypt and migration of legacy plaintext passwords at login.
- Client-side cleanup of legacy browser-stored passwords.
- Server-side administrator allowlist; browser flags, usernames, phone numbers, and display names are not authorization. Admin UI roles are refreshed from the signed server session.
- Authentication and per-user identity checks on private account, AI, commerce, classroom, and social API actions.
- Verified-phone OTP required for password-account registration; per-IP throttling for OTP, login, registration, and password-reset attempts.
- Restricted cross-origin access and same-origin API handling.
- PostgreSQL JSONB snapshot persistence for application state, including users, receipts, plans, chats, memory, knowledge, and V2 module data.
- Per-user simulated-market balances and validation of trade inputs.
- Server-enforced plan-based daily message/image quotas, persisted in PostgreSQL; guest AI access is limited to 8 messages and 2 images per IP per UTC day. Per-user/per-IP rate limits also protect AI chat, image generation, web search, and video uploads.
- Image-generation jobs are owner-bound and their ownership mapping is included in PostgreSQL snapshots.
- Optional long-term chat memory is opt-in, shared across new chats, stored in PostgreSQL snapshots, and can be cleared from the chat UI.
- Chat composer model selection routes Gemini and Groq requests to their respective providers.
- Video URLs are restricted to HTTP/HTTPS; bounded MP4/WebM/OGG uploads are stored in PostgreSQL with MIME signature checks, public playback, and owner-checked deletion.
- Social profiles, follower/following relationships, and private direct messages are session-bound and persisted in the PostgreSQL application snapshot.
- Private PDF uploads up to 6 MB are stored in PostgreSQL, validated by PDF signature, downloadable only by the owner (or admin), and deletable by the owner.
- Gemini image-to-image editing accepts validated PNG/JPEG/WebP input up to 8 MB, uses the image quota, and returns a downloadable edited result; `GEMINI_IMAGE_MODEL` can override the default image model.
- SEP checkout now calculates duration discounts and discount codes server-side, supports secure free-plan activation, expires pending orders, retries transient verification failures, prevents duplicate activation, and records purchase history.
- Actual provider connectivity probes for Gemini, Groq, AI Horde, and Hugging Face.
- CI checks for server syntax, inline frontend JavaScript syntax, and production dependency audit.

## Remaining before production
- Replace the single JSONB application snapshot with normalized PostgreSQL tables and transactional operations for accounts, subscriptions, purchases, payments, messages, and media metadata.
- Move larger media and image/audio/file uploads to object storage; the current direct video upload path is limited to 10 MB per file and stores bytes in PostgreSQL.
- Move OTP/rate-limit state to a shared persistent store if multiple instances are used; add general API rate limits and session revocation/rotation.
- Add end-to-end tests for registration, login, Eitaa auth, role boundaries, subscription payment callbacks, file handling, and PostgreSQL restart recovery.
- Verify provider behavior using the actual Render environment and real test credentials; CI syntax checks do not prove external API credentials work.
- Complete feature-level browser testing for chat/model selection, image generation/editing, voice, video, classroom, social feed, shop, and admin workflows.

## Deployment warning
Do not merge or deploy this branch to the production Render service until the remaining work is complete and the integration tests pass. Keep `main` as the rollback point.

- PDF uploads are limited to 6 MB, signature-checked, stored in PostgreSQL, and downloadable only by the owning signed-in account (or an authorized administrator).

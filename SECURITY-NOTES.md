# Kavosh AI3 — Security and deployment notes

## Development status
- Development branch: `next-v2-all-phases`.
- Production branch `main` remains unchanged.
- This is an integration branch under test; do not merge or deploy it to the production service yet.

## Runtime
- Node.js 20 or newer is required (Nodemailer 10.x).
- Start command: `npm start`.

## Required Render environment
- `DATABASE_URL`: Render PostgreSQL **internal** connection string; do not use a local development URL.
- `SESSION_SECRET`: random secret with at least 32 characters; signs HttpOnly session cookies. Generate a new high-entropy value in Render; never paste it into chat or commit it.
- `ADMIN_EITAA_IDS`: comma-separated Eitaa numeric IDs allowed to administer the application.
- `ADMIN_USERNAMES` (optional): comma-separated exact account usernames allowed to administer the application when using password login. Only list accounts you control; phone numbers and display names are never accepted as roles.
- `EITAA_BOT_TOKEN` (or supported legacy `EITAA_TOKEN`): validates Eitaa Mini App initData.
- `CORS_ORIGINS`: comma-separated exact origins only when a separate frontend origin needs API access; leave unset for same-origin hosting.
- `SEP_TERMINAL_ID` (or supported `SEP_TERMINAL`): merchant terminal identifier for SEP checkout; the actual merchant credentials must be provisioned by the payment provider.
- Provider credentials such as `GEMINI_API_KEY`, `GROQ_API_KEY`, `AI_HORDE_API_KEY`, `HF_TOKEN`, SMTP/SMS credentials, and SEP terminal credentials belong only in Render environment variables. Never commit or share their values.

## Implemented on this branch
- Signed HttpOnly session cookies for password and Eitaa login.
- Password hashing with Node.js scrypt and migration of legacy plaintext passwords at login.
- Client-side cleanup of legacy browser-stored passwords.
- Server-side administrator allowlist; browser flags, unlisted usernames, phone numbers, and display names are not authorization. Admin UI roles are refreshed from the signed server session.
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
- Classroom whiteboard and room-chat reads require a signed-in room member; teacher-chat history is scoped to its owner or an authorized administrator.
- Private PDF uploads up to 6 MB are stored in PostgreSQL, validated by PDF signature, downloadable only by the owner (or admin), and deletable by the owner.
- Gemini image-to-image editing accepts validated PNG/JPEG/WebP input up to 8 MB, uses the image quota, and returns a downloadable edited result; `GEMINI_IMAGE_MODEL` can override the default image model.
- Voice input uses browser speech recognition; AI response playback uses the browser speech-synthesis API, so no additional audio API key is required.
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


## Render operational checklist (before switching production traffic)
1. Keep the existing production service and `main` unchanged while validating this branch in a separate Render staging service.
2. Attach a staging PostgreSQL database and set its **internal** `DATABASE_URL`; set a unique `SESSION_SECRET` (32+ random characters); configure `ADMIN_EITAA_IDS` or the controlled `ADMIN_USERNAMES` allowlist; add only the provider credentials needed for the features being tested.
3. Set the Render health check path to `/api/ready`. Unlike `/api/health`, readiness returns HTTP 503 unless session signing and PostgreSQL connectivity/persistence are available.
4. After deploy, confirm `/api/ready` returns `200` and all checks are true, then test registration/login/logout, a second user's access boundaries, chat, PDF upload/download/delete, subscription status, and a PostgreSQL restart/restore using test accounts.
5. Configure and verify automated PostgreSQL backups/PITR in the Render database dashboard according to the database plan. Before schema changes or migration, take a manual backup and verify a restore to a separate database. A green health check is not a backup.
6. Keep the old production service and database intact until a deliberate cutover and rollback window are approved. Never point staging at the production database.

## Current operational limitations
- The application stores most domain data in one JSONB snapshot row. This is a prototype persistence layer, not a normalized transactional schema; simultaneous multi-instance writes and large snapshots need further engineering.
- OTP verification and several rate-limit/lock maps remain process-local and are lost on restart; multi-instance deployments need shared storage.
- The readiness endpoint confirms the configured signing secret and database are available, but does not validate every external AI, mail, SMS, or payment provider.

# Kavosh AI3 — Phase 1 security work

This branch is intentionally isolated from the production/default branch.

## Implemented in this change
- OTP codes now use Node's cryptographically secure random integer generator.
- OTP resend requests are throttled per normalized destination (60 seconds).
- OTP verification is limited to five attempts; the challenge is invalidated after the fifth failed attempt.
- Failed SMS/email delivery now returns HTTP 503 and does not leave a usable OTP challenge behind.
- OTP values are no longer logged in production, even when OTP_EXPOSE_CODE is enabled.
- Eitaa initData is rejected unless its server-side signature validation succeeds. The frontend does not accept unverified client-side Eitaa identity data.
- Removed a legacy phone-number shortcut that could grant administrator UI privileges in the browser. A phone number is now profile data only; administrator access must come from the server-verified administrator session.

## Database foundation
`migrations/001_security_foundation.sql` creates normalized tables for users, sessions, OTP challenges, memory, knowledge documents, purchases, and audit events. It is additive and does not delete or rewrite the existing JSONB snapshot.

## Important remaining work before production rollout
- Integrate the normalized schema with the existing UI's current localStorage-based identity flow.
- Issue and validate secure server-side sessions; never trust a user ID supplied in query/body as identity.
- Add role checks to settings, user sync, receipts, purchase updates, and every admin/owner endpoint.
- Move current JSON files and in-memory stores into PostgreSQL with an idempotent data migration.
- Add persistent, distributed OTP rate limits and cleanup.
- Run end-to-end tests for email/SMS OTP, Eitaa login, admin settings, payments, and existing UI flows.

Do not deploy this branch to the production Render service until the frontend/session integration and end-to-end checks are complete.

## Server-side administrator login
- Removed the two hardcoded administrator passwords from the browser code.
- Added `POST /api/admin/login` and an eight-hour signed HttpOnly/Secure/SameSite=Lax cookie.
- Protected `/api/admin/*`, `POST /api/settings`, `POST /api/purchases/update`, and `/api/owner/requests/today`.
- The admin login fails closed until these Render environment variables are configured:
  - `KAVOSH_ADMIN_USERNAME` (set to `parham` if keeping the current login name)
  - `KAVOSH_ADMIN_PASSWORD` (unique random password, at least 16 characters)
  - `KAVOSH_SESSION_SECRET` (unique random secret, at least 32 characters)
  - `KAVOSH_ADMIN_ROLE` (optional: `owner` or `admin`; defaults to `owner`)

Do not put these secrets in GitHub or send them in chat. Add them only in the Render service's Environment settings. The current cookie is a signed stateless session; the database sessions table is a foundation for a later revocable, persistent session implementation.


## Follow-up hardening — client-side privilege escalation
The legacy `isMasterAdminPhone` check and its browser-side role mutation were removed. This closes a privilege-escalation path where possession/spoofing of a matching phone value could mark a local profile as administrator. This does not replace server-side authorization: normal-user sessions and ownership checks for user/receipt synchronization, memory, knowledge, and purchases remain outstanding.


## Database migration runner
The server now applies `migrations/001_security_foundation.sql` during PostgreSQL startup before marking persistence ready. Applied versions are tracked in `kavosh_schema_migrations`. A PostgreSQL advisory transaction lock serializes migration startup across multiple Render instances, and the schema plus migration record are committed atomically. If the required migration file is missing or SQL application fails while `DATABASE_URL` is configured, startup fails rather than reporting persistence as ready.

This step creates the normalized schema foundation; it does not yet migrate existing JSON-file users/receipts into those tables, issue ordinary-user sessions, or switch the frontend identity flow. Those remain the next implementation tasks. Syntax checks pass, but a live Render/PostgreSQL migration test has not yet been run from this branch.


## Durable OTP implementation
When `DATABASE_URL` is configured, OTP challenges are now stored in `kavosh_otp_challenges` rather than process memory. Only an HMAC digest of the code is stored; the destination is represented by a SHA-256 hash. Verification locks the challenge row, checks expiry and attempt count, increments failed attempts atomically, and consumes a successful or locked challenge. Resend throttling is enforced in PostgreSQL under a per-destination advisory transaction lock, so it works across server instances and survives restarts. Failed delivery consumes the reserved challenge.

The OTP HMAC uses `KAVOSH_OTP_SECRET` when configured, otherwise `KAVOSH_SESSION_SECRET`. The chosen secret must be at least 32 characters and must remain stable; changing it invalidates outstanding OTP challenges. Keep it only in Render Environment, never in source control or chat. For local development without `DATABASE_URL`, the prior in-memory OTP fallback remains.

This change does not yet create a normal-user login session after successful OTP verification; the existing API response remains `{ ok: true, verified: true }` for frontend compatibility. Session issuance and linking the verified destination to a PostgreSQL user account are the next step. Live SMS/email delivery and PostgreSQL runtime behavior still require deployment-side tests.


## Revocable user sessions and account profile sync
Verified OTP and verified Eitaa authentication now create or resolve a PostgreSQL user row and issue a random 256-bit bearer token in the `kavosh_user_session` HttpOnly/Secure/SameSite=Lax cookie. Only the SHA-256 token digest is stored in `kavosh_auth_sessions`; sessions expire after 30 days and can be revoked. `GET /api/auth/me` returns the authenticated session identity and `POST /api/auth/logout` revokes the current session and clears its cookie.

The OTP HMAC uses the stable `KAVOSH_OTP_SECRET` (or `KAVOSH_SESSION_SECRET` fallback), minimum 32 characters. User session issuance requires PostgreSQL to be configured and ready. Eitaa authentication now fails closed if the database session service is unavailable.

`POST /api/users-sync` now requires a valid user session and updates only the authenticated user's username/display name/profile. Client-supplied role, admin flags, subscription tier, plan, expiry, user ID, and deletion flags cannot grant privileges or modify another account. `GET /api/users-sync` is admin-session-only and returns a limited directory projection rather than full legacy records.

Compatibility note: the current frontend still keeps a local display/session object. Its existing profile sync now depends on the HttpOnly session cookie. Ordinary users can no longer download the global user directory; the legacy UI's background directory/plan merge will therefore be unavailable outside the admin session until the frontend is migrated to `/api/auth/me` and user-scoped plan endpoints. Existing legacy JSON user records have not yet been imported into `kavosh_users`. Do not deploy this branch to production until the registration/login, Eitaa, logout, and plan flows are tested end-to-end.


## PostgreSQL receipts and subscription ownership
Migration runner now discovers and applies all ordered `NNN_name.sql` files, recording each version under the existing advisory transaction lock. Migration `002_receipts.sql` creates `kavosh_receipts`, with a mandatory owner FK to `kavosh_users`, an approval status constraint, JSONB compatibility payload, and owner/status indexes.

Receipt reads now require a valid user session; users see only their own receipts, while a valid admin session can review the administrative list. Receipt writes require a user session and always assign ownership from the verified session, never from client-provided user IDs or usernames. Clients cannot set or change approval status, owner, or admin fields. Receipt data is stored in PostgreSQL, not the legacy JSON receipt file.

Subscription activation now requires an admin session and a valid receipt ID. The account receiving the entitlement is resolved from the receipt's database owner, not a username supplied by the browser. User tier and plan expiry are updated transactionally with receipt approval. The user-plan endpoint now returns only the current authenticated user's entitlement.

Compatibility and migration caveats: historical receipt JSON and user/activation JSON have not yet been imported into the new tables. The current frontend's initial receipt pull and push-all calls now require login; unauthenticated guest receipt syncing will return 401. The admin receipt review flow and user plan refresh need full browser tests after deploy. Legacy JSON helper functions remain in the code for other paths but are no longer the source of truth for the protected receipt and plan routes. No production deployment has been performed.


## PostgreSQL purchases and ownership enforcement
The purchase list and create endpoints now require a valid ordinary-user session. The owner is taken exclusively from the verified session; query/body usernames are ignored. Purchase creation accepts only a known server-configured plan ID and derives the price from the server-side plan catalog (stored in IRR in PostgreSQL). Purchase records are persisted in `kavosh_purchases`, and users can list only their own records.

The admin purchase-status endpoint now updates PostgreSQL records and writes an audit event. Manual status changes are restricted to `failed`, `cancelled`, or `refunded`; the `paid` state is reserved for a verified payment-provider callback. This is intentionally fail-closed.

Important remaining payment work: the legacy SEP token/callback flow still uses process-memory pending-payment metadata and has not yet been connected to `kavosh_purchases`. Do not treat the current SEP callback/status endpoints as production-ready. They must be migrated to durable payment intents with a unique server-generated reference, session ownership, exact amount/terminal verification, idempotent callback processing, and transactional entitlement activation before accepting live payments. Legacy purchase JSON/in-memory entries are not imported.

## SEP online payment safety gate
The legacy SEP endpoints accepted the amount and plan identity from the browser, stored pending transactions only in process memory, and did not bind callbacks to a durable purchase row or verify the exact expected amount. Those endpoints now fail closed (HTTP 503; callback returns 503) so they cannot create a misleading or unowned payment result. Purchase records can still be created/listed through the authenticated PostgreSQL purchase APIs, but online checkout is intentionally unavailable until a durable payment-intent migration is implemented with owner binding, unique provider reference, exact amount/terminal checks, idempotent verification, and transactional entitlement activation. This is a deliberate safety gate, not a claim that SEP checkout is complete.


## Legacy JSON data quarantine and staging
Migration `003_legacy_import_staging.sql` creates an isolated staging table for legacy users, receipts, activations and purchase rows. The admin-only `POST /api/admin/legacy-import/stage` endpoint copies available local legacy files and the loaded legacy purchase snapshot into PostgreSQL with deterministic fingerprints, so repeated runs do not duplicate identical records. Sensitive key names (passwords, tokens, OTPs, secrets, credentials and API keys) and legacy role/admin claims are excluded from staged payloads. Staging does not create active accounts, sessions, receipt ownership, purchases or entitlements. `GET /api/admin/legacy-import/summary` reports pending counts. Ownership reconciliation and explicit reviewed linking are a separate future step; no live data was read or migrated by this code-writing operation.


## Reviewed legacy identity and receipt reconciliation
Admin-only `POST /api/admin/legacy-import/link-user` now links a quarantined legacy user row only when its email, phone or Eitaa ID exactly matches exactly one active PostgreSQL account and the supplied target user ID is that same account. Username-only matching is deliberately not accepted. The endpoint never copies legacy role, admin flags, password, tier or plan fields. Admin-only `POST /api/admin/legacy-import/import-receipt` imports a staged receipt only after an explicitly supplied legacy user reference resolves to exactly one previously linked legacy account. Imported receipts are always created as `pending`; legacy approval/payment status is retained only as informational metadata and cannot grant a subscription. Both operations are transactional and audited. Ambiguous, unmatched or conflicting identities are rejected for manual investigation. Legacy activations and purchases remain quarantined; no paid entitlement is inferred from old JSON records.

Admin review support also includes `GET /api/admin/legacy-import/rows?kind=user|receipt|activation|purchase` (paginated, up to 100 rows) and `GET /api/admin/legacy-import/accounts` (active account identifiers) so an administrator can inspect staged records and target account IDs before making an explicit link decision. These endpoints require the admin session. The linking operation compares normalized phone digits and exact email/Eitaa identifiers and rejects zero or multiple matches.


## Account-scoped AI memory, chats, knowledge and files
Migration `004_user_ai_data.sql` adds per-account chat-history and small text-file tables. Memory and knowledge routes now write to their existing PostgreSQL tables. Every endpoint derives ownership from the verified HttpOnly user session; browser-supplied usernames/user IDs are ignored. Chat history is limited to 500 entries and 5 MB per save. Text files are stored durably in PostgreSQL with a 2 MB per-file limit and owner-scoped list/read/delete endpoints. These endpoints require login; legacy username-based chat JSON files and in-memory AI stores are not automatically imported. Binary/object-storage uploads are not implemented by this text-file endpoint.


## Browser integration for account-owned AI data
The browser chat-history loader now starts with the existing local cache, then checks `/api/auth/me` before reading the account-scoped PostgreSQL chat endpoint. On successful server authentication it merges remote and local entries by chat ID and latest update time, retains the merged cache locally, and uploads that merged list to the authenticated account. This is the safe migration path for legacy chat history that exists only in a user's browser localStorage: the server derives the destination account exclusively from the HttpOnly session cookie. The browser never supplies a target user ID.

The knowledge ingest/search UI no longer sends a username or user parameter and now uses same-origin credentials. It displays the server's authentication error if the browser only has a legacy local-only login.

Important limitation: the current username/password login path in the legacy UI does not itself mint a PostgreSQL session. Cloud chat sync and account-scoped knowledge therefore become available only after a server-verified OTP or Eitaa sign-in has established the HttpOnly user session. Local chat history remains available when server authentication is absent or cloud sync fails. No browser end-to-end test has been run yet.


## Secure username/password authentication
Migration `005_password_auth.sql` adds a nullable `password_hash` column. New registrations use PostgreSQL and server-side scrypt hashes with per-password random salts; plaintext passwords are not stored in PostgreSQL or copied into browser user records. Registration and login issue the same 30-day HttpOnly user session used by OTP/Eitaa. Username/phone uniqueness is enforced by PostgreSQL, and IP-based in-memory limits are applied to registration and login.

The standard username/password UI now calls the server registration/login endpoints instead of trusting the browser's local user list. Existing legacy browser accounts are not automatically imported because their passwords exist only in untrusted client storage and the legacy user staging intentionally strips credentials. Existing users should use verified OTP/Eitaa sign-in or register a new server-backed account; a safe account-link/password-reset flow is still needed before legacy accounts can be consolidated. The legacy UID is issued by the server and checked on password login.

Administrator role presentation no longer comes from matching public usernames or local user-list flags; the admin login response includes a trusted server role. API authorization continues to be enforced server-side.


## Verified account recovery and self-service legacy linking
Migration `006_verified_recovery.sql` records the authentication method and verification timestamp on each user session. Password setup/reset and self-service legacy account linking require a session established by OTP or verified Eitaa within the preceding 10 minutes; password-only sessions cannot authorize recovery. The password endpoint stores only a fresh scrypt hash and revokes other active sessions. The legacy-link endpoint links only a uniquely matched staged legacy user row to the currently authenticated account, using exact verified email/phone/Eitaa identity; it never imports legacy passwords, roles, administrator flags, subscription tiers, or entitlements. Ambiguous matches are rejected for manual review.

The browser must first complete OTP/Eitaa sign-in, then call `POST /api/auth/password/set` with the new password, or `POST /api/legacy-account/link` to request self-service legacy linking. Legacy linking requires the legacy staging migration to have been run and data staged by an administrator. This code has syntax/static validation only; live OTP delivery, PostgreSQL migrations, and browser flows still require testing.


### Recovery UI integration
The login modal's phone-recovery panel now sends OTP through the existing server endpoint, verifies it to establish a server-side OTP session, and calls `POST /api/auth/password/set` with the newly chosen password. It no longer reads or displays passwords from the legacy browser `usersDB` cache, nor attempts client-side account impersonation. The same panel exposes `POST /api/legacy-account/link`; this action succeeds only after a recent OTP/Eitaa verification and a unique staged identity match. The UI displays server responses as text, not injected HTML. Static JavaScript syntax checks pass; end-to-end testing with a configured SMS provider and deployed migrations remains required.


## Legacy AI data migration (chats and files)
Migration `007_legacy_ai_staging.sql` expands the quarantine table to include `chat` and `file` records. The existing admin-only `POST /api/admin/legacy-import/stage` now also stages JSON chat files found in `kavosh-chats/` (bounded to 2,000 files and 5 MB per file) and in-memory legacy `v2db.files` entries. These are quarantined and are not automatically attached to any account.

After an administrator has staged the records and linked a legacy user row to an active account using the verified identity workflow, the administrator can import an individual staged chat using `POST /api/admin/legacy-import/import-chat` with `legacyRowId` and `legacyUserRef`, or a text file using `POST /api/admin/legacy-import/import-file`. Both require exactly one linked legacy account reference, enforce existing per-account chat/file size limits, record audit events, and mark imported rows to prevent duplicate imports. Chat imports merge by chat ID and keep the latest updated version, capped at 500 chats / 5 MB. File imports are text-only and capped at 2 MB. No legacy memory records are imported because the previous browser-only localStorage data is not accessible to the server-side staging process. In-memory files are only available if present in the running process when staging is invoked.

The staging and import endpoints are code-complete but have not been run against the production database or real legacy files. Apply migrations through `007` before invoking them; review staged records before importing.


## Social features: authenticated persistence
Migration `008_social_persistence.sql` adds PostgreSQL tables for public-room messages, private direct messages, follows, room presence/boards/chat, and user-owned videos. The social APIs now require a valid account session; sender identity and video ownership are taken from the server session, never from client-supplied usernames. Direct messages are readable only by the two participants, follows are unique and self-follow is rejected, and video listing exposes public videos plus the current user's own private videos. Room presence is stored with a heartbeat timestamp; room chat and board data persist in PostgreSQL. Video URL registration requires HTTPS. The upload endpoint currently creates a pending-upload record only; actual binary video storage/transcoding requires a separate object-storage integration.

API surface: `GET/POST /api/messages` (authenticated public room stream), `GET/POST /api/messages/direct/:userId`, `GET /api/social/following`, `POST/DELETE /api/social/follow/:userId`, authenticated `/api/room/*` endpoints, and authenticated `/api/videos` plus `/api/video`. These APIs have passed static syntax checks only; deploy migration 008 and run browser/API integration tests before enabling on production. Legacy in-memory social messages, room boards/chats, follows, and video metadata are not yet imported into the new tables.


## Phase 5: server-owned economy, subscriptions, quotas and shop
Migration `009_economy_entitlements.sql` adds a server-owned plan catalog, account entitlements, monthly usage events, shop catalog and account-owned shop orders. The migration seeds the initial Free/Premium/Pro plans and the existing extra-message pack; prices are stored in IRR and public plan display values are converted to the legacy toman display convention.

`GET /api/plans` and `GET /api/shop` now read active catalog entries from PostgreSQL. Purchase creation resolves plan IDs and prices from the database, never from browser-submitted price/name fields. Purchase history remains account-scoped. Subscription activation requires an admin session and an owned receipt, resolves a valid active plan from the catalog, revokes prior active entitlements, creates the new entitlement, updates the compatibility profile, approves the receipt and records an audit event in one transaction. `GET /api/user-plan` and `GET /api/usage` derive the effective plan from the active entitlement, falling back to the Free plan.

Usage support includes `POST /api/usage/consume`, which accepts only the caller's own account and a small allowlist of metrics, serializes concurrent consumption per account/metric, and enforces the monthly plan quota in PostgreSQL. This is a metering primitive; it is not yet wired into every AI provider/media generation handler, so it must not be described as complete end-to-end AI quota enforcement until those execution paths are integrated.

Shop purchases now create pending PostgreSQL orders under the authenticated account and snapshot the server-side item price. Users can list only their own orders. Admin-only catalog upsert routes manage plans and shop items; admin order review can approve/reject/cancel pending orders and decrements finite stock transactionally. An approved shop order is an internal fulfilment state, not evidence of an online payment. SEP checkout remains disabled until provider-side payment-intent verification is implemented.

Validation performed: Node syntax compilation for `server.js`, all seven inline scripts in `index.html`, and static checks for migration tables, catalog-based pricing, owner-scoped usage, authenticated shop orders and admin economy routes passed. No live PostgreSQL migration, payment-provider, or browser end-to-end test has been run. The branch and PR remain unmerged and are not deployed.


## Phase 2 follow-through: authenticated AI execution and quota enforcement
The expensive AI endpoints `POST /api/groq` and `POST /api/image` now require a verified account session and consume the caller's monthly chat/image quota before contacting providers. File create/upload routes also consume the authenticated account's file quota. Quota consumption is serialized per account and metric in PostgreSQL, preventing concurrent requests from racing past the configured limit. A request ID can be supplied for idempotent metering.

Added migration `010_audio_quota.sql` and authenticated `POST /api/audio/transcribe`: accepts a bounded base64 audio payload with an allowlist of audio MIME types, caps payload size at 8 MB, calls Gemini transcription and meters the dedicated monthly audio quota. AI chat input now validates message roles, caps the history to 60 messages, limits each string message to 30,000 characters and accepts no more than four top-level images.

Limitations: transcription depends on `GEMINI_API_KEY`; no browser recording UI or text-to-speech endpoint has been added in this step. Usage is charged when the provider request is initiated, so provider-side failures can still consume an allowance. Live provider and PostgreSQL tests remain pending.


## Phase 3 follow-through: video storage, live rooms and social messaging
- Added migration `011_video_storage.sql` with PostgreSQL binary storage columns for bounded video uploads. Authenticated `POST /api/videos/upload` accepts base64 MP4/WebM/MOV payloads up to 18 MB, checks container signatures, consumes the account file quota, and stores the bytes in PostgreSQL. `GET /api/video/content/:id` streams only public videos or the owner's private videos with MIME and nosniff headers.
- Replaced the placeholder unauthenticated RTC metadata endpoint with authenticated LiveKit token issuance. Room join membership is required and tokens are short-lived (10 minutes), with publish/subscribe grants. Configure `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` in Render to enable calls.
- Added room membership checks to board and room-chat access, plus an explicit room-leave endpoint.
- Removed duplicate legacy in-memory video routes that shadowed the durable account-scoped APIs.
- Added migration `012_social_read_receipts.sql`, direct-message inbox with latest-message/unread counts, and a mark-read endpoint.

Limitations: binary videos are stored in PostgreSQL, suitable only for small clips; use object storage/CDN for larger media at scale. LiveKit tokens are issued server-side, but the client UI still needs to connect to the LiveKit SDK and request microphone/camera permissions. No real-time chat transport (WebSocket) is added; persisted room chat is still HTTP polling/client-driven. Live DB migrations and end-to-end media/RTC tests are pending.


### Phase 3 browser integration follow-through
The existing room interface now joins using the authenticated session, refreshes room presence, loads the persisted board, and provides start/stop/leave controls. The start-call flow obtains a server-issued LiveKit token, loads the LiveKit browser SDK, requests camera/microphone permission and renders local/remote tracks. The UI also provides bounded video upload, a public/owner video gallery with inline playback, and an audio-file transcription picker that displays and copies the resulting transcript. Room chat reads now enforce membership as well as writes; the redundant board membership check was removed.

Browser integration requires HTTPS, a working LiveKit service, camera/microphone permission and access to the LiveKit browser SDK CDN. The current room client has basic track rendering, not advanced device selection, reconnect UX, moderation or screen sharing.


## Current administrator bootstrap behavior (supersedes the earlier Render-variable instructions)

Administrator login no longer requires `KAVOSH_ADMIN_USERNAME`, `KAVOSH_ADMIN_PASSWORD`, `KAVOSH_ADMIN_ROLE`, or `KAVOSH_SESSION_SECRET` in Render Environment. On the first startup with PostgreSQL available, the server creates the owner account `parham`, generates a cryptographically random initial password and persistent signing secret, and stores the password as a scrypt hash in PostgreSQL. The initial password is printed once in the Render service logs only when the account is first created; it is not embedded in this public repository and is not printed again. Save it securely. The PostgreSQL `DATABASE_URL` remains required for durable admin sessions and account storage.

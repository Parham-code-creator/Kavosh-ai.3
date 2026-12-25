# Kavosh AI3 — Release validation checklist

This checklist separates offline repository checks from tests that require deployed services.

## Before deployment
- [ ] Confirm GitHub Actions passes on Node.js 18, 20 and 22; this repository currently has no committed package-lock.json, so CI installs from package.json with `npm install`.
- [ ] Run `npm test`; fix every syntax or migration-integrity failure. The CI matrix runs this command on all three supported Node.js versions.
- [ ] Confirm the migration directory contains a contiguous sequence beginning at `001`.
- [ ] Back up PostgreSQL before applying new migrations.
- [ ] Configure the required environment variables in the hosting dashboard; never commit their values.

## Required server configuration
- `DATABASE_URL` — PostgreSQL connection string.
- Administrator credentials and the session-signing secret are generated on first PostgreSQL-backed startup and stored as a password hash plus a persistent server-side secret. No admin credential environment variables are required. The initial password is printed once in the Render service logs; save it securely.
- `GEMINI_API_KEY` — AI and audio transcription provider.
- `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` — real-time room token and media service.
- `EITAA_BOT_TOKEN` — Eitaa bot token; keep it only in the hosting environment, never in browser storage.
- `EITAA_CHAT_ID` — optional default Eitaa destination; an admin may choose a destination in the UI.\n- `SEP_TERMINAL_ID` — merchant terminal assigned by SEP; payment stays disabled until it is issued and the complete server-side verification flow is enabled.

## Live checks after deployment
- [ ] Confirm health and database status endpoints report successful connection.
- [ ] Confirm all migrations 001–019 are recorded in `kavosh_schema_migrations`.
- [ ] Register/login, OTP verification, session refresh and logout.
- [ ] Verify user A cannot read or modify user B's chats, files, receipts, messages or room resources.
- [ ] Verify quota limits and idempotency under concurrent requests.
- [ ] Verify LiveKit token issuance, camera/microphone publishing and remote playback with two real clients.
- [ ] Verify Gemini chat, image and audio transcription with valid provider configuration.
- [ ] Verify video upload, private/public access rules and playback.
- [ ] Verify admin login throttling and every privileged endpoint rejects unauthenticated requests.
- [ ] Redeem `KAVOSH-ETAA-REVIEW-100` from a signed-in Eitaa reviewer account for each paid plan ID; verify the selected plan is granted for 30 days once per account.\n- [ ] Verify expired and three-day-to-expiry subscription notices.\n- [ ] Verify paid checkout is unavailable until SEP terminal configuration and verified callback flow are enabled.\n- [ ] Verify manual bank-transfer/receipt checkout is not offered for paid plans.\n- [ ] Verify Eitaa mini-app accepts only server-verified signed initData before hiding manual login/registration; verify phone collection is not requested.
- [ ] Verify Eitaa BackButton closes active modals/views before exiting the mini-app.


- [ ] Verify image generation request sends the in-scope prompt; test AI Horde and Gemini with valid provider credentials.
- [ ] Verify an owner can publish a news post with and without a PNG/JPEG/WebP image; verify non-admin users receive 401/403.
- [ ] Verify admin announcements target all users and a selected existing username, and persist after restart.
- [ ] Verify chat/image quotas reset daily and video editor allows 5 daily exports on Free, then +5 per paid tier (10–40).
- [ ] Verify plan cards display daily chat, image and video-edit allowances matching migration 019.

## Known release blockers / limitations
- SEP checkout is intentionally disabled; payment is not production-ready until provider verification and callback replay protection are implemented and tested.
- Room chat currently uses HTTP polling/request flows, not a WebSocket transport.
- Video binaries are stored in PostgreSQL for bounded small clips; use object storage/CDN before scaling.
- Offline `npm test` does not connect to PostgreSQL, Render, Gemini, LiveKit, a browser or the payment provider. Passing it is not an end-to-end release approval.
- Legacy data remains quarantined until manually reviewed and safely linked to verified accounts.

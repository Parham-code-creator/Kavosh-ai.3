'use strict';
// Offline release checks: syntax and migration-file integrity only (no live services).
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.resolve(__dirname, '..');
const failures = [];
function check(label, fn) { try { fn(); console.log('PASS', label); } catch (e) { failures.push(label + ': ' + e.message); console.error('FAIL', label, '-', e.message); } }
const serverPath = path.join(root, 'server.js');
const htmlPath = path.join(root, 'index.html');
check('server.js syntax', () => new vm.Script(fs.readFileSync(serverPath, 'utf8'), { filename: 'server.js' }));
check('index.html exists', () => { if (!fs.existsSync(htmlPath)) throw new Error('index.html missing'); });
check('owner admin login also creates account-scoped user session', () => {
  const source=fs.readFileSync(serverPath,'utf8');
  const start=source.indexOf("app.post('/api/admin/login'");
  const end=source.indexOf("app.post('/api/admin/logout'",start);
  const route=source.slice(start,end);
  if(!route.includes('upsertEitaaUser')) throw new Error('owner identity is not mapped to account record');
  if(!route.includes("createUserSession(ownerUser, 'password')")) throw new Error('owner login does not create user session');
  if(!route.includes("kavosh_user_session=")) throw new Error('owner login does not set user session cookie');
});
check('day theme enforces readable warning and error colors', () => {
  const html=fs.readFileSync(htmlPath,'utf8');
  if(!html.includes('body.day-mode [class*="text-yellow-"]')) throw new Error('day-mode warning contrast override missing');
  if(!html.includes('body.day-mode [class*="text-red-"]')) throw new Error('day-mode error contrast override missing');
  if(!html.includes('body.day-mode .msg-ai')) throw new Error('day-mode assistant message contrast override missing');
});

if (fs.existsSync(htmlPath)) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]).filter(s => s.trim());
  check('inline browser scripts (' + scripts.length + ')', () => { if (!scripts.length) throw new Error('no inline scripts found'); scripts.forEach((s, i) => new vm.Script(s, { filename: 'index.html:inline-' + (i + 1) })); });
}
const migrationDir = path.join(root, 'migrations');
if (fs.existsSync(migrationDir)) {
  const files = fs.readdirSync(migrationDir).filter(f => /^\d+.*\.sql$/i.test(f)).sort();
  check('migration numbering and non-empty SQL (' + files.length + ')', () => {
    if (!files.length) throw new Error('no numbered SQL migrations found');
    const runnerPattern = /^\d{3}_[a-z0-9_]+\.sql$/i;
    if (files.some(f => !runnerPattern.test(f))) throw new Error('migration runner filename pattern rejected a migration');
    const serverSource = fs.readFileSync(serverPath, 'utf8');
    if (!serverSource.includes('filter(name => /^\\d{3}_[a-z0-9_]+\\.sql$/i.test(name)')) throw new Error('server migration runner regex is not the expected digit-based pattern');
    const nums = files.map(f => Number((f.match(/^\d+/) || [])[0]));
    if (new Set(nums).size !== nums.length) throw new Error('duplicate migration number');
    if (nums.some((n, i) => n !== i + 1)) throw new Error('migration sequence must be contiguous from 001');
    if (files.some(f => !/^\d{3}_[a-z0-9_]+\.sql$/i.test(f))) throw new Error('migration filename does not match server runner pattern');
    if (files.some(f => !fs.readFileSync(path.join(migrationDir, f), 'utf8').trim())) throw new Error('empty migration file');
    const passwordMigration = fs.readFileSync(path.join(migrationDir, '005_password_auth.sql'), 'utf8');
    const legacyUidMigration = fs.readFileSync(path.join(migrationDir, '013_legacy_uid_lookup_index.sql'), 'utf8');
    if (/CREATE\s+UNIQUE\s+INDEX[^;]*legacy_uid/i.test(passwordMigration)) throw new Error('password migration must not require globally unique legacy UIDs');
    if (!/DROP\s+INDEX\s+IF\s+EXISTS\s+kavosh_users_legacy_uid_unique_idx/i.test(passwordMigration)) throw new Error('password migration must remove the earlier unique legacy UID index');
    if (!/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+kavosh_users_legacy_uid_lookup_idx/i.test(legacyUidMigration)) throw new Error('legacy UID compatibility migration must create a non-unique lookup index');
    if (!/DROP\s+INDEX\s+IF\s+EXISTS\s+kavosh_users_legacy_uid_unique_idx/i.test(legacyUidMigration)) throw new Error('legacy UID compatibility migration must remove the earlier unique index');
    const rateLimitMigration = fs.readFileSync(path.join(migrationDir, '014_auth_rate_limits.sql'), 'utf8');
    const serverRateLimit = fs.readFileSync(serverPath, 'utf8');
    if (!/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+kavosh_auth_rate_limits/i.test(rateLimitMigration)) throw new Error('shared auth rate-limit table is missing');
    if (!/PRIMARY\s+KEY\s*\(\s*bucket\s*,\s*key_hash\s*\)/i.test(rateLimitMigration)) throw new Error('auth rate-limit key must be unique per bucket and hashed key');
    if (!serverRateLimit.includes("createHmac('sha256', secret).update(String(key)).digest('hex')")) throw new Error('auth rate-limit keys must be HMAC-hashed');
    if (!/ON\s+CONFLICT\s*\(bucket,key_hash\)\s+DO\s+UPDATE/i.test(serverRateLimit)) throw new Error('auth rate-limit increments must be atomic across instances');
    if (/new Map\(\)/.test(serverRateLimit.slice(serverRateLimit.indexOf('async function consumeAuthLimit'), serverRateLimit.indexOf('async function hashLocalPassword')))) throw new Error('auth rate limits must not use process-local maps');
    console.log('Migration sequence:', files.join(', '));
  });
} else {
  console.log('SKIP migrations: migrations/ directory not present in this checkout');
}
check('database migration runner is serialized, atomic, and covers the latest security migrations', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const start = source.indexOf('async function runDatabaseMigrations()');
  const end = source.indexOf('async function initializePostgres()', start);
  const runner = source.slice(start, end);
  if (!runner.includes("client.query('BEGIN')") || !runner.includes("client.query('COMMIT')") || !runner.includes("client.query('ROLLBACK')")) throw new Error('migration runner must apply and record migrations in one transaction');
  if (!runner.includes('new Set(migrationNumbers).size !== migrationNumbers.length')) throw new Error('runtime migration runner must reject duplicate migration numbers');
  if (!runner.includes('migrationNumbers.some((number, index) => number !== index + 1)')) throw new Error('runtime migration runner must reject missing migration versions');
  if (!runner.includes('pg_advisory_xact_lock(734921006)')) throw new Error('migration runner must serialize concurrent startup migrations');
  if (!runner.includes("INSERT INTO kavosh_schema_migrations (version) VALUES ($1)")) throw new Error('migration runner must record each migration only after its SQL succeeds');
  if (!runner.includes("await client.query('ROLLBACK').catch")) throw new Error('migration runner must roll back failed migration batches');
  const initialize = source.slice(end, source.indexOf('const ROOT = __dirname;', end));
  if (!initialize.includes('await runDatabaseMigrations()') || !initialize.includes('dbReady = true')) throw new Error('database must not become ready before migrations complete');
  const adminSessions = fs.readFileSync(path.join(migrationDir, '015_admin_sessions.sql'), 'utf8');
  if (!/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+kavosh_admin_sessions/i.test(adminSessions)) throw new Error('admin session migration 015 is missing its table');
  if (!/token_hash\s+TEXT\s+PRIMARY\s+KEY/i.test(adminSessions) || !/revoked_at\s+TIMESTAMPTZ/i.test(adminSessions)) throw new Error('admin sessions must be uniquely keyed and revocable');
  if (!/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+kavosh_admin_sessions_active_idx/i.test(adminSessions)) throw new Error('admin session active lookup index is missing');
  const rateLimits = fs.readFileSync(path.join(migrationDir, '014_auth_rate_limits.sql'), 'utf8');
  if (!/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+kavosh_auth_rate_limits/i.test(rateLimits)) throw new Error('auth rate-limit migration 014 is missing its table');
  if (!runner.includes('migrationSql = migrationSql.replace(') || !runner.includes('BEGIN;') || !runner.includes('COMMIT;')) throw new Error('migration runner must normalize migration-local transaction wrappers');

});

check('password recovery and legacy linking hardening', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const reset = source.slice(source.indexOf("app.post('/api/auth/password/set'"), source.indexOf("app.post('/api/legacy-account/link'"));
  const linkStart = source.indexOf("app.post('/api/legacy-account/link'");
  const linkEnd = source.indexOf("app.post('/api/admin/legacy-import/link-user'", linkStart);
  const link = source.slice(linkStart, linkEnd);
  if (!reset.includes("consumeAuthLimit('password_set', req.auth.userId, 3")) throw new Error('password reset must use shared per-user rate limiting');
  if (!reset.includes("client.query('BEGIN')") || !reset.includes("client.query('COMMIT')") || !reset.includes("client.query('ROLLBACK')")) throw new Error('password update and session rotation must be transactional');
  if (!reset.includes('RETURNING id') || !reset.includes("WHERE user_id=$1 AND revoked_at IS NULL") || !reset.includes("auth_method,verified_at) VALUES ($1,$2,$3,NOW() + INTERVAL '30 days','password',NULL)")) throw new Error('password reset must revoke all old sessions and create a fresh unverified password session');
  if (!reset.includes('setUserSessionCookie(res,freshToken,30*24*60*60)')) throw new Error('password reset must replace the old cookie with the rotated session');
  if (!link.includes("consumeAuthLimit('legacy_self_link', req.auth.userId, 5")) throw new Error('legacy self-link must use shared per-user rate limiting');
  if (!source.includes('verifiedAt > Date.now()')) throw new Error('future-dated identity verification timestamps must be rejected');
  if (source.includes('const passwordResetAttempts = new Map()')) throw new Error('unused process-local password reset map must be removed');
});
check('upload validation precedes quota consumption', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const videoStart = source.indexOf("app.post('/api/videos/upload'");
  const videoEnd = source.indexOf("\n});", videoStart) + 4;
  const video = source.slice(videoStart, videoEnd);
  if (!(video.indexOf('signatureOk') < video.indexOf('consumeUserQuota'))) throw new Error('video bytes and signature must be validated before quota is consumed');
  if (!video.includes('brand===\'qt  \'')) throw new Error('QuickTime must be distinguished from MP4 by its container brand');
  if (!video.includes('Buffer.from(\'1a45dfa3\',\'hex\')')) throw new Error('WebM EBML signature validation is missing');
  for (const route of ["app.post('/api/files/upload'","app.post('/api/files/create'"]) {
    const start = source.indexOf(route), end = source.indexOf("\n});", start) + 4;
    const body = source.slice(start, end);
    if (!(body.indexOf('size>2*1024*1024') < body.indexOf('consumeUserQuota'))) throw new Error(route + ' must reject oversized content before quota consumption');
  }
  const uploadStart = source.indexOf("app.post('/api/files/upload'");
  const uploadEnd = source.indexOf("\n});", uploadStart) + 4;
  if (!source.slice(uploadStart, uploadEnd).includes("['text/plain','text/markdown','text/csv','application/json']")) throw new Error('file upload MIME allowlist is missing');
});
check('file and video storage failures refund only unpersisted quota reservations', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  for (const [route,next] of [
    ["app.post('/api/files/upload'","app.get('/api/files'"],
    ["app.post('/api/files/create'","// ===== همه ماژول‌های هم‌سطح"],
    ["app.post('/api/videos/upload'","app.get('/api/video/content/:id'"]
  ]) {
    const start=source.indexOf(route), end=source.indexOf(next,start+route.length);
    const body=source.slice(start,end);
    if(!body.includes('quotaReserved=true')||!body.includes('persisted=true')||
       !body.includes("refundUserQuotaReservation(req.auth.userId,'file',requestId)"))
      throw new Error(route+' must refund quota if persistence fails');
    if(!body.includes('.duplicate?409:429'))throw new Error(route+' must return 409 for duplicate request IDs');
  }
});
check('video visibility defaults to private and is owner-scoped', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const listStart = source.indexOf("app.get('/api/videos'");
  const listEnd = source.indexOf("app.post('/api/videos'", listStart);
  const list = source.slice(listStart, listEnd);
  const uploadStart = source.indexOf("app.post('/api/videos/upload'");
  const uploadEnd = source.indexOf("\n});", uploadStart) + 4;
  const upload = source.slice(uploadStart, uploadEnd);
  const contentStart = source.indexOf("app.get('/api/video/content/:id'");
  const contentEnd = source.indexOf("app.get('/api/video',", contentStart);
  const content = source.slice(contentStart, contentEnd);
  const externalStart = source.indexOf("app.post('/api/videos'");
  const externalEnd = source.indexOf("app.post('/api/videos/upload'", externalStart);
  const external = source.slice(externalStart, externalEnd);
  if (!list.includes('v.visibility') || !list.includes("v.visibility='public' OR v.owner_id=$1")) throw new Error('video listing must expose visibility and restrict private rows to their owner');
  if (!upload.includes("body.visibility==='public'?'public':'private'")) throw new Error('video upload must default to private unless public visibility is explicitly selected');
  if (!upload.includes("VALUES($1,$2,$3,'','ready',$7,$4,$5,$6)")) throw new Error('video upload must persist the validated visibility choice');
  if (!content.includes("visibility='public' OR owner_id=$2")) throw new Error('video content must remain owner-scoped when private');
  if (!external.includes("'ready','private'")) throw new Error('external video records must default to private');
});
check('chat image payloads are bounded and signature-checked before quota', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const start = source.indexOf("app.post('/api/groq'");
  const end = source.indexOf("// ==================== درگاه SEP", start);
  const route = source.slice(start, end);
  const quota = route.indexOf('consumeUserQuota');
  for (const token of ['imageInputs.length>4','8*1024*1024','16*1024*1024','image/jpeg','image/png','image/webp','image/gif','validSignature','bytes.toString(\'base64\')!==data']) {
    if (!route.includes(token)) throw new Error('chat image validation missing: ' + token);
  }
  if (!(route.indexOf('validSignature') < quota) || !(route.indexOf('totalImageBytes>16*1024*1024') < quota)) throw new Error('image validation must run before quota consumption');
});
check('audio uploads validate size, canonical base64 and container signatures before quota', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const start = source.indexOf("app.post('/api/audio/transcribe'");
  const end = source.indexOf("\n});", start) + 4;
  const route = source.slice(start, end);
  const quota = route.indexOf('consumeUserQuota');
  for (const token of ['buffer.length>8*1024*1024','buffer.toString(\'base64\')!==data','isWebm','isWav','isMp4','isOgg','isFlac','isMp3','signatureOk']) {
    if (!route.includes(token)) throw new Error('audio upload validation missing: ' + token);
  }
  if (!(route.indexOf('signatureOk') < quota) || !(route.indexOf('buffer.length>8*1024*1024') < quota)) throw new Error('audio bytes and signature must be validated before quota consumption');
  if (!route.includes('data.length>Math.ceil(8*1024*1024/3)*4+4')) throw new Error('audio encoded payload must be bounded before decoding');
});
check('admin sessions are database-backed and revoked on logout', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const readerStart = source.indexOf('async function readAdminSession(req)');
  const readerEnd = source.indexOf('async function requireAdminSession', readerStart);
  const reader = source.slice(readerStart, readerEnd);
  const loginStart = source.indexOf("app.post('/api/admin/login'");
  const loginEnd = source.indexOf("app.post('/api/admin/logout'", loginStart);
  const login = source.slice(loginStart, loginEnd);
  const logoutStart = source.indexOf("app.post('/api/admin/logout'");
  const logoutEnd = source.indexOf("app.use('/api/admin'", logoutStart);
  const logout = source.slice(logoutStart, logoutEnd);
  if (!reader.includes('FROM kavosh_admin_sessions') || !reader.includes('revoked_at IS NULL') || !reader.includes('expires_at>NOW()')) throw new Error('admin session verification must require an active database session');
  if (!login.includes('INSERT INTO kavosh_admin_sessions')) throw new Error('admin login must persist a hashed session token');
  if (!logout.includes('UPDATE kavosh_admin_sessions SET revoked_at=NOW()')) throw new Error('admin logout must revoke the database session');
  if (!reader.includes("createHash('sha256').update(token).digest('hex')")) throw new Error('admin session tokens must be stored as SHA-256 hashes');
});
check('user logout fails closed when database revocation is unavailable', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const start = source.indexOf("app.post('/api/auth/logout'");
  const end = source.indexOf("\n});", start) + 4;
  const route = source.slice(start, end);
  const unavailable = route.indexOf('if(token && (!pgPool || !dbReady))');
  const revoke = route.indexOf('UPDATE kavosh_auth_sessions SET revoked_at=NOW()');
  const clearCookie = route.indexOf('Set-Cookie');
  if (unavailable < 0 || revoke < 0 || clearCookie < 0 || unavailable > revoke || unavailable > clearCookie) throw new Error('user logout must not report success or clear cookie before DB revocation is possible');
});
check('admin logout fails closed when database revocation is unavailable', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const start = source.indexOf("app.post('/api/admin/logout'");
  const end = source.indexOf("app.use('/api/admin'", start);
  const route = source.slice(start, end);
  const unavailable = route.indexOf("if(token&&(!pgPool||!dbReady))");
  const revoke = route.indexOf("UPDATE kavosh_admin_sessions SET revoked_at=NOW()");
  const clearCookie = route.indexOf("Set-Cookie");
  if (unavailable < 0 || revoke < 0 || clearCookie < 0 || unavailable > revoke || unavailable > clearCookie) throw new Error('admin logout must not report success or clear the cookie before database revocation is possible');
});
check('admin session cookie parsing and claim validation', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const start = source.indexOf('async function readAdminSession(req)');
  const end = source.indexOf('async function requireAdminSession', start);
  const reader = source.slice(start, end);
  const cookieStart = source.indexOf('function readCookieValue(req, name)');
  const cookieEnd = source.indexOf('function hashUserSessionToken', cookieStart);
  const cookieReader = source.slice(cookieStart, cookieEnd);
  if (!cookieReader.includes('try { return decodeURIComponent(') || !cookieReader.includes("catch (_) { return ''; }")) throw new Error('admin cookie decoding must be protected by the fail-closed parser');
  if (!reader.includes('token.length>2048')) throw new Error('admin session token length must be bounded');
  if (!reader.includes('payload.sub!==configuredUser')) throw new Error('admin session must be bound to the currently configured username');
  if (!reader.includes('Number.isSafeInteger(payload.exp)') || !reader.includes('payload.exp<=Date.now()')) throw new Error('admin session expiry must be a valid future integer timestamp');
  if (!reader.includes('payload.role!==configuredRole')) throw new Error('admin session role must match the configured role');
});
check('chat and image request validation precedes quota reservation', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const chatStart = source.indexOf("app.post('/api/groq'");
  const chatEnd = source.indexOf("app.post('/api/audio/transcribe'", chatStart);
  const chat = source.slice(chatStart, chatEnd);
  if (!(chat.indexOf('if (!apiKey)') < chat.indexOf('consumeUserQuota'))) throw new Error('chat must verify provider configuration before reserving quota');
  if (!(chat.indexOf('if(!messages.length)') < chat.indexOf('consumeUserQuota'))) throw new Error('chat must validate messages before reserving quota');
  if (!(chat.indexOf('message.content.length>30000') < chat.indexOf('consumeUserQuota'))) throw new Error('chat must reject oversized message text before reserving quota');
  const imageStart = source.indexOf("app.post('/api/image'");
  const imageEnd = source.indexOf("app.get('/api/image", imageStart);
  const image = source.slice(imageStart, imageEnd);
  if (!(image.indexOf('if (!cleanPrompt)') < image.indexOf('consumeUserQuota'))) throw new Error('image must validate prompt before reserving quota');
  if (!(image.indexOf('if ((!hordeKey') < image.indexOf('consumeUserQuota'))) throw new Error('image must verify provider configuration before reserving quota');
});
check('chat quota is refunded after explicit Gemini provider failure', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const refundStart = source.indexOf('async function refundUserQuotaReservation');
  const meterStart = source.indexOf('async function consumeUserQuota');
  const chatStart = source.indexOf("app.post('/api/groq'");
  const chatEnd = source.indexOf("// ==================== درگاه SEP", chatStart);
  const refund = source.slice(refundStart, meterStart);
  const chat = source.slice(chatStart, chatEnd);
  if (!refund.includes('pg_advisory_xact_lock') || !refund.includes('DELETE FROM kavosh_usage_events') || !refund.includes('idempotency_key=$3')) throw new Error('quota refund must remove only the matching reservation under the same advisory lock');
  if (!chat.includes('let providerResponded = false') || !chat.includes('providerResponded = true')) throw new Error('chat must distinguish explicit provider responses from ambiguous network failures');
  if (!chat.includes("if(providerResponded) await refundUserQuotaReservation(req.auth.userId,'chat',requestId)")) throw new Error('chat must refund its reservation after explicit provider failures');
});
check('usage idempotency keys reject invalid and overlong values without truncation', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const start = source.indexOf('function normalizeUsageRequestId');
  const end = source.indexOf('async function refundUserQuotaReservation', start);
  const helper = source.slice(start, end);
  if (!helper.includes("if(typeof value!=='string') return null")) throw new Error('usage request IDs must be strings');
  if (!helper.includes('normalized.length>1000000')) throw new Error('usage request IDs must be bounded to 1,000,000 characters');
  if (!helper.includes('return normalized')) throw new Error('valid usage request IDs must not be truncated');
  if (!helper.includes('randomUUID()')) throw new Error('missing usage request IDs must receive a server-generated UUID');
  for (const route of ["app.post('/api/groq'","app.post('/api/audio/transcribe'","app.post('/api/image'","app.post('/api/usage/consume'","app.post('/api/files/create'","app.post('/api/videos/upload'"]) {
    const routeStart = source.indexOf(route);
    const routeEnd = source.indexOf("app.", routeStart + route.length);
    const body = source.slice(routeStart, routeEnd < 0 ? undefined : routeEnd);
    if (!body.includes('normalizeUsageRequestId(') || !body.includes('شناسه درخواست معتبر نیست')) throw new Error(route + ' must validate its idempotency key before metering');
  }
});
check('quota idempotency rejects duplicate work before repeating operations', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const meterStart = source.indexOf('async function consumeUserQuota');
  const meterEnd = source.indexOf("app.post('/api/groq'", meterStart);
  const meter = source.slice(meterStart, meterEnd);
  if (!meter.includes('pg_advisory_xact_lock') || !meter.includes('duplicate:false') || !meter.includes('return {ok:false,duplicate:true')) throw new Error('quota duplicates must be serialized and rejected');
  for (const route of ["app.post('/api/groq'","app.post('/api/audio/transcribe'","app.post('/api/image'","app.post('/api/usage/consume'","app.post('/api/files/create'","app.post('/api/videos/upload'"]) {
    const start=source.indexOf(route), next=source.indexOf("app.",start+route.length);
    const body=source.slice(start,next<0?undefined:next);
    if(!body.includes('.duplicate?409:429')) throw new Error(route+' must reject duplicate requests with HTTP 409');
  }
});
check('shared admin login throttling and unified quota metering', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const adminStart = source.indexOf("app.post('/api/admin/login'");
  const adminEnd = source.indexOf("app.post('/api/admin/logout'", adminStart);
  const admin = source.slice(adminStart, adminEnd);
  const usageStart = source.indexOf("app.post('/api/usage/consume'");
  const usageEnd = source.indexOf("\n});", usageStart) + 4;
  const usage = source.slice(usageStart, usageEnd);
  const meterStart = source.indexOf('async function consumeUserQuota');
  const meterEnd = source.indexOf("app.post('/api/groq'", meterStart);
  const meter = source.slice(meterStart, meterEnd);
  if (!admin.includes("consumeAuthLimit('admin_login',ip,10,15*60*1000)")) throw new Error('admin login must use shared database-backed rate limits');
  if (source.includes('const adminLoginAttempts = new Map()')) throw new Error('admin login must not use process-local rate limits');
  if (!usage.includes('consumeUserQuota(req.auth.userId,metric,quantity,idempotencyKey)')) throw new Error('public usage endpoint must use the shared quota ledger');
  if (!usage.includes('Number.isSafeInteger(quantity)')) throw new Error('usage quantity must be an exact safe integer');
  if (!meter.includes('pg_advisory_xact_lock') || !meter.includes('duplicate:true') || !meter.includes('remaining:Math.max(0,limit-used)') || !meter.includes('duplicate:false')) throw new Error('shared quota meter must serialize usage and return current usage on duplicate requests');
});
check('image job polling requires an authenticated session and validates Horde job identifiers', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const start = source.indexOf("app.get('/api/image/job/:id'");
  const end = source.indexOf("\n});", start) + 4;
  const route = source.slice(start, end);
  if (!source.slice(start, start + 100).includes(', requireUserSession,')) throw new Error('image job polling must require a user session');
  if (!route.includes("id.match(/^horde_([A-Za-z0-9_-]{8,2048})\\.([A-Za-z0-9_-]{40,64})$/)")) throw new Error('image job IDs must use the bounded signed Horde token format');
  if (!route.includes("createHmac('sha256', jobSecret).update(tokenMatch[1]).digest('base64url')") ||
      !route.includes("safeEqualText(expectedSignature, tokenMatch[2])") ||
      !route.includes("String(jobPayload.u || '') !== String(req.auth.userId)") ||
      !route.includes("String(jobPayload.h || '')"))
    throw new Error('image job IDs must verify their signature and bind the Horde job to the authenticated user');
  if (!route.includes('if (!stRes.ok)') || !route.includes('if (!st2.ok)')) throw new Error('Horde polling must handle upstream HTTP failures');
  if (!route.includes('encodeURIComponent(hordeId)')) throw new Error('Horde job IDs must be URL encoded');
});

check('Eitaa credentials stay server-side and sends are rate-limited', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const start = source.indexOf("app.post('/api/eitaa'");
  const end = source.indexOf("\n});", start) + 4;
  const route = source.slice(start, end);
  if (!route.includes("process.env.EITAA_BOT_TOKEN") || route.includes("body.token"))
    throw new Error('Eitaa bot token must come only from server environment');
  if (!route.includes("consumeAuthLimit('eitaa_send', adminKey, 1000000, 10 * 1000)") ||
      !route.includes("req.adminSession && req.adminSession.sub"))
    throw new Error('Eitaa sends must have a shared per-admin rate limit');
  const browser = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  if (browser.includes("JSON.stringify({ token, chatId })") || browser.includes("token: cfg.token"))
    throw new Error('Eitaa bot token must not be stored or sent from browser code');
});
const required = ['DATABASE_URL','GEMINI_API_KEY','LIVEKIT_URL','LIVEKIT_API_KEY','LIVEKIT_API_SECRET'];
const missing = required.filter(k => !process.env[k]);
console.log(missing.length ? 'CONFIG WARN missing env names: ' + missing.join(', ') : 'PASS deployment env names present');

check('Eitaa back button closes the active in-app view before leaving the mini-app', () => {
  const browser = fs.readFileSync(htmlPath, 'utf8');
  if (!browser.includes('wa.__kavoshBackButtonBound') ||
      !browser.includes("['plans-modal', 'closePlansModal']") ||
      !browser.includes("['library-view', 'closeLibraryView']") ||
      !browser.includes("window.goBack()"))
    throw new Error('Eitaa back button must navigate the app view stack before closing the mini-app');
});
check('paid checkout never falls back to manual receipt mode', () => {
  const browser = fs.readFileSync(htmlPath, 'utf8');
  const start = browser.indexOf('function setPayMode(mode)');
  const end = browser.indexOf('function selectPlan(', start);
  const paymentMode = browser.slice(start, end);
  if (!paymentMode.includes("currentPayMode = 'sep'") ||
      !paymentMode.includes("پرداخت دستی و ارسال رسید مجاز نیست"))
    throw new Error('manual receipt mode must remain blocked');
  if (browser.includes('درگاه پرداخت در دسترس نیست — از «ارسال رسید» استفاده کنید'))
    throw new Error('payment failure must not direct reviewers to manual receipt payment');
});
check('Eitaa coupon supports all seven UI paid plan identifiers', () => {
  const browser = fs.readFileSync(htmlPath, 'utf8');
  const migration = fs.readFileSync(path.join(migrationDir, '018_eitaa_coupon_all_paid_plans.sql'), 'utf8');
  for (const id of ['premium','pro','pro_premium','pro_max','advanced','professional','ultra']) {
    if (!browser.includes("planId: '" + id + "'") && !browser.includes("planId:'" + id + "'"))
      throw new Error('UI plan id missing: ' + id);
    if (id !== 'premium' && id !== 'pro' && !migration.includes("'" + id + "'"))
      throw new Error('paid plan catalog migration missing: ' + id);
  }
  if (!migration.includes('ALTER COLUMN plan_id DROP NOT NULL') || !migration.includes('SET plan_id = NULL'))
    throw new Error('review coupon must not be restricted to one paid plan');
});
check('light theme includes readable dark text shades', () => {
  const browser = fs.readFileSync(htmlPath, 'utf8');
  for (const shade of ['text-slate-600','text-slate-700','text-slate-800']) {
    if (!browser.includes('body.day-mode .' + shade))
      throw new Error('light theme contrast override missing for ' + shade);
  }
});



check('OpenAI image provider is server-side, enabled in health, and falls back safely', () => {
  const source=fs.readFileSync(serverPath,'utf8');
  if(!source.includes("process.env.OPENAI_API_KEY")||
     !source.includes("process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2.6-flare'")||
     !source.includes("https://api.openai.com/v1/images/generations")||
     !source.includes("openai: !!(process.env.OPENAI_API_KEY")||
     !source.includes("provider: 'openai:gpt-image-2.6-flare'")||
     !source.includes("OPENAI_API_KEY یا GEMINI_API_KEY")) {
    throw new Error('OpenAI image provider integration is incomplete');
  }
  if(source.includes('OPENAI_API_KEY = \'')||source.includes('sk-proj-'))throw new Error('API key must never be hardcoded');
});

check('OpenAI Responses API is preferred for chat and vision with safe Gemini fallback', () => {
  const source=fs.readFileSync(serverPath,'utf8');
  const start=source.indexOf("app.post('/api/groq'");
  const end=source.indexOf("\napp.",start+10);
  const route=source.slice(start,end<0?undefined:end);
  for(const token of [
    'process.env.OPENAI_API_KEY',
    "https://api.openai.com/v1/responses",
    "process.env.OPENAI_CHAT_MODEL || 'gpt-6.3-astra'",
    "'Authorization': 'Bearer ' + openaiKey",
    "type: 'input_image'",
    "falling back to Gemini",
    "choices: [{ message: { role: 'assistant', content: answer } }]"
  ]) if(!route.includes(token)) throw new Error('OpenAI chat integration missing '+token);
  if(source.includes('OPENAI_API_KEY = \'')||source.includes('sk-proj-')) throw new Error('OpenAI chat key must never be hardcoded');
});
check('chat handles 401 session errors and defines a clipboard fallback', () => {
  const html=fs.readFileSync(htmlPath,'utf8');
  const start=html.indexOf('async function sendMessage()');
  const end=html.indexOf('function ',start+40);
  const route=html.slice(start,end<0?undefined:end);
  if(!route.includes('credentials: \'same-origin\'')) throw new Error('chat request does not explicitly send same-origin cookies');
  if(!route.includes('res.status === 401')) throw new Error('chat 401 session error is not handled separately');
  if(!html.includes('async function copyText(encodedText)')) throw new Error('message copy handler is missing');
  if(!html.includes('document.execCommand(\'copy\')')) throw new Error('clipboard fallback for embedded browsers is missing');
});
check('chat client sends required requestId and uses provider-neutral error text', () => {
  const html=fs.readFileSync(htmlPath,'utf8');
  const start=html.indexOf('fetch("/api/groq"');
  const end=html.indexOf('const data = await res.json()',start);
  const route=html.slice(start,end<0?undefined:end);
  if(!route.includes('requestId:')) throw new Error('chat requestId is not sent by browser');
  if(!route.includes('window.crypto.randomUUID')) throw new Error('chat request ID generator is missing');
  if(route.includes('Please check GEMINI_API_KEY') || route.includes('کلید GEMINI_API_KEY را در Render')) throw new Error('chat error still incorrectly blames Gemini key');
});
check('OpenAI chat does not require Gemini key before trying OpenAI', () => {
  const source=fs.readFileSync(serverPath,'utf8');
  const start=source.indexOf("app.post('/api/groq'");
  const end=source.indexOf("\napp.",start+10);
  const route=source.slice(start,end<0?undefined:end);
  const openai=route.indexOf('const openaiKey = process.env.OPENAI_API_KEY');
  const geminiGuard=route.indexOf('GEMINI_API_KEY is not set');
  if(openai<0) throw new Error('OpenAI chat provider is missing');
  if(geminiGuard>=0 && geminiGuard<openai) throw new Error('Gemini key blocks OpenAI provider');
  if(!route.includes('OpenAI در دسترس نبود و GEMINI_API_KEY نیز')) throw new Error('Missing clear fallback error when neither provider is configured');
});
check('image generation sends the defined prompt and has no undefined safePrompt reference', () => {
  const browser=fs.readFileSync(htmlPath,'utf8');
  const start=browser.indexOf('async function fetchGeneratedImageUrl');
  const end=browser.indexOf('function setProcessingState',start);
  const fn=browser.slice(start,end);
  if(fn.includes('safePrompt')||!fn.includes('JSON.stringify({ prompt: prompt, width: size, height: size })'))
    throw new Error('image request must send the in-scope prompt variable');
});
check('admin can publish announcements and image-backed news only through owner session', () => {
  const source=fs.readFileSync(serverPath,'utf8');
  const browser=fs.readFileSync(htmlPath,'utf8');
  if(!source.includes("app.post('/api/admin/notifications', requireOwnerSession")||
     !source.includes("app.post('/api/admin/news', requireOwnerSession")||
     !source.includes('INSERT INTO kavosh_admin_news')||
     !browser.includes("fetch('/api/admin/notifications'")||
     !browser.includes("fetch('/api/admin/news'")) throw new Error('admin publishing must use owner-protected endpoints');
  const migration=fs.readFileSync(path.join(migrationDir,'019_admin_news_daily_video_quotas.sql'),'utf8');
  if(!migration.includes('CREATE TABLE IF NOT EXISTS kavosh_admin_news'))throw new Error('admin news table migration missing');
});
check('daily video edit quota increases by five from free through paid plans', () => {
  const migration=fs.readFileSync(path.join(migrationDir,'019_admin_news_daily_video_quotas.sql'),'utf8');
  const browser=fs.readFileSync(htmlPath,'utf8');
  const videoEditor=fs.readFileSync(path.join(root,'public','kavosh-new-tools.js'),'utf8');
  for(const [id,count] of [['free',5],['premium',10],['pro',15],['pro_premium',20],['pro_max',25],['advanced',30],['professional',35],['ultra',40]]) {
    const row=migration.match(new RegExp("\\('"+id+"'[^\\n]*"));
    if(!row||!row[0].includes('"video_edit":'+count))throw new Error('daily video edit quota mismatch for '+id);
  }
  if(!videoEditor.includes("metric:'video_edit'")||!browser.includes('p.videoEdit'))throw new Error('video editor must meter usage and plan cards must display it');
  if(!sourceHasDailyQuotaWindow())throw new Error('daily video edit window is missing');
  function sourceHasDailyQuotaWindow(){return fs.readFileSync(serverPath,'utf8').includes("date_trunc('day',NOW())");}
});

if (failures.length) { console.error('\n' + failures.join('\n')); process.exitCode = 1; }
else console.log('\nOffline checks passed. Live DB/provider/browser tests are not performed by this script.');

check('audio quota refunds explicit provider failures but not ambiguous network errors', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const start = source.indexOf("app.post('/api/audio/transcribe'");
  const end = source.indexOf("\n});", start) + 4;
  const route = source.slice(start, end);
  if (!route.includes('let requestId=null, quotaReserved=false, providerResponded=false')) throw new Error('audio route must track its reservation and explicit provider response');
  if (!(route.indexOf('quotaReserved=true') < route.indexOf('const response=await fetch'))) throw new Error('audio route must mark quota reservation before provider call');
  if (!(route.indexOf('providerResponded=true') < route.indexOf('if(!response.ok)'))) throw new Error('audio route must distinguish HTTP responses from network failures');
  if (!route.includes("refundUserQuotaReservation(req.auth.userId,'audio',requestId)")) throw new Error('audio route must refund explicit provider failures and empty transcripts');
});
check('image quota refunds explicit provider failures only when no provider succeeds or job remains pending', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const start = source.indexOf("app.post('/api/image'");
  const end = source.indexOf("\n});", start) + 4;
  const route = source.slice(start, end);
  if (!route.includes('let requestId=null, quotaReserved=false, providerResponded=false')) throw new Error('image route must track its reservation and explicit provider responses');
  if (!route.includes('providerResponded=true')) throw new Error('image route must track provider responses');
  if (!route.includes("refundUserQuotaReservation(req.auth.userId,'image',requestId)")) throw new Error('image route must refund explicit failures');
  const refundAt=route.indexOf("if(quotaReserved&&providerResponded){await refundUserQuotaReservation");
  if (refundAt < 0 || route.lastIndexOf("return res.status(500).json({") < refundAt) throw new Error('image route must refund only after all providers fail');
});

check('social write endpoints use shared database-backed rate limits', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const limits = [
    ["app.post('/api/messages/direct/:userId'", "social_direct_message", 1000000],
    ["app.post('/api/social/follow/:userId'", "social_follow", 1000000],
    ["app.post('/api/room/board'", "room_board_write", 1000000],
    ["app.post('/api/room/chat'", "room_chat_message", 1000000],
    ["app.post('/api/videos'", "video_link_create", 1000000]
  ];
  for (const [route, bucket, maximum] of limits) {
    const start = source.indexOf(route);
    const end = source.indexOf("\n});", start) + 4;
    const body = source.slice(start, end);
    const window = '10*1000';
    if (!body.includes("consumeAuthLimit('" + bucket + "',req.auth.userId," + maximum + "," + window + ")")) throw new Error(route + ' must have a shared per-user write limit');
    if (!body.includes("return res.status(429)")) throw new Error(route + ' must reject over-limit writes');
  }
});
check('generated image provider outputs are signature-checked and size-bounded', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const start = source.indexOf("app.post('/api/image'");
  const end = source.indexOf("\n});", start) + 4;
  const route = source.slice(start, end);
  if (!route.includes('buffer.length>12*1024*1024')) throw new Error('generated image output must be capped at 12 MB');
  if (!route.includes("Buffer.from('89504e470d0a1a0a','hex')") || !route.includes("buffer[0]===0xff")) throw new Error('PNG and JPEG output signatures must be checked');
  if (!route.includes('contentLength>12*1024*1024')) throw new Error('HF response content length must be bounded before buffering');
  if (!route.includes('imageBytes.toString(\'base64\')!==b64')) throw new Error('Gemini image base64 must be canonical');
  if (!route.includes('encodeURIComponent(geminiKey)')) throw new Error('Gemini API key must be URL-encoded');
});

check('Eitaa reviewer coupon is server-authoritative, one-time per account, and capped', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const migration = fs.readFileSync(path.join(migrationDir, '017_review_coupons.sql'), 'utf8');
  if (!/CREATE TABLE IF NOT EXISTS kavosh_review_coupons/i.test(migration) ||
      !/CREATE TABLE IF NOT EXISTS kavosh_review_coupon_redemptions/i.test(migration) ||
      !/PRIMARY KEY \(code, user_id\)/i.test(migration) ||
      !/KAVOSH-ETAA-REVIEW-100/.test(migration)) throw new Error('review coupon schema or seed is missing');
  const start = source.indexOf("app.post('/api/review-coupon/redeem'");
  const end = source.indexOf("app.get('/api/user-plan'", start);
  const route = source.slice(start, end);
  for (const token of ['FOR UPDATE','max_redemptions','kavosh_review_coupon_redemptions','consumeAuthLimit']) {
    if (!route.includes(token)) throw new Error('coupon redemption is missing ' + token);
  }
  if (!route.includes("code!=='KAVOSH-ETAA-REVIEW-100'") ||
      !route.includes('requestedPlanId') ||
      !route.includes("plan_id=$1 AND plan_id<>'free' AND active=TRUE") ||
      !route.includes("INSERT INTO kavosh_user_entitlements") ||
      !route.includes("UPDATE kavosh_review_coupons SET redeemed_count=redeemed_count+1"))
    throw new Error('review coupon must validate the selected paid plan and redeem atomically on the server');
  const browser = fs.readFileSync(htmlPath, 'utf8');
  if (!browser.includes("fetch('/api/review-coupon/redeem'") || !browser.includes('EITAA_REVIEW_COUPON'))
    throw new Error('browser must redeem reviewer access through the authenticated server endpoint');
});
check('Eitaa mini-app hides manual login and phone collection', () => {
  const browser = fs.readFileSync(htmlPath, 'utf8');
  if (!browser.includes('body.eitaa-authenticated #auth-modal') ||
      !browser.includes("document.body.classList.add('eitaa-webapp')") ||
      !browser.includes("document.body.classList.add('eitaa-authenticated')") ||
      !browser.includes("closeAuthModal();"))
    throw new Error('Eitaa mini-app must hide manual auth only after signed identity is accepted');
  const bootStart = browser.indexOf('function initEitaaWebApp()');
  const authStart = browser.indexOf('let eitaaAuthDone = false;', bootStart);
  const boot = browser.slice(bootStart, authStart);
  if (boot.includes("authModal.style.display = 'none'"))
    throw new Error('Eitaa boot must not hide login before server-side initData verification');
});
check('paid checkout fails closed until SEP merchant configuration is ready', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const browser = fs.readFileSync(htmlPath, 'utf8');
  if (!source.includes('SEP_TERMINAL_ID') ||
      !source.includes('payment integration is not configured') ||
      !browser.includes('برای خرید اشتراک فقط درگاه رسمی سپ مجاز است.'))
    throw new Error('paid checkout must not fall back to manual bank transfer while SEP is unavailable');
});
check('subscription endpoint reports expiry and upcoming renewal warnings', () => {
  const source = fs.readFileSync(serverPath, 'utf8');
  const browser = fs.readFileSync(htmlPath, 'utf8');
  const start = source.indexOf("app.get('/api/user-plan'");
  const end = source.indexOf("app.get('/api/usage'", start);
  const route = source.slice(start, end);
  if (!route.includes('expiresSoon') || !route.includes('expiredPlan') ||
      !browser.includes('kavosh_expiry_notice_') || !browser.includes('kavosh_expiry_soon_'))
    throw new Error('expiry state must reach the client and trigger user notifications');
});

check('wallet uses durable per-user balances and immutable transaction history', () => {
  const source=fs.readFileSync(serverPath,'utf8');
  const browser=fs.readFileSync(htmlPath,'utf8');
  const migration=fs.readFileSync(path.join(root,'migrations','021_wallet.sql'),'utf8');
  if(!/CREATE TABLE IF NOT EXISTS kavosh_wallet_accounts/i.test(migration) ||
     !/CREATE TABLE IF NOT EXISTS kavosh_wallet_transactions/i.test(migration) ||
     !/REFERENCES kavosh_users\(id\) ON DELETE CASCADE/i.test(migration) ||
     !/reference_id TEXT UNIQUE/i.test(migration))
    throw new Error('wallet schema must persist account balances and unique ledger references');
  const walletStart=source.indexOf("app.get('/api/wallet'");
  const creditStart=source.indexOf("app.post('/api/admin/wallet/credit'");
  const authMe=source.indexOf("app.get('/api/auth/me'",walletStart);
  const wallet=source.slice(walletStart,creditStart);
  const credit=source.slice(creditStart,authMe);
  if(walletStart<0 || !wallet.includes('requireUserSession') ||
     !wallet.includes('kavosh_wallet_transactions') || !wallet.includes('LIMIT 50'))
    throw new Error('wallet read API must be authenticated and return recent ledger entries');
  if(!credit.includes('requireAdminSession') || !credit.includes("client.query('BEGIN')") ||
     !credit.includes("client.query('COMMIT')") || !credit.includes('wallet-admin-credit:') ||
     !credit.includes("error.code==='23505'"))
    throw new Error('wallet credits must be admin-only, transactional and idempotent');
  if(!browser.includes('id="wallet-modal"') || !browser.includes("function openWalletModal()") ||
     !browser.includes("fetch('/api/wallet'") || !browser.includes('id="wallet-transactions"'))
    throw new Error('wallet interface must expose balance and transaction history');
});

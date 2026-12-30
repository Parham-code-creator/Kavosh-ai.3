require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch (e) { console.warn('nodemailer not installed — email OTP disabled until npm install'); }
const app = express();
const { Pool } = require('pg');
const paymentGatewayRotation = require('./payment-gateways');
const pgPool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  // Render internal database URLs generally use TLS only when explicitly requested.
  ssl: process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: false } : undefined,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
}) : null;
let dbReady = false;
let persistQueue = Promise.resolve();
let adminConfig = null;
let runtimeAuthSecret = '';

app.set('trust proxy', 1);

// Baseline browser security headers. HSTS is sent only over HTTPS.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
  if (req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }
  next();
});
const allowedCorsOrigins = new Set([
  'https://kavosh-ai-3.ir',
  'https://www.kavosh-ai-3.ir',
  'https://kavosh-ai-3-bo3z.onrender.com',
  ...String(process.env.KAVOSH_CORS_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean)
]);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedCorsOrigins.has(origin)) return callback(null, true);
    return callback(null, false);
  },
  credentials: false
}));
app.use(express.json({ limit: '25mb' }));

// Prevent cross-origin state changes through browser-attached session cookies.
app.use((req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const cookieHeader = String(req.headers.cookie || '');
  const hasSessionCookie = /(?:^|;\s*)(?:kavosh_user_session|kavosh_admin_session)=/.test(cookieHeader);
  if (!hasSessionCookie) return next();

  const origin = String(req.get('origin') || '');
  const requestHost = String(req.get('host') || '').toLowerCase();
  if (!origin || !requestHost) {
    return res.status(403).json({ ok: false, error: 'مبدأ درخواست برای عملیات حساس معتبر نیست.' });
  }
  try {
    const parsedOrigin = new URL(origin);
    if (!['http:', 'https:'].includes(parsedOrigin.protocol) ||
        parsedOrigin.host.toLowerCase() !== requestHost) {
      return res.status(403).json({ ok: false, error: 'درخواست بین‌مبدأ برای عملیات حساس مجاز نیست.' });
    }
  } catch (_) {
    return res.status(403).json({ ok: false, error: 'مبدأ درخواست معتبر نیست.' });
  }
  next();
});

// Signed, HttpOnly owner/admin session. Credentials and signing secret live only in Render env.
const ADMIN_COOKIE = 'kavosh_admin_session';
function safeEqualText(a, b) {
  const crypto = require('crypto');
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function signAdminPayload(payload) {
  const crypto = require('crypto');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  if (runtimeAuthSecret.length < 32) throw new Error('Persistent authentication secret is unavailable');
  const sig = crypto.createHmac('sha256', runtimeAuthSecret).update(body).digest('base64url');
  return body + '.' + sig;
}
async function readAdminSession(req) {
  const token=readCookieValue(req,ADMIN_COOKIE);
  const secret=runtimeAuthSecret;
  if(!token||token.length>2048||secret.length<32||!pgPool||!dbReady||!adminConfig)return null;
  try {
    const parts=token.split('.');
    if(parts.length!==2||!parts[0]||!parts[1])return null;
    const crypto=require('crypto');
    const expected=crypto.createHmac('sha256',secret).update(parts[0]).digest('base64url');
    if(!safeEqualText(parts[1],expected))return null;
    const payload=JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8'));
    const configuredUser=adminConfig.username;
    const configuredRole='owner';
    if(!payload||payload.sub!==configuredUser||!Number.isSafeInteger(payload.exp)||
       payload.exp<=Date.now()||payload.role!==configuredRole)return null;
    const tokenHash=crypto.createHash('sha256').update(token).digest('hex');
    const session=await pgPool.query(
      "SELECT 1 FROM kavosh_admin_sessions WHERE token_hash=$1 AND username=$2 AND role=$3 AND revoked_at IS NULL AND expires_at>NOW() LIMIT 1",
      [tokenHash,configuredUser,configuredRole]
    );
    if(!session.rowCount)return null;
    pgPool.query("UPDATE kavosh_admin_sessions SET last_seen_at=NOW() WHERE token_hash=$1",[tokenHash]).catch(()=>{});
    return payload;
  } catch (_) { return null; }
}
async function requireAdminSession(req,res,next) {
  try {
    const session=await readAdminSession(req);
    if(!session)return res.status(401).json({ok:false,error:'برای این عملیات باید مدیر وارد شده باشد.'});
    req.adminSession=session;
    next();
  } catch(error) {
    console.error('Admin session lookup failed:',error.message);
    res.status(503).json({ok:false,error:'بررسی نشست مدیر موقتاً ممکن نیست.'});
  }
}
async function requireOwnerSession(req,res,next) {
  return requireAdminSession(req,res,() => {
    if(req.adminSession?.role !== 'owner')
      return res.status(403).json({ok:false,error:'این عملیات فقط برای مالک سامانه مجاز است.'});
    next();
  });
}
app.post('/api/admin/login', async (req, res) => {
  if(!adminConfig||runtimeAuthSecret.length<32||!pgPool||!dbReady)
    return res.status(503).json({ok:false,error:'ورود مدیر هنوز آماده نیست؛ اتصال پایگاه‌داده را بررسی کنید.'});
  try {
    const ip=String(req.ip||req.socket.remoteAddress||'unknown');
    if(!(await consumeAuthLimit('admin_login',ip,10,15*60*1000)))
      return res.status(429).json({ok:false,error:'تعداد تلاش‌های ورود زیاد است؛ ۱۵ دقیقه دیگر دوباره تلاش کنید.'});
    const username=String((req.body&&req.body.username)||'');
    const password=String((req.body&&req.body.password)||'');
    if(!safeEqualText(username,adminConfig.username)||!(await verifyLocalPassword(password,adminConfig.password_hash)))
      return res.status(401).json({ok:false,error:'نام کاربری یا رمز عبور مدیر نادرست است.'});
    const role='owner';
    const expiresAt=Date.now()+8*60*60*1000;
    const payload={sub:adminConfig.username,role,exp:expiresAt};
    const token=signAdminPayload(payload);
    const tokenHash=require('crypto').createHash('sha256').update(token).digest('hex');
    await pgPool.query(
      "INSERT INTO kavosh_admin_sessions(token_hash,username,role,expires_at) VALUES($1,$2,$3,to_timestamp($4::double precision/1000))",
      [tokenHash,adminConfig.username,role,expiresAt]
    );
    // The owner dashboard also uses account-scoped APIs (chat, notifications, quota).
    // Establish a separate user session for the configured Eitaa owner identity; never
    // treat a browser-only/localStorage admin flag as server authentication.
    const ownerUser = await upsertEitaaUser({
      eitaaId: KAVOSH_EITAA_OWNER_ID,
      username: adminConfig.username,
      displayName: adminConfig.username
    });
    const ownerUserSession = await createUserSession(ownerUser, 'password');
    res.setHeader('Set-Cookie', [
      ADMIN_COOKIE+'='+encodeURIComponent(token)+'; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=28800',
      'kavosh_user_session='+encodeURIComponent(ownerUserSession.token)+'; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age='+ownerUserSession.expiresIn
    ]);
    const publicOwner = publicPasswordUser(ownerUser);
    return res.json({ok:true,user:{...publicOwner,plan:'Owner',isAdmin:true,isOwner:true}});
  } catch(error) {
    console.error('Admin login security check failed:',error.message);
    return res.status(503).json({ok:false,error:'بررسی امنیتی ورود مدیر موقتاً در دسترس نیست.'});
  }
});
app.post('/api/admin/logout', async (req,res) => {
  try {
    const token=readCookieValue(req,ADMIN_COOKIE);
    if(token&&(!pgPool||!dbReady))return res.status(503).json({ok:false,error:'برای باطل‌کردن امن نشست، پایگاه داده باید در دسترس باشد.'});
    if(token)await pgPool.query(
      "UPDATE kavosh_admin_sessions SET revoked_at=NOW() WHERE token_hash=$1 AND revoked_at IS NULL",
      [require('crypto').createHash('sha256').update(token).digest('hex')]
    );
    res.setHeader('Set-Cookie',ADMIN_COOKIE+'=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');
    res.json({ok:true});
  } catch(error) {
    console.error('Admin logout failed:',error.message);
    res.status(503).json({ok:false,error:'خروج مدیر انجام نشد.'});
  }
});
app.use('/api/admin', (req, res, next) => {
  if (req.path === '/login' || req.path === '/logout') return next();
  return requireAdminSession(req, res, next);
});
// Save successful write requests after their handlers have updated application state.
app.use((req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    const result = originalJson(body);
    if (dbReady && /^\/api\//.test(req.path) && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && res.statusCode < 400) {
      persistQueue = persistQueue.then(() => persistAppState()).catch(err => console.error('PostgreSQL persistence failed:', err.message));
    }
    return result;
  };
  next();
});

// ذخیره موقت کدهای OTP در حافظه سرور (کلید = ایمیل)
const otpStore = new Map(); // destination -> { code, expires, attempts }
const otpRateLimit = new Map(); // destination -> last successful send timestamp
const imageJobs = new Map(); // jobId -> { status, url, error, hordeId, createdAt }

function generateOtp() {
  return String(require('crypto').randomInt(100000, 1000000));
}

// PostgreSQL-backed OTP challenges. The in-memory map is retained only for local
// development when DATABASE_URL is intentionally absent.
function otpDestinationHash(destination) {
  return require('crypto').createHash('sha256').update(String(destination)).digest('hex');
}
function otpCodeHash(destinationHash, code) {
  const secret = process.env.KAVOSH_OTP_SECRET || runtimeAuthSecret;
  if (secret.length < 32) throw new Error('OTP signing secret is not configured');
  return require('crypto').createHmac('sha256', secret).update(destinationHash + ':' + String(code)).digest('hex');
}
function readCookieValue(req, name) {
  const prefix = name + '=';
  const matches = String(req.headers.cookie || '').split(';')
    .map(v => v.trim())
    .filter(v => v.startsWith(prefix));
  // Reject ambiguous duplicate cookie names instead of trusting header order.
  if (matches.length !== 1) return '';
  try { return decodeURIComponent(matches[0].slice(prefix.length)); } catch (_) { return ''; }
}
function hashUserSessionToken(token) {
  return require('crypto').createHash('sha256').update(String(token)).digest('hex');
}
async function createUserSession(user, authMethod = 'password') {
  if (!pgPool || !dbReady) throw new Error('User session database is not ready');
  const crypto = require('crypto');
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashUserSessionToken(token);
  const sessionId = crypto.randomUUID();
  const verifiedMethod = ['otp','eitaa'].includes(authMethod);
  await pgPool.query(
    'INSERT INTO kavosh_auth_sessions (id,user_id,token_hash,expires_at,auth_method,verified_at) VALUES ($1,$2,$3,NOW() + INTERVAL \'30 days\',$4,CASE WHEN $5 THEN NOW() ELSE NULL END)',
    [sessionId, user.id, tokenHash, authMethod, verifiedMethod]
  );
  return { token, expiresIn: 30 * 24 * 60 * 60 };
}
function setUserSessionCookie(res, token, maxAge) {
  res.setHeader('Set-Cookie', 'kavosh_user_session=' + encodeURIComponent(token) + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + maxAge);
}
async function resolveUserSession(req) {
  if (!pgPool || !dbReady) return null;
  const token = readCookieValue(req, 'kavosh_user_session');
  if (!token || token.length < 40) return null;
  const result = await pgPool.query(
    "SELECT s.id AS session_id, s.auth_method, s.verified_at, u.id, u.username, u.eitaa_id, u.email, u.phone, u.display_name, u.role, u.tier, u.status, u.profile FROM kavosh_auth_sessions s JOIN kavosh_users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > NOW() AND u.status='active' LIMIT 1",
    [hashUserSessionToken(token)]
  );
  if (!result.rows.length) return null;
  pgPool.query('UPDATE kavosh_auth_sessions SET last_seen_at=NOW() WHERE id=$1', [result.rows[0].session_id]).catch(() => {});
  return result.rows[0];
}
async function requireUserSession(req, res, next) {
  try {
    const user = await resolveUserSession(req);
    if (!user) return res.status(401).json({ ok: false, error: 'برای ادامه وارد حساب کاربری شوید.' });
    req.auth = { userId: user.id, role: user.role, user, authMethod: user.auth_method, verifiedAt: user.verified_at };
    next();
  } catch (error) {
    console.error('User session lookup failed:', error.message);
    res.status(503).json({ ok: false, error: 'بررسی نشست کاربر موقتاً ممکن نیست.' });
  }
}
async function upsertOtpUser(destination) {
  const isEmail = String(destination).includes('@');
  const column = isEmail ? 'email' : 'phone';
  const id = require('crypto').randomUUID();
  const result = await pgPool.query(
    `INSERT INTO kavosh_users (id, ${column}, display_name) VALUES ($1,$2,$2)
     ON CONFLICT (${column}) DO UPDATE SET updated_at=NOW()
     RETURNING id, username, eitaa_id, email, phone, display_name, role, tier, status, profile`,
    [id, destination]
  );
  if (!result.rows.length || result.rows[0].status !== 'active') throw new Error('User account is unavailable');
  return result.rows[0];
}
const KAVOSH_EITAA_OWNER_ID = '139595';

async function upsertEitaaUser(user) {
  const id = require('crypto').randomUUID();
  const eitaaId = String(user.eitaaId);
  const isConfiguredOwner = eitaaId === KAVOSH_EITAA_OWNER_ID;
  const email = user.email ? String(user.email).trim().toLowerCase() : null;
  const phone = user.phone ? String(user.phone).replace(/\\D/g, '') : null;
  const result = await pgPool.query(
    `INSERT INTO kavosh_users (id,eitaa_id,email,phone,username,display_name,profile,role)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,CASE WHEN $8 THEN 'owner' ELSE 'user' END)
     ON CONFLICT (eitaa_id) DO UPDATE SET
       email=COALESCE(EXCLUDED.email,kavosh_users.email),
       phone=COALESCE(EXCLUDED.phone,kavosh_users.phone),
       username=COALESCE(kavosh_users.username,EXCLUDED.username),
       display_name=CASE WHEN $8 THEN 'Parham Khanahmadi' ELSE COALESCE(NULLIF(EXCLUDED.display_name,''),kavosh_users.display_name) END,
       role=CASE WHEN $8 THEN 'owner' ELSE kavosh_users.role END,
       updated_at=NOW()
     RETURNING id,username,eitaa_id,email,phone,display_name,role,tier,status,profile`,
    [id,eitaaId,email,phone,user.username || null,isConfiguredOwner?'Parham Khanahmadi':(user.displayName || ''),JSON.stringify({fromEitaa:true}),isConfiguredOwner]
  );
  if (!result.rows.length || result.rows[0].status !== 'active') throw new Error('Eitaa account is unavailable');
  return result.rows[0];
}

const scryptAsync = require('util').promisify(require('crypto').scrypt);

async function consumeAuthLimit(bucket, key, max, windowMs) {
  if (!pgPool || !dbReady) throw new Error('Database-backed authentication limits are unavailable');
  const secret = runtimeAuthSecret;
  if (secret.length < 32) throw new Error('Persistent authentication secret is unavailable for authentication limits');
  const keyHash = require('crypto').createHmac('sha256', secret).update(String(key)).digest('hex');
  const result = await pgPool.query(
    `INSERT INTO kavosh_auth_rate_limits (bucket,key_hash,attempts,reset_at)
     VALUES ($1,$2,1,NOW()+($3::bigint * INTERVAL '1 millisecond'))
     ON CONFLICT (bucket,key_hash) DO UPDATE SET
       attempts = CASE WHEN kavosh_auth_rate_limits.reset_at <= NOW() THEN 1 ELSE kavosh_auth_rate_limits.attempts + 1 END,
       reset_at = CASE WHEN kavosh_auth_rate_limits.reset_at <= NOW() THEN NOW()+($3::bigint * INTERVAL '1 millisecond') ELSE kavosh_auth_rate_limits.reset_at END
     RETURNING attempts <= $4::integer AS allowed`,
    [bucket,keyHash,windowMs,max]
  );
  if (Math.random() < 0.01) {
    pgPool.query("DELETE FROM kavosh_auth_rate_limits WHERE reset_at < NOW() - INTERVAL '1 day'").catch(() => {});
  }
  return !!(result.rows[0] && result.rows[0].allowed);
}
async function hashLocalPassword(password) {
  const crypto = require('crypto');
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return 'scrypt$16384$8$1$' + salt.toString('hex') + '$' + derived.toString('hex');
}
async function verifyLocalPassword(password, encoded) {
  const parts = String(encoded || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt' || parts[1] !== '16384' || parts[2] !== '8' || parts[3] !== '1' || !/^[a-f0-9]{32}$/i.test(parts[4]) || !/^[a-f0-9]{128}$/i.test(parts[5])) return false;
  const actual = await scryptAsync(password, Buffer.from(parts[4], 'hex'), 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return safeEqualText(actual.toString('hex'), parts[5].toLowerCase());
}
function publicPasswordUser(row) {
  return {
    uid: row.profile && row.profile.legacyUid ? row.profile.legacyUid : row.id,
    username: row.username, phone: row.phone, email: row.email,
    displayName: row.display_name || row.username, tier: row.tier,
    role: row.role, profile: row.profile || {}
  };
}

app.post('/api/auth/password/register', async (req, res) => {
  try {
    if (!pgPool || !dbReady) return res.status(503).json({ ok:false, error:'ثبت‌نام امن فعلاً در دسترس نیست.' });
    const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
    if (!(await consumeAuthLimit('password_register', ip, 5, 60 * 60 * 1000))) return res.status(429).json({ok:false,error:'تعداد ثبت‌نام از این اتصال بیش از حد مجاز است.'});
    const username = String((req.body && req.body.username) || '').trim().toLowerCase();
    const phone = String((req.body && req.body.phone) || '').replace(/\D/g, '');
    const password = String((req.body && req.body.password) || '');
    if (!/^[\p{L}\p{N}_.-]{3,40}$/u.test(username)) return res.status(400).json({ok:false,error:'نام کاربری باید ۳ تا ۴۰ نویسه معتبر باشد.'});
    if (['parham','radin'].includes(username) || false) return res.status(409).json({ok:false,error:'این نام کاربری رزرو شده است.'});
    if (!/^\d{10,15}$/.test(phone)) return res.status(400).json({ok:false,error:'شماره تلفن معتبر نیست.'});
    if (password.length < 8 || password.length > 72 || !/[A-Za-z]/.test(password) || !/\d/.test(password) || !/[@#$%!&*]/.test(password)) return res.status(400).json({ok:false,error:'رمز باید ۸ تا ۷۲ نویسه و شامل حرف، عدد و علامت مجاز باشد.'});
    const passwordHash = await hashLocalPassword(password);
    const uid = 'KV-' + require('crypto').randomBytes(9).toString('hex').toUpperCase();
    const id = require('crypto').randomUUID();
    const inserted = await pgPool.query(
      `INSERT INTO kavosh_users (id,username,phone,display_name,profile,password_hash)
       VALUES ($1,$2,$3,$2,$4::jsonb,$5)
       RETURNING id,username,phone,email,display_name,tier,role,profile,status`,
      [id,username,phone,JSON.stringify({legacyUid:uid,registrationMethod:'password'}),passwordHash]
    );
    const user = inserted.rows[0];
    const session = await createUserSession(user);
    setUserSessionCookie(res, session.token, session.expiresIn);
    res.status(201).json({ok:true,authenticated:true,user:publicPasswordUser(user)});
  } catch (error) {
    if (error && error.code === '23505') return res.status(409).json({ok:false,error:'این نام کاربری یا شماره تلفن قبلاً ثبت شده است.'});
    console.error('Password registration failed:', error.message);
    res.status(503).json({ok:false,error:'ثبت‌نام انجام نشد؛ دوباره تلاش کنید.'});
  }
});

app.post('/api/auth/password/login', async (req, res) => {
  try {
    if (!pgPool || !dbReady) return res.status(503).json({ok:false,error:'ورود امن فعلاً در دسترس نیست.'});
    const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
    if (!(await consumeAuthLimit('password_login', ip, 10, 15 * 60 * 1000))) return res.status(429).json({ok:false,error:'تلاش‌های ورود بیش از حد مجاز است؛ بعداً دوباره تلاش کنید.'});
    const username = String((req.body && req.body.username) || '').trim().toLowerCase();
    const password = String((req.body && req.body.password) || '');
    const uid = String((req.body && req.body.uid) || '').trim().toUpperCase();
    if (!username || !password || !uid) return res.status(400).json({ok:false,error:'نام کاربری، رمز و شناسه حساب الزامی است.'});
    const result = await pgPool.query(
      `SELECT id,username,phone,email,display_name,tier,role,profile,status,password_hash
       FROM kavosh_users WHERE username=$1 LIMIT 1`,
      [username]
    );
    const user = result.rows[0];
    const valid = !!(user && user.status === 'active' && user.password_hash &&
      user.profile && String(user.profile.legacyUid || '').toUpperCase() === uid &&
      await verifyLocalPassword(password, user.password_hash));
    if (!valid) return res.status(401).json({ok:false,error:'نام کاربری، رمز یا شناسه حساب نادرست است.'});
    const session = await createUserSession(user);
    setUserSessionCookie(res, session.token, session.expiresIn);
    res.json({ok:true,authenticated:true,user:publicPasswordUser(user)});
  } catch (error) {
    console.error('Password login failed:', error.message);
    res.status(503).json({ok:false,error:'ورود انجام نشد؛ دوباره تلاش کنید.'});
  }
});

// Password recovery and legacy-account linking require a recently verified OTP/Eitaa session.
function requireRecentIdentityVerification(req, res, next) {
  const verifiedAt = req.auth && req.auth.verifiedAt ? new Date(req.auth.verifiedAt).getTime() : 0;
  const method = req.auth && req.auth.authMethod;
  if (!['otp','eitaa'].includes(method) || !verifiedAt || verifiedAt > Date.now() || Date.now() - verifiedAt > 10 * 60 * 1000) {
    return res.status(403).json({ok:false,error:'برای این عملیات ابتدا با کد یک‌بارمصرف یا ایتا احراز هویت کنید.'});
  }
  next();
}
app.post('/api/auth/password/set', requireUserSession, requireRecentIdentityVerification, async (req,res) => {
  let client;
  try {
    if (!(await consumeAuthLimit('password_set', req.auth.userId, 3, 60 * 60 * 1000)))
      return res.status(429).json({ok:false,error:'تعداد دفعات تنظیم رمز بیش از حد مجاز است.'});
    const password=String((req.body||{}).password||'');
    if(password.length<8 || password.length>72 || !/[A-Za-z]/.test(password) || !/\d/.test(password) || !/[@#$%!&*]/.test(password))
      return res.status(400).json({ok:false,error:'رمز باید ۸ تا ۷۲ نویسه و شامل حرف، عدد و علامت مجاز باشد.'});
    const hash=await hashLocalPassword(password);
    client=await pgPool.connect();
    await client.query('BEGIN');
    const updated=await client.query("UPDATE kavosh_users SET password_hash=$2,updated_at=NOW() WHERE id=$1 AND status='active' RETURNING id",[req.auth.userId,hash]);
    if (!updated.rows.length) {
      await client.query('ROLLBACK');
      return res.status(401).json({ok:false,error:'حساب کاربری فعال پیدا نشد.'});
    }
    const crypto=require('crypto');
    const freshToken=crypto.randomBytes(32).toString('base64url');
    const freshSessionId=crypto.randomUUID();
    await client.query("UPDATE kavosh_auth_sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL",[req.auth.userId]);
    await client.query(
      "INSERT INTO kavosh_auth_sessions (id,user_id,token_hash,expires_at,auth_method,verified_at) VALUES ($1,$2,$3,NOW() + INTERVAL '30 days','password',NULL)",
      [freshSessionId,req.auth.userId,hashUserSessionToken(freshToken)]
    );
    await client.query('COMMIT');
    setUserSessionCookie(res,freshToken,30*24*60*60);
    res.json({ok:true,message:'رمز عبور تنظیم شد و نشست امنیتی جدید ایجاد شد.'});
  } catch(error) {
    if(client) await client.query('ROLLBACK').catch(()=>{});
    console.error('Password reset failed:',error.message);
    res.status(503).json({ok:false,error:'تنظیم رمز عبور انجام نشد.'});
  } finally { if(client) client.release(); }
});
app.post('/api/legacy-account/link', requireUserSession, requireRecentIdentityVerification, async (req,res) => {
  if(!pgPool || !dbReady) return res.status(503).json({ok:false,error:'پایگاه داده آماده نیست.'});
  try {
    if (!(await consumeAuthLimit('legacy_self_link', req.auth.userId, 5, 60 * 60 * 1000)))
      return res.status(429).json({ok:false,error:'تعداد دفعات اتصال حساب قدیمی بیش از حد مجاز است.'});
  } catch(error) {
    console.error('Legacy self-link rate limit unavailable:',error.message);
    return res.status(503).json({ok:false,error:'بررسی محدودیت امنیتی موقتاً ممکن نیست.'});
  }
  const client=await pgPool.connect();
  try {
    await client.query('BEGIN');
    const rows=await client.query("SELECT id,payload,status,linked_user_id FROM kavosh_legacy_import_rows WHERE kind='user' AND status IN ('pending','linked') ORDER BY id FOR UPDATE");
    const matches=[];
    for(const row of rows.rows) {
      const match=await findVerifiedIdentityMatch(client,row.payload,req.auth.userId);
      if(match.ok) matches.push(row);
    }
    if(matches.length!==1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ok:false,error:matches.length?'چند حساب قدیمی با این هویت تطبیق دارند؛ بررسی مدیر لازم است.':'حساب قدیمی منطبق پیدا نشد یا داده‌های قدیمی هنوز وارد مرحله بررسی نشده‌اند.'});
    }
    const row=matches[0];
    if(row.status==='linked' && row.linked_user_id!==req.auth.userId) {
      await client.query('ROLLBACK');
      return res.status(409).json({ok:false,error:'این حساب قدیمی قبلاً به حساب دیگری متصل شده است.'});
    }
    if(row.status!=='linked') {
      await client.query("UPDATE kavosh_legacy_import_rows SET status='linked',linked_user_id=$2,reviewed_at=NOW() WHERE id=$1",[row.id,req.auth.userId]);
      await client.query("INSERT INTO kavosh_audit_log(actor_user_id,action,resource_type,resource_id,details) VALUES($1,'legacy_user.self_linked','legacy_user',$2,$3::jsonb)",[req.auth.userId,row.id,JSON.stringify({method:'recent_verified_identity'})]);
    }
    await client.query('COMMIT');
    res.json({ok:true,linked:true,alreadyLinked:row.status==='linked'});
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Self-service legacy account link failed:',error.message);
    res.status(500).json({ok:false,error:'اتصال امن حساب قدیمی انجام نشد.'});
  } finally {client.release();}
});

// ==================== کیف پول کاربران ====================
app.get('/api/wallet', requireUserSession, async (req,res) => {
  if (!pgPool || !dbReady) return res.status(503).json({ok:false,error:'کیف پول موقتاً در دسترس نیست.'});
  try {
    await pgPool.query(
      'INSERT INTO kavosh_wallet_accounts(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING',
      [req.auth.userId]
    );
    const [account,history] = await Promise.all([
      pgPool.query('SELECT balance_toman,updated_at FROM kavosh_wallet_accounts WHERE user_id=$1',[req.auth.userId]),
      pgPool.query(
        'SELECT id,type,amount_toman,balance_after_toman,source,description,created_at FROM kavosh_wallet_transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50',
        [req.auth.userId]
      )
    ]);
    return res.json({ok:true,balanceToman:String(account.rows[0]?.balance_toman || 0),updatedAt:account.rows[0]?.updated_at || null,transactions:history.rows});
  } catch(error) {
    console.error('Wallet read failed:',error.message);
    return res.status(503).json({ok:false,error:'دریافت اطلاعات کیف پول انجام نشد.'});
  }
});

// Only authenticated administrators may issue a wallet credit. Every adjustment is
// transactionally recorded and idempotent; client-side balance values are never trusted.
app.post('/api/admin/wallet/credit', requireAdminSession, async (req,res) => {
  const userId=String(req.body?.userId || '').trim();
  const amount=Number(req.body?.amountToman);
  const requestId=String(req.body?.requestId || '').trim();
  const description=String(req.body?.description || 'افزایش موجودی توسط مدیریت').trim().slice(0,240);
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId))
    return res.status(400).json({ok:false,error:'شناسه حساب معتبر نیست.'});
  if(!Number.isSafeInteger(amount) || amount<1000 || amount>100000000)
    return res.status(400).json({ok:false,error:'مبلغ باید بین ۱٬۰۰۰ تا ۱۰۰٬۰۰۰٬۰۰۰ تومان باشد.'});
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))
    return res.status(400).json({ok:false,error:'شناسه یکتای درخواست معتبر نیست.'});
  if(!pgPool || !dbReady) return res.status(503).json({ok:false,error:'پایگاه داده آماده نیست.'});
  const client=await pgPool.connect();
  try {
    await client.query('BEGIN');
    const activeUser=await client.query("SELECT id FROM kavosh_users WHERE id=$1 AND status='active' FOR UPDATE",[userId]);
    if(!activeUser.rows.length){await client.query('ROLLBACK');return res.status(404).json({ok:false,error:'حساب کاربری فعال پیدا نشد.'});}
    await client.query('INSERT INTO kavosh_wallet_accounts(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING',[userId]);
    const account=await client.query('SELECT balance_toman FROM kavosh_wallet_accounts WHERE user_id=$1 FOR UPDATE',[userId]);
    const nextBalance=BigInt(account.rows[0].balance_toman)+BigInt(amount);
    if(nextBalance>BigInt(Number.MAX_SAFE_INTEGER)){await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'موجودی از حد مجاز بیشتر می‌شود.'});}
    await client.query('UPDATE kavosh_wallet_accounts SET balance_toman=$2,updated_at=NOW() WHERE user_id=$1',[userId,nextBalance.toString()]);
    await client.query(
      "INSERT INTO kavosh_wallet_transactions(id,user_id,type,amount_toman,balance_after_toman,source,reference_id,description) VALUES($1,$2,'credit',$3,$4,'admin_adjustment',$5,$6)",
      [require('crypto').randomUUID(),userId,amount,nextBalance.toString(),'wallet-admin-credit:'+requestId,description]
    );
    await client.query(
      "INSERT INTO kavosh_audit_log(actor_user_id,action,resource_type,resource_id,details) VALUES($1,'wallet.credited','user',$2,$3::jsonb)",
      [null,userId,JSON.stringify({amountToman:amount,requestId,description})]
    );
    await client.query('COMMIT');
    return res.json({ok:true,balanceToman:nextBalance.toString()});
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    if(error.code==='23505') return res.status(409).json({ok:false,error:'این درخواست قبلاً ثبت شده است.'});
    console.error('Wallet credit failed:',error.message);
    return res.status(500).json({ok:false,error:'افزایش موجودی انجام نشد.'});
  } finally {client.release();}
});

app.get('/api/auth/me', requireUserSession, (req,res) => {
  const u=req.auth.user;
  res.json({ok:true,authenticated:true,user:{uid:u.id,username:u.username || u.email || u.phone || ('user_'+u.id.slice(0,8)),eitaaId:u.eitaa_id, email:u.email,phone:u.phone,displayName:u.display_name,tier:u.tier,role:u.role,profile:u.profile}});
});
app.post('/api/auth/logout', async (req,res) => {
  try {
    const token=readCookieValue(req,'kavosh_user_session');
    if(token && (!pgPool || !dbReady)) return res.status(503).json({ok:false,error:'برای باطل‌کردن امن نشست، پایگاه داده باید در دسترس باشد.'});
    if(token) await pgPool.query('UPDATE kavosh_auth_sessions SET revoked_at=NOW() WHERE token_hash=$1 AND revoked_at IS NULL',[hashUserSessionToken(token)]);
    res.setHeader('Set-Cookie','kavosh_user_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');
    res.json({ok:true});
  } catch(error) { res.status(503).json({ok:false,error:'خروج از حساب انجام نشد.'}); }
});

async function reserveDatabaseOtp(destination, code) {
  if (!pgPool || !dbReady) throw new Error('OTP database is not ready');
  const destinationHash = otpDestinationHash(destination);
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [destinationHash]);
    const recent = await client.query(
      "SELECT 1 FROM kavosh_otp_challenges WHERE destination_hash = $1 AND created_at > NOW() - INTERVAL '60 seconds' LIMIT 1",
      [destinationHash]
    );
    if (recent.rows.length) {
      await client.query('ROLLBACK');
      return { limited: true };
    }
    await client.query(
      'UPDATE kavosh_otp_challenges SET consumed_at = NOW() WHERE destination_hash = $1 AND consumed_at IS NULL',
      [destinationHash]
    );
    const id = require('crypto').randomUUID();
    await client.query(
      'INSERT INTO kavosh_otp_challenges (id, destination_hash, code_hash, attempts, expires_at) VALUES ($1,$2,$3,0,NOW() + INTERVAL \'3 minutes\')',
      [id, destinationHash, otpCodeHash(destinationHash, code)]
    );
    await client.query('COMMIT');
    return { limited: false, id, destinationHash };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
async function cancelDatabaseOtp(id) {
  if (!pgPool || !id) return;
  await pgPool.query('UPDATE kavosh_otp_challenges SET consumed_at = NOW() WHERE id = $1 AND consumed_at IS NULL', [id]);
}
async function verifyDatabaseOtp(destination, code) {
  if (!pgPool || !dbReady) throw new Error('OTP database is not ready');
  const destinationHash = otpDestinationHash(destination);
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      'SELECT id, code_hash, attempts, expires_at FROM kavosh_otp_challenges WHERE destination_hash = $1 AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1 FOR UPDATE',
      [destinationHash]
    );
    if (!result.rows.length) {
      await client.query('COMMIT');
      return { ok: false, reason: 'missing' };
    }
    const row = result.rows[0];
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await client.query('UPDATE kavosh_otp_challenges SET consumed_at = NOW() WHERE id = $1', [row.id]);
      await client.query('COMMIT');
      return { ok: false, reason: 'expired' };
    }
    if (Number(row.attempts) >= 5) {
      await client.query('UPDATE kavosh_otp_challenges SET consumed_at = NOW() WHERE id = $1', [row.id]);
      await client.query('COMMIT');
      return { ok: false, reason: 'locked' };
    }
    const expected = otpCodeHash(destinationHash, code);
    if (!safeEqualText(row.code_hash, expected)) {
      const attempts = Number(row.attempts) + 1;
      await client.query(
        'UPDATE kavosh_otp_challenges SET attempts = $2, consumed_at = CASE WHEN $2 >= 5 THEN NOW() ELSE consumed_at END WHERE id = $1',
        [row.id, attempts]
      );
      await client.query('COMMIT');
      return { ok: false, reason: attempts >= 5 ? 'locked' : 'incorrect', attemptsRemaining: Math.max(0, 5 - attempts) };
    }
    await client.query('UPDATE kavosh_otp_challenges SET consumed_at = NOW() WHERE id = $1', [row.id]);
    await client.query('COMMIT');
    return { ok: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function sendOtpEmail(to, code) {
  const expose = process.env.OTP_EXPOSE_CODE === 'true';
  // 1) SMTP (Gmail / لیارا / میزبان‌میل و ...)
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const port = Number(process.env.SMTP_PORT || 587);
  const from = process.env.SMTP_FROM || user || 'noreply@kavosh-ai-3.ir';

  if (host && user && pass) {
    if (!nodemailer) {
      return { ok: false, error: 'nodemailer module not installed on server' };
    }
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass }
    });
    await transporter.sendMail({
      from: `کاوش AI3 <${from}>`,
      to,
      subject: 'کد تأیید کاوش AI3',
      text: `کد تأیید شما: ${code}\n\nاین کد تا ۳ دقیقه معتبر است.\nاگر شما درخواست نداده‌اید، این ایمیل را نادیده بگیرید.`,
      html: `<div dir="rtl" style="font-family:Tahoma,sans-serif;line-height:1.8">
        <h2>کد تأیید کاوش AI3</h2>
        <p>کد تأیید شما:</p>
        <p style="font-size:28px;font-weight:bold;letter-spacing:4px">${code}</p>
        <p>این کد تا <b>۳ دقیقه</b> معتبر است.</p>
      </div>`
    });
    return { ok: true, provider: 'smtp' };
  }

  // 2) Resend API (اختیاری)
  const resendKey = process.env.RESEND_API_KEY;
  if (resendKey) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: process.env.RESEND_FROM || 'Kavosh AI3 <onboarding@resend.dev>',
        to: [to],
        subject: 'کد تأیید کاوش AI3',
        html: `<div dir="rtl"><p>کد تأیید شما: <b>${code}</b></p><p>اعتبار: ۳ دقیقه</p></div>`
      })
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.message || JSON.stringify(data) || 'Resend failed');
    return { ok: true, provider: 'resend' };
  }

  const err = 'SMTP_HOST/SMTP_USER/SMTP_PASS یا RESEND_API_KEY تنظیم نشده';
  console.log(`[OTP DEV] ${to} => ${code} (${err})`);
  return { ok: false, error: err, expose: true };
}

function normalizePhone(phone) {
  let p = String(phone || '').replace(/\D/g, '');
  if (p.startsWith('98') && p.length >= 12) p = '0' + p.slice(2);
  return p;
}

function isValidPhone(phone) {
  const p = normalizePhone(phone);
  return /^09\d{9}$/.test(p) || /^\d{10,15}$/.test(p);
}

async function sendOtpSms(phone, code) {
  const apiKey = process.env.SMS_IR_API_KEY || process.env.SMS_API_KEY || '';
  const templateId = process.env.SMS_IR_TEMPLATE_ID || process.env.SMS_TEMPLATE_ID || '';
  if (!apiKey) return { ok: false, error: 'SMS_IR_API_KEY تنظیم نشده' };

  // sms.ir VerifyLookUp
  const body = {
    mobile: normalizePhone(phone),
    templateId: Number(templateId) || templateId,
    parameters: [{ name: 'code', value: String(code) }]
  };
  // اگر قالب پارامتر دیگری دارد
  if (process.env.SMS_IR_PARAM_NAME) {
    body.parameters = [{ name: process.env.SMS_IR_PARAM_NAME, value: String(code) }];
  }

  const r = await fetch('https://api.sms.ir/v1/send/verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/plain',
      'x-api-key': apiKey
    },
    body: JSON.stringify(body)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.status !== 1) {
    return { ok: false, error: data.message || JSON.stringify(data) || 'SMS failed' };
  }
  return { ok: true, provider: 'sms.ir' };
}

// ==================== ارسال کد تأیید (ایمیل یا موبایل) ====================
app.post('/api/send-otp', async (req, res) => {
  let dbChallengeId = null;
  try {
    const rawPhone = req.body.phone || '';
    const rawEmail = req.body.email || '';
    const asPhone = isValidPhone(rawPhone) ? normalizePhone(rawPhone) : (isValidPhone(rawEmail) ? normalizePhone(rawEmail) : '');
    const asEmail = isValidEmail(rawEmail) ? normalizeEmail(rawEmail) : (isValidEmail(rawPhone) ? normalizeEmail(rawPhone) : '');
    if (!asPhone && !asEmail) return res.status(400).json({ ok: false, error: 'شماره موبایل یا ایمیل نامعتبر است' });

    const key = asPhone || asEmail;
    if (pgPool) {
      const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
      if (!(await consumeAuthLimit('otp_send_ip', ip, 10, 15 * 60 * 1000)) ||
          !(await consumeAuthLimit('otp_send_destination', key, 5, 60 * 60 * 1000))) {
        return res.status(429).json({ ok: false, error: 'تعداد درخواست‌های کد تأیید بیش از حد مجاز است؛ بعداً دوباره تلاش کنید.' });
      }
    }
    const code = generateOtp();
    const expose = process.env.OTP_EXPOSE_CODE === 'true';
    let channel = '';
    let reservation = null;

    if (pgPool) {
      if (!dbReady) return res.status(503).json({ ok: false, error: 'پایگاه دادهٔ ورود آماده نیست؛ دوباره تلاش کنید.' });
      reservation = await reserveDatabaseOtp(key, code);
      if (reservation.limited) return res.status(429).json({ ok: false, error: 'برای درخواست کد جدید کمی صبر کنید.' });
      dbChallengeId = reservation.id;
    } else {
      const lastSentAt = otpRateLimit.get(key) || 0;
      if (Date.now() - lastSentAt < 60 * 1000) return res.status(429).json({ ok: false, error: 'برای درخواست کد جدید کمی صبر کنید.' });
    }

    let sentOk = false;
    if (asPhone) {
      const result = await sendOtpSms(asPhone, code);
      sentOk = !!result.ok;
      channel = 'sms';
    } else {
      const result = await sendOtpEmail(asEmail, code);
      sentOk = !!result.ok;
      channel = 'email';
    }

    if (!sentOk) {
      if (dbChallengeId) await cancelDatabaseOtp(dbChallengeId).catch(() => {});
      else otpStore.delete(key);
      return res.status(503).json({ ok: false, error: 'ارسال کد تأیید انجام نشد. تنظیمات سرویس ارسال را بررسی کنید.' });
    }

    if (!pgPool) {
      otpStore.set(key, { code, expires: Date.now() + 3 * 60 * 1000, attempts: 0 });
      otpRateLimit.set(key, Date.now());
    }
    if (expose && process.env.NODE_ENV !== 'production') console.log('[OTP DEV LOG ONLY] ' + key + ' => ' + code);
    return res.json({
      ok: true,
      message: channel === 'sms' ? 'کد تأیید به موبایل ارسال شد' : 'کد تأیید به ایمیل ارسال شد',
      smsOk: channel === 'sms',
      mailOk: channel === 'email',
      channel
    });
  } catch (err) {
    if (dbChallengeId) await cancelDatabaseOtp(dbChallengeId).catch(() => {});
    console.error('OTP send failed:', err.message);
    return res.status(503).json({ ok: false, error: 'ارسال یا ثبت کد تأیید انجام نشد. تنظیمات سرور را بررسی کنید.' });
  }
});

// ==================== بررسی کد تأیید ====================
app.post('/api/verify-otp', async (req, res) => {
  try {
    const rawPhone = req.body.phone || '';
    const rawEmail = req.body.email || '';
    const asPhone = isValidPhone(rawPhone) ? normalizePhone(rawPhone) : (isValidPhone(rawEmail) ? normalizePhone(rawEmail) : '');
    const asEmail = isValidEmail(rawEmail) ? normalizeEmail(rawEmail) : (isValidEmail(rawPhone) ? normalizeEmail(rawPhone) : '');
    const key = asPhone || asEmail;
    const code = String(req.body.code || '').trim();
    if ((!asPhone && !asEmail) || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ ok: false, error: 'شماره/ایمیل یا کد تأیید نامعتبر است.' });
    }

    if (pgPool) {
      if (!dbReady) return res.status(503).json({ ok: false, error: 'پایگاه دادهٔ ورود آماده نیست؛ دوباره تلاش کنید.' });
      const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
      if (!(await consumeAuthLimit('otp_verify_ip', ip, 30, 15 * 60 * 1000)) ||
          !(await consumeAuthLimit('otp_verify_destination', key, 10, 60 * 60 * 1000))) {
        return res.status(429).json({ ok: false, error: 'تعداد تلاش‌های بررسی کد بیش از حد مجاز است؛ بعداً دوباره تلاش کنید.' });
      }
      const result = await verifyDatabaseOtp(key, code);
      if (result.ok) {
        const user = await upsertOtpUser(key);
        const session = await createUserSession(user, 'otp');
        setUserSessionCookie(res, session.token, session.expiresIn);
        return res.json({ ok: true, verified: true, authenticated: true, user: { uid: user.id, username: user.username || user.email || user.phone || ('user_' + user.id.slice(0,8)), email: user.email, phone: user.phone, displayName: user.display_name, tier: user.tier, role: user.role } });
      }
      if (result.reason === 'locked') return res.status(429).json({ ok: false, error: 'تعداد تلاش‌های مجاز تمام شد. دوباره کد درخواست کنید.', attemptsRemaining: 0 });
      if (result.reason === 'incorrect') return res.status(400).json({ ok: false, error: 'کد تأیید نادرست است', attemptsRemaining: result.attemptsRemaining });
      if (result.reason === 'expired') return res.status(400).json({ ok: false, error: 'کد منقضی شده است (اعتبار ۳ دقیقه). دوباره ارسال کنید' });
      return res.status(400).json({ ok: false, error: 'کدی برای این شماره/ایمیل درخواست نشده است' });
    }

    const row = otpStore.get(key);
    if (!row) return res.status(400).json({ ok: false, error: 'کدی برای این شماره/ایمیل درخواست نشده است' });
    if (Date.now() > row.expires) {
      otpStore.delete(key);
      return res.status(400).json({ ok: false, error: 'کد منقضی شده است (اعتبار ۳ دقیقه). دوباره ارسال کنید' });
    }
    if (row.attempts >= 5) {
      otpStore.delete(key);
      return res.status(429).json({ ok: false, error: 'تعداد تلاش‌های مجاز تمام شد. دوباره کد درخواست کنید.' });
    }
    if (row.code !== code) {
      row.attempts = (row.attempts || 0) + 1;
      if (row.attempts >= 5) otpStore.delete(key);
      return res.status(400).json({ ok: false, error: 'کد تأیید نادرست است', attemptsRemaining: Math.max(0, 5 - row.attempts) });
    }
    otpStore.delete(key);
    return res.json({ ok: true, verified: true });
  } catch (err) {
    console.error('OTP verification failed:', err.message);
    return res.status(503).json({ ok: false, error: 'بررسی کد تأیید انجام نشد؛ دوباره تلاش کنید.' });
  }
});

const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
  'gemini-3.5-flash',
  'gemini-2.0-flash'
];
const GEMINI_VISION_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
  'gemini-3.5-flash',
  'gemini-2.0-flash'
];


app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    openai: !!(process.env.OPENAI_API_KEY && String(process.env.OPENAI_API_KEY).length > 20),
    gemini: !!(process.env.GEMINI_API_KEY && String(process.env.GEMINI_API_KEY).length > 10),
    horde: !!(process.env.AI_HORDE_API_KEY && String(process.env.AI_HORDE_API_KEY).length > 5 && process.env.AI_HORDE_API_KEY !== '0000000000'),
    hf: !!(process.env.HF_TOKEN && String(process.env.HF_TOKEN).length > 5)
  });
});


function normalizeUsageRequestId(value) {
  if(value===undefined||value===null||value==='') return require('crypto').randomUUID();
  if(typeof value!=='string') return null;
  const normalized=value.trim();
  if(!normalized||normalized.length>1000000) return null;
  return normalized;
}

async function refundUserQuotaReservation(userId, metric, idempotencyKey) {
  if (!idempotencyKey || !pgPool || !dbReady) return false;
  const client=await pgPool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(userId)+':usage:'+metric]);
    const removed=await client.query(
      'DELETE FROM kavosh_usage_events WHERE user_id=$1 AND metric=$2 AND idempotency_key=$3 RETURNING id',
      [userId,metric,idempotencyKey]
    );
    await client.query('COMMIT');
    return removed.rowCount===1;
  } catch(e) {
    await client.query('ROLLBACK').catch(()=>{});
    throw e;
  } finally { client.release(); }
}

async function consumeUserQuota(userId, metric, quantity, idempotencyKey) {
  if (!pgPool || !dbReady) throw new Error('database_unavailable');
  const client=await pgPool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(userId)+':usage:'+metric]);
    let duplicate=false;
    if(idempotencyKey){
      const prior=await client.query('SELECT id FROM kavosh_usage_events WHERE user_id=$1 AND metric=$2 AND idempotency_key=$3',[userId,metric,idempotencyKey]);
      duplicate=prior.rows.length>0;
    }
    const ent=await client.query(`SELECT p.quotas FROM kavosh_user_entitlements e
      JOIN kavosh_plan_catalog p ON p.plan_id=e.plan_id
      WHERE e.user_id=$1 AND e.status='active' AND e.starts_at<=NOW()
      AND (e.expires_at IS NULL OR e.expires_at>NOW())
      ORDER BY e.starts_at DESC LIMIT 1`,[userId]);
    const free=await client.query("SELECT quotas FROM kavosh_plan_catalog WHERE plan_id='free' AND active=TRUE");
    const quotas=(ent.rows[0]||free.rows[0]||{}).quotas||{};
    const limit=Number(quotas[metric]||0);
    const usedQ=await client.query("SELECT COALESCE(SUM(quantity),0)::int AS used FROM kavosh_usage_events WHERE user_id=$1 AND metric=$2 AND created_at>=CASE WHEN metric IN ('chat','image','video_edit') THEN date_trunc('day',NOW()) ELSE date_trunc('month',NOW()) END",[userId,metric]);
    const used=Number(usedQ.rows[0].used);
    if(duplicate){
      await client.query('COMMIT');
      return {ok:false,duplicate:true,limit,used,remaining:Math.max(0,limit-used)};
    }
    if(used+quantity>limit){await client.query('ROLLBACK');return {ok:false,limit,used,remaining:Math.max(0,limit-used)};}
    await client.query('INSERT INTO kavosh_usage_events(user_id,metric,quantity,idempotency_key) VALUES($1,$2,$3,$4)',[userId,metric,quantity,idempotencyKey||null]);
    await client.query('COMMIT');
    return {ok:true,duplicate:false,limit,used:used+quantity,remaining:Math.max(0,limit-used-quantity)};
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}
  finally{client.release();}
}
app.post('/api/groq', requireUserSession, async (req, res) => {
  try {
    const requestId=normalizeUsageRequestId(req.body&&req.body.requestId);
    if(!requestId)return res.status(400).json({error:{message:'شناسه درخواست معتبر نیست.'}});
    const apiKey = process.env.GEMINI_API_KEY || '';

    const messages = Array.isArray(req.body&&req.body.messages) ? req.body.messages.slice(-60) : [];
    if(!messages.length)return res.status(400).json({error:{message:'حداقل یک پیام لازم است.'}});
    for(const message of messages){
      if(!message||!['system','user','assistant'].includes(message.role))return res.status(400).json({error:{message:'ساختار پیام معتبر نیست.'}});
      if(typeof message.content==='string'&&message.content.length>30000)return res.status(413).json({error:{message:'متن پیام بیش از حد طولانی است.'}});
    }
    const imageInputs=[];
    for(const message of messages){
      if(Array.isArray(message.content)){
        for(const part of message.content){
          const inline=part&&(part.inline_data||part.inlineData);
          if(inline)imageInputs.push({data:inline.data,mime:inline.mime_type||inline.mimeType||'image/jpeg'});
        }
      }
      if(Array.isArray(message.images))for(const image of message.images)imageInputs.push(image||{});
    }
    if(Array.isArray(req.body.images))for(const image of req.body.images)imageInputs.push(image||{});
    if(imageInputs.length>4)return res.status(413).json({error:{message:'حداکثر ۴ تصویر در هر درخواست مجاز است.'}});
    let totalImageBytes=0;
    for(const image of imageInputs){
      let data=image.data||image.base64||'';
      let mime=String(image.mime||image.mimeType||image.mime_type||'image/jpeg').toLowerCase().split(';')[0];
      if(typeof data!=='string')return res.status(400).json({error:{message:'داده تصویر معتبر نیست.'}});
      if(data.startsWith('data:')){
        const match=data.match(/^data:([^;]+);base64,(.+)$/s);
        if(!match)return res.status(400).json({error:{message:'ساختار تصویر معتبر نیست.'}});
        mime=match[1].toLowerCase();data=match[2];
      }
      if(!['image/jpeg','image/png','image/webp','image/gif'].includes(mime)||
         data.length<8||data.length>Math.ceil(8*1024*1024/3)*4+4||
         !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data))
        return res.status(400).json({error:{message:'نوع یا داده تصویر پشتیبانی نمی‌شود.'}});
      const bytes=Buffer.from(data,'base64');
      if(!bytes.length||bytes.length>8*1024*1024||bytes.toString('base64')!==data)
        return res.status(413).json({error:{message:'حجم یا کدگذاری تصویر معتبر نیست.'}});
      const validSignature=mime==='image/jpeg'?bytes.length>=3&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff:
        mime==='image/png'?bytes.length>=8&&bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')):
        mime==='image/webp'?bytes.length>=12&&bytes.subarray(0,4).toString('ascii')==='RIFF'&&bytes.subarray(8,12).toString('ascii')==='WEBP':
        bytes.length>=6&&['GIF87a','GIF89a'].includes(bytes.subarray(0,6).toString('ascii'));
      if(!validSignature)return res.status(400).json({error:{message:'امضای فایل با نوع تصویر انتخاب‌شده مطابقت ندارد.'}});
      totalImageBytes+=bytes.length;
      if(totalImageBytes>16*1024*1024)return res.status(413).json({error:{message:'مجموع حجم تصاویر نباید بیشتر از ۱۶ مگابایت باشد.'}});
    }
    const metered=await consumeUserQuota(req.auth.userId,'chat',1,requestId);
    if(!metered.ok)return res.status(metered.duplicate?409:429).json({error:{message:metered.duplicate?'این درخواست قبلاً ثبت شده است.':'سهمیه گفتگوی ماهانه تمام شده است.'},usage:metered});
    const contents = [];
    let systemText = '';
    const bodyImages = Array.isArray(req.body.images) ? req.body.images : [];

    function partsFromMessage(m) {
      const parts = [];
      if (typeof m.content === 'string' && m.content) {
        parts.push({ text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (!p) continue;
          if (typeof p === 'string') parts.push({ text: p });
          else if (p.type === 'text' && p.text) parts.push({ text: p.text });
          else if (p.text) parts.push({ text: p.text });
          else if (p.inline_data || p.inlineData) {
            const inline = p.inline_data || p.inlineData;
            parts.push({
              inline_data: {
                mime_type: inline.mime_type || inline.mimeType || 'image/jpeg',
                data: inline.data
              }
            });
          }
        }
      }
      if (Array.isArray(m.images)) {
        for (const img of m.images) {
          if (!img) continue;
          let data = img.data || img.base64 || '';
          let mime = img.mimeType || img.mime_type || 'image/jpeg';
          if (typeof data === 'string' && data.startsWith('data:')) {
            const m2 = data.match(/^data:([^;]+);base64,(.+)$/);
            if (m2) { mime = m2[1]; data = m2[2]; }
          }
          if (data) parts.push({ inline_data: { mime_type: mime, data } });
        }
      }
      if (!parts.length) parts.push({ text: '' });
      return parts;
    }

    for (const m of messages) {
      if (m.role === 'system') systemText += (m.content || '') + '\n';
      else if (m.role === 'user') contents.push({ role: 'user', parts: partsFromMessage(m) });
      else if (m.role === 'assistant') contents.push({ role: 'model', parts: [{ text: typeof m.content === 'string' ? m.content : '' }] });
    }

    // تصاویر سطح بالا (از کلاینت) به آخرین پیام user بچسبد
    if (bodyImages.length && contents.length) {
      let lastUser = null;
      for (let i = contents.length - 1; i >= 0; i--) {
        if (contents[i].role === 'user') { lastUser = contents[i]; break; }
      }
      if (lastUser) {
        for (const img of bodyImages) {
          let data = img.data || img.base64 || '';
          let mime = img.mimeType || img.mime_type || 'image/jpeg';
          if (typeof data === 'string' && data.startsWith('data:')) {
            const m2 = data.match(/^data:([^;]+);base64,(.+)$/);
            if (m2) { mime = m2[1]; data = m2[2]; }
          }
          if (data) lastUser.parts.push({ inline_data: { mime_type: mime, data } });
        }
      }
    }

    systemText += '\n\nپروتکل کیفیت پاسخ کاوش: پاسخ را به زبان کاربر و متناسب با سطح او بنویس. واقعیت، حدس و نظر را از هم جدا کن. اگر از پاسخ مطمئن نیستی صریح بگو و اطلاعات نساز. در پرسش‌های مبهم فقط یک سؤال روشن‌کننده ضروری بپرس. در موضوعات پزشکی، حقوقی و مالی با احتیاط و بدون ادعای تخصص پاسخ بده. اگر کاربر منبع، تاریخ یا داده به‌روز می‌خواهد و ابزار دسترسی نداری، محدودیت را روشن کن و وانمود نکن جست‌وجو کرده‌ای. برای محاسبات، مراحل و واحدها را کنترل کن. به فایل یا تصویر فقط بر اساس محتوایی که واقعاً دریافت کرده‌ای استناد کن.\n';
    if (systemText && contents.length && contents[0].role === 'user') {
      const firstText = contents[0].parts.find(p => p.text != null);
      if (firstText) firstText.text = systemText.trim() + '\n\n' + (firstText.text || '');
      else contents[0].parts.unshift({ text: systemText.trim() });
    }

    const body = {
      contents: contents.length ? contents : [{ role: 'user', parts: [{ text: 'سلام' }] }],
      generationConfig: {
        temperature: req.body.temperature || 0.7,
        maxOutputTokens: Math.min(Number(req.body.max_tokens || req.body.maxOutputTokens || 4096), 65536)
      }
    };

    // اگر تصویر/فایل هست، مدل‌های vision را اولویت بده
    const hasVision = bodyImages.length > 0 || contents.some(c =>
      (c.parts || []).some(p => p.inline_data || p.inlineData)
    );
    // Prefer OpenAI for chat (including vision) when a server-side key is configured.
    // If OpenAI is unavailable or rejects the request, continue through the existing Gemini fallback.
    const openaiKey = process.env.OPENAI_API_KEY;
    if (openaiKey) {
      try {
        const openaiInput = messages.map((message) => {
          const content = [];
          const addImage = (image) => {
            if (!image) return;
            let data = image.data || image.base64 || '';
            let mime = String(image.mime || image.mimeType || image.mime_type || 'image/jpeg').toLowerCase().split(';')[0];
            if (typeof data !== 'string' || !data) return;
            if (data.startsWith('data:')) {
              const match = data.match(/^data:([^;]+);base64,(.+)$/s);
              if (!match) return;
              mime = match[1].toLowerCase();
              data = match[2];
            }
            content.push({ type: 'input_image', image_url: 'data:' + mime + ';base64,' + data });
          };
          if (typeof message.content === 'string' && message.content) {
            content.push({ type: 'input_text', text: message.content });
          } else if (Array.isArray(message.content)) {
            for (const part of message.content) {
              if (typeof part === 'string') content.push({ type: 'input_text', text: part });
              else if (part && (part.text || part.type === 'text')) {
                content.push({ type: 'input_text', text: String(part.text || '') });
              } else if (part && (part.inline_data || part.inlineData)) {
                const inline = part.inline_data || part.inlineData;
                addImage({ data: inline.data, mime: inline.mime_type || inline.mimeType });
              }
            }
          }
          if (Array.isArray(message.images)) message.images.forEach(addImage);
          if (!content.length) content.push({ type: 'input_text', text: '' });
          return { role: message.role === 'assistant' ? 'assistant' : message.role === 'system' ? 'developer' : 'user', content };
        });
        if (bodyImages.length) {
          let lastUserInput = null;
          for (let i = openaiInput.length - 1; i >= 0; i--) {
            if (openaiInput[i].role === 'user') { lastUserInput = openaiInput[i]; break; }
          }
          if (lastUserInput) {
            for (const image of bodyImages) {
              let data = image.data || image.base64 || '';
              let mime = image.mime || image.mimeType || image.mime_type || 'image/jpeg';
              if (typeof data === 'string' && data.startsWith('data:')) {
                const match = data.match(/^data:([^;]+);base64,(.+)$/s);
                if (match) { mime = match[1]; data = match[2]; }
              }
              if (data) lastUserInput.content.push({ type: 'input_image', image_url: 'data:' + mime + ';base64,' + data });
            }
          }
        }
        const openaiInstructions = messages.filter(m => m.role === 'system')
          .map(m => typeof m.content === 'string' ? m.content : '')
          .filter(Boolean).join('\n\n');
        const openaiResponse = await fetch('https://api.openai.com/v1/responses', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + openaiKey },
          body: JSON.stringify({
            model: process.env.OPENAI_CHAT_MODEL || 'gpt-6.3-astra',
            instructions: (openaiInstructions ? openaiInstructions + '\n\n' : '') +
              'پروتکل کیفیت پاسخ کاوش: به زبان کاربر پاسخ بده؛ واقعیت، حدس و نظر را جدا کن؛ اطلاعات نساز و در صورت نداشتن اطمینان صریح بگو. در موضوعات پزشکی، حقوقی و مالی محتاط باش.',
            input: openaiInput.filter(m => m.role !== 'developer'),
            max_output_tokens: Math.min(Number(req.body.max_tokens || req.body.maxOutputTokens || 4096), 16384)
          }),
          signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(120000) : undefined
        });
        const openaiData = await openaiResponse.json().catch(() => ({}));
        if (openaiResponse.ok) {
          const answer = openaiData.output_text || (openaiData.output || [])
            .flatMap(item => item.content || [])
            .filter(part => part.type === 'output_text' && part.text)
            .map(part => part.text).join('\n');
          if (answer) return res.json({ choices: [{ message: { role: 'assistant', content: answer } }] });
          console.warn('OpenAI chat returned an empty response; falling back to Gemini.');
        } else {
          console.warn('OpenAI chat request failed; falling back to Gemini. HTTP', openaiResponse.status);
        }
      } catch (openaiError) {
        console.warn('OpenAI chat unavailable; falling back to Gemini:', openaiError.message);
      }
    }

    const requested = (req.body.model || '').trim();
    const modelsToTry = [];
    if (hasVision) {
      for (const m of GEMINI_VISION_MODELS) if (!modelsToTry.includes(m)) modelsToTry.push(m);
    }
    if (requested && requested !== 'auto' && !modelsToTry.includes(requested)) {
      modelsToTry.unshift(requested);
    }
    for (const m of GEMINI_MODELS) {
      if (!modelsToTry.includes(m)) modelsToTry.push(m);
    }

    // دستور صریح برای خواندن تصویر/فایل
    if (hasVision && contents.length) {
      let lastUser = null;
      for (let i = contents.length - 1; i >= 0; i--) {
        if (contents[i].role === 'user') { lastUser = contents[i]; break; }
      }
      if (lastUser) {
        const guide = 'IMPORTANT: The user attached an image or file. You MUST look at the attached image/file content and answer based on what you actually see/read. Describe relevant details. Do not say you cannot view images.';
        const textPart = lastUser.parts.find(p => p.text != null);
        if (textPart) textPart.text = guide + '\n\n' + (textPart.text || '');
        else lastUser.parts.unshift({ text: guide });
        // تصویر را قبل از متن بگذار تا مدل بهتر ببیند
        lastUser.parts.sort((a, b) => {
          const ai = (a.inline_data || a.inlineData) ? 0 : 1;
          const bi = (b.inline_data || b.inlineData) ? 0 : 1;
          return ai - bi;
        });
      }
    }

    if (!apiKey) {
      await refundUserQuotaReservation(req.auth.userId,'chat',requestId);
      return res.status(503).json({ error: { message: 'OpenAI در دسترس نبود و GEMINI_API_KEY نیز برای سرویس پشتیبان تنظیم نشده است.' } });
    }

    let lastError = null;
    let providerResponded = false;
    for (const model of modelsToTry.slice(0, 4)) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(120000) : undefined
        });
        providerResponded = true;
        const data = await response.json();

        if (response.ok) {
          const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
          if (text) {
            return res.json({
              choices: [{ message: { role: 'assistant', content: text } }]
            });
          }
          lastError = { message: `Empty response from ${model}` };
          continue;
        }

        const errMsg = data.error?.message || JSON.stringify(data);
        lastError = { message: errMsg };

        if (
          errMsg.includes('high demand') ||
          errMsg.includes('RESOURCE_EXHAUSTED') ||
          errMsg.includes('unavailable') ||
          errMsg.includes('no longer available') ||
          errMsg.includes('not found') ||
          errMsg.includes('not supported') ||
          errMsg.includes('is not found') ||
          response.status === 404 ||
          response.status === 429 ||
          response.status === 503
        ) continue;

        return res.status(response.status).json({ error: { message: errMsg } });
      } catch (e) {
        lastError = { message: e.message };
      }
    }

    if(providerResponded) await refundUserQuotaReservation(req.auth.userId,'chat',requestId);
    return res.status(503).json({
      error: { message: lastError?.message || 'All Gemini models unavailable' }
    });
  } catch (error) {
    res.status(500).json({ error: { message: error.message || 'Proxy error' } });
  }
});

// Gateway configuration is intentionally separate from payment execution.
// This endpoint exposes readiness only; it never exposes merchant secrets.
app.get('/api/payment/gateways/status', requireUserSession, async (req, res) => {
  try {
    const gateways = await paymentGatewayRotation.getStatus(pgPool, dbReady);
    return res.json({ ok: true, rotationEnabled: paymentGatewayRotation.rotationEnabled(), gateways });
  } catch (error) {
    console.error('Payment gateway status failed:', error.message);
    return res.status(503).json({ ok: false, error: 'وضعیت درگاه‌ها فعلاً در دسترس نیست.' });
  }
});

// ==================== درگاه SEP — fail-closed until durable payment intents ====================
// The legacy SEP implementation trusted client-supplied amounts and kept payment state
// only in process memory. It is intentionally disabled until the durable, owner-bound
// payment-intent + exact-amount verification migration is complete.
const SEP_TOKEN_URL = process.env.SEP_TOKEN_URL || 'https://sep.shaparak.ir/onlinepg/onlinepg';
const SEP_PAYMENT_URL = process.env.SEP_PAYMENT_URL || 'https://sep.shaparak.ir/OnlinePG/OnlinePG';
const SEP_VERIFY_URL = process.env.SEP_VERIFY_URL || 'https://sep.shaparak.ir/verifyTxnRandomSessionkey/ipg/VerifyTransaction';

function sepPaymentsUnavailable(res) {
  const hasTerminal = Boolean(String(process.env.SEP_TERMINAL_ID || '').trim());
  return res.status(503).json({
    ok: false,
    configured: hasTerminal,
    ready: false,
    error: hasTerminal
      ? 'تنظیمات ترمینال دریافت شده، اما اتصال نهایی و آزمون امن درگاه هنوز فعال نشده است.'
      : 'درگاه سپ هنوز آماده نیست؛ پس از دریافت ترمینال آیدی از سپ، مقدار SEP_TERMINAL_ID را در Environment سرویس Render ثبت می‌کنیم.'
  });
}

// Fail closed until the merchant Terminal ID and the final SEP verification flow are configured.
// Never accept client-side amounts or mark a transaction paid from a browser callback.
app.post('/api/payment/sep/create', requireUserSession, (req, res) => {
  return sepPaymentsUnavailable(res);
});

app.all('/api/payment/sep/callback', (req, res) => {
  return res.status(503).send('SEP payment integration is not configured');
});

app.get('/api/payment/sep/status', requireUserSession, (req, res) => {
  return sepPaymentsUnavailable(res);
});

app.post('/api/audio/transcribe', requireUserSession, async (req,res) => {
  let requestId=null, quotaReserved=false, providerResponded=false;
  try {
    if (!(await consumeAuthLimit('ai_audio_transcribe', req.auth.userId, 1000000, 10 * 1000)))
      return res.status(429).json({ok:false,error:'تعداد درخواست‌های تبدیل صوت در ۱۵ دقیقه بیش از حد مجاز است.'});
    const body=req.body||{};
    let data=String(body.data||body.base64||'');
    let mime=String(body.mimeType||body.mime_type||'audio/webm').toLowerCase().split(';')[0];
    const allowed=['audio/webm','audio/wav','audio/x-wav','audio/mpeg','audio/mp3','audio/mp4','audio/m4a','audio/ogg','audio/flac'];
    if(data.startsWith('data:')){
      const match=data.match(/^data:([^;]+);base64,(.+)$/s);
      if(!match)return res.status(400).json({ok:false,error:'فرمت فایل صوتی معتبر نیست.'});
      mime=match[1].toLowerCase();data=match[2];
    }
    if(!allowed.includes(mime)||data.length<16||data.length>Math.ceil(8*1024*1024/3)*4+4||
       !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data))
      return res.status(400).json({ok:false,error:'نوع یا محتوای فایل صوتی پشتیبانی نمی‌شود.'});
    const buffer=Buffer.from(data,'base64');
    if(buffer.length>8*1024*1024)return res.status(413).json({ok:false,error:'حداکثر حجم فایل صوتی ۸ مگابایت است.'});
    if(buffer.length<16||buffer.toString('base64')!==data)
      return res.status(400).json({ok:false,error:'دادهٔ Base64 فایل صوتی معتبر نیست.'});
    const isWebm=buffer.length>=4&&buffer.subarray(0,4).equals(Buffer.from('1a45dfa3','hex'));
    const isWav=buffer.length>=12&&buffer.subarray(0,4).toString('ascii')==='RIFF'&&buffer.subarray(8,12).toString('ascii')==='WAVE';
    const isMp4=buffer.length>=12&&buffer.subarray(4,8).toString('ascii')==='ftyp';
    const isOgg=buffer.length>=4&&buffer.subarray(0,4).toString('ascii')==='OggS';
    const isFlac=buffer.length>=4&&buffer.subarray(0,4).toString('ascii')==='fLaC';
    const isMp3=buffer.length>=3&&buffer.subarray(0,3).toString('ascii')==='ID3'||
      buffer.length>=2&&buffer[0]===0xff&&(buffer[1]&0xe0)===0xe0;
    const signatureOk=mime==='audio/webm'?isWebm:
      (mime==='audio/wav'||mime==='audio/x-wav')?isWav:
      (mime==='audio/mpeg'||mime==='audio/mp3')?isMp3:
      (mime==='audio/mp4'||mime==='audio/m4a')?isMp4:
      mime==='audio/ogg'?isOgg:mime==='audio/flac'&&isFlac;
    if(!signatureOk)return res.status(400).json({ok:false,error:'امضای محتوای فایل با نوع صوتی انتخاب‌شده مطابقت ندارد.'});
    const key=process.env.GEMINI_API_KEY;
    if(!key)return res.status(503).json({ok:false,error:'سرویس تبدیل صوت آماده نیست.'});
    requestId=normalizeUsageRequestId(body.requestId);
    if(!requestId)return res.status(400).json({ok:false,error:'شناسه درخواست معتبر نیست.'});
    const meter=await consumeUserQuota(req.auth.userId,'audio',1,requestId);
    if(!meter.ok)return res.status(meter.duplicate?409:429).json({ok:false,error:meter.duplicate?'این درخواست قبلاً ثبت شده است.':'سهمیه تبدیل صوت ماهانه تمام شده است.',usage:meter});
    quotaReserved=true;
    const response=await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key='+encodeURIComponent(key),{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({contents:[{role:'user',parts:[
        {text:'Transcribe the provided audio accurately. Preserve the spoken language and do not summarize. Return only the transcript.'},
        {inline_data:{mime_type:mime,data}}
      ]}],generationConfig:{temperature:0.1,maxOutputTokens:8192}}),
      signal:typeof AbortSignal!=='undefined'&&AbortSignal.timeout?AbortSignal.timeout(90000):undefined
    });
    providerResponded=true;
    const result=await response.json().catch(()=>({}));
    if(!response.ok){await refundUserQuotaReservation(req.auth.userId,'audio',requestId);quotaReserved=false;return res.status(response.status===429?429:502).json({ok:false,error:result.error&&result.error.message||'تبدیل صوت ناموفق بود.'});}
    const transcript=(result.candidates&&result.candidates[0]&&result.candidates[0].content&&result.candidates[0].content.parts||[]).map(p=>p.text||'').join('').trim();
    if(!transcript){await refundUserQuotaReservation(req.auth.userId,'audio',requestId);quotaReserved=false;return res.status(502).json({ok:false,error:'متنی از فایل صوتی استخراج نشد.'});}
    res.json({ok:true,transcript,usage:{metric:'audio',used:meter.used,remaining:meter.remaining}});
  }catch(error){if(quotaReserved&&providerResponded&&requestId){try{await refundUserQuotaReservation(req.auth.userId,'audio',requestId);}catch(_){}}console.error('Audio transcription failed:',error.message);res.status(503).json({ok:false,error:'تبدیل صوت در حال حاضر در دسترس نیست.'});}
});

app.post('/api/image', requireUserSession, async (req, res) => {
  let requestId=null, quotaReserved=false, providerResponded=false;
  try {
    if (!(await consumeAuthLimit('ai_image_generate', req.auth.userId, 1000000, 10 * 1000)))
      return res.status(429).json({ok:false,error:'تعداد درخواست‌های تولید تصویر در ۱۵ دقیقه بیش از حد مجاز است.'});
    const prompt = (req.body && (req.body.prompt || req.body.text)) || '';
    let cleanPrompt = String(prompt).trim().slice(0, 400);
    if (!cleanPrompt) return res.status(400).json({ error: 'prompt is required' });

    // حذف دستورات فارسی/انگلیسی ساخت تصویر
    cleanPrompt = cleanPrompt
      .replace(/^(لطفاً?\s*)?/i, '')
      .replace(/^(یک\s+)?(عکس|تصویر|نقاشی|عکس\s+از|تصویر\s+از)\s*/i, '')
      .replace(/^(بکش|بساز|بده|draw|generate|create|make|paint)\s*(me\s+)?(an?\s+)?(image\s+of\s+)?/i, '')
      .replace(/\s*(بکش|بساز|برایم|please)\s*$/i, '')
      .trim() || cleanPrompt;

    // واژه‌های رایج فارسی → انگلیسی (مدل‌های رایگان با انگلیسی دقیق‌ترند)
    const faMap = {
      'گربه': 'cat', 'سگ': 'dog', 'اسب': 'horse', 'پرنده': 'bird', 'ماهی': 'fish',
      'مبل': 'sofa', 'صندلی': 'chair', 'میز': 'table', 'اتاق': 'room', 'خانه': 'house',
      'ماشین': 'car', 'خودرو': 'car', 'هواپیما': 'airplane', 'کشتی': 'ship',
      'درخت': 'tree', 'گل': 'flower', 'کوه': 'mountain', 'دریا': 'sea', 'آسمان': 'sky',
      'خورشید': 'sun', 'ماه': 'moon', 'ستاره': 'star', 'شب': 'night', 'روز': 'day',
      'مرد': 'man', 'زن': 'woman', 'کودک': 'child', 'بچه': 'child',
      'کتاب': 'book', 'کامپیوتر': 'computer', 'گوشی': 'phone',
      'غذا': 'food', 'سیب': 'apple', 'نان': 'bread', 'چای': 'tea', 'قهوه': 'coffee',
      'شهر': 'city', 'خیابان': 'street', 'پارک': 'park', 'جنگل': 'forest',
      'روی': 'on', 'زیر': 'under', 'کنار': 'beside', 'با': 'with', 'بدون': 'without',
      'بزرگ': 'large', 'کوچک': 'small', 'قرمز': 'red', 'آبی': 'blue', 'سبز': 'green',
      'زرد': 'yellow', 'سیاه': 'black', 'سفید': 'white', 'نارنجی': 'orange',
      'واقعی': 'photorealistic', 'کارتونی': 'cartoon', 'انیمه': 'anime'
    };
    let englishHint = cleanPrompt;
    try {
      // اگر حروف فارسی دارد، واژه‌های شناخته‌شده را ترجمه کن
      if (/[\u0600-\u06FF]/.test(cleanPrompt)) {
        let translated = cleanPrompt;
        const keys = Object.keys(faMap).sort((a, b) => b.length - a.length);
        for (const fa of keys) {
          translated = translated.split(fa).join(faMap[fa]);
        }
        // حذف باقی‌مانده نویسه‌های فارسی اضافی که ترجمه نشدند (اختیاری: نگه دار)
        englishHint = translated.replace(/[\u0600-\u06FF]+/g, ' ').replace(/\s+/g, ' ').trim() || cleanPrompt;
      }
    } catch (e) {
      englishHint = cleanPrompt;
    }

    // پرامپت متمرکز روی موضوع — بدون اضافه کردن موضوع نامرتبط
    const finalPrompt = [
      englishHint,
      'highly detailed',
      'sharp focus',
      'accurate depiction of the exact subject requested',
      'do not change the subject',
      'single clear scene'
    ].join(', ');

    let reqW = Math.min(Math.max(parseInt(req.body.width || 512, 10) || 512, 256), 768);
    let reqH = Math.min(Math.max(parseInt(req.body.height || 512, 10) || 512, 256), 768);

    const errors = [];
    const hordeKey = process.env.AI_HORDE_API_KEY || process.env.HORDE_API_KEY || '';
    const hfToken = process.env.HF_TOKEN || '';
    const geminiKey = process.env.GEMINI_API_KEY || '';
    const openaiKey = process.env.OPENAI_API_KEY || '';

    if ((!hordeKey || hordeKey === '0000000000') && !hfToken && !geminiKey && !openaiKey) {
      return res.status(500).json({ error: 'هیچ کلید تصویرسازی تنظیم نشده', hint: 'OPENAI_API_KEY یا GEMINI_API_KEY یا AI_HORDE_API_KEY' });
    }
    requestId=normalizeUsageRequestId(req.body&&req.body.requestId);
    if(!requestId)return res.status(400).json({error:'شناسه درخواست معتبر نیست.'});
    const metered=await consumeUserQuota(req.auth.userId,'image',1,requestId);
    if(!metered.ok)return res.status(metered.duplicate?409:429).json({error:metered.duplicate?'این درخواست قبلاً ثبت شده است.':'سهمیه ساخت تصویر ماهانه تمام شده است.',usage:metered});

    quotaReserved=true;
    const isGeneratedImageValid=(buffer,mime)=>{
      if(!Buffer.isBuffer(buffer)||buffer.length<500||buffer.length>12*1024*1024)return false;
      if(mime==='image/png')return buffer.length>=8&&buffer.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
      if(mime==='image/jpeg')return buffer.length>=3&&buffer[0]===0xff&&buffer[1]===0xd8&&buffer[2]===0xff;
      if(mime==='image/webp')return buffer.length>=12&&buffer.subarray(0,4).toString('ascii')==='RIFF'&&buffer.subarray(8,12).toString('ascii')==='WEBP';
      return false;
    };
    const withTimeout = (ms) =>
      (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(ms) : undefined;

    // ===== 1) OpenAI GPT Image (اولویت اول در صورت تنظیم کلید) =====
    if (openaiKey) {
      try {
        const openaiResponse = await fetch('https://api.openai.com/v1/images/generations', {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer ' + openaiKey,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2.6-flare',
            prompt: finalPrompt,
            n: 1,
            size: '1024x1024',
            quality: 'medium',
            output_format: 'png'
          }),
          signal: withTimeout(90000)
        });
        providerResponded = true;
        const openaiData = await openaiResponse.json().catch(() => ({}));
        if (!openaiResponse.ok) {
          const message = openaiData.error && openaiData.error.message || ('HTTP ' + openaiResponse.status);
          errors.push('OpenAI: ' + String(message).slice(0, 220));
        } else {
          const encoded = openaiData.data && openaiData.data[0] && openaiData.data[0].b64_json;
          if (typeof encoded === 'string' && encoded.length <= Math.ceil(12 * 1024 * 1024 / 3) * 4 + 4 &&
              /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
            const imageBytes = Buffer.from(encoded, 'base64');
            if (imageBytes.toString('base64') === encoded && isGeneratedImageValid(imageBytes, 'image/png')) {
              return res.json({ url: 'data:image/png;base64,' + encoded, provider: 'openai:gpt-image-2.6-flare' });
            }
          }
          errors.push('OpenAI: پاسخ موفق بود اما تصویر PNG معتبر دریافت نشد.');
        }
      } catch (error) {
        errors.push('OpenAI: ' + String(error.message || error).slice(0, 180));
      }
    }

    // ===== 2) AI Horde =====
    if (hordeKey && hordeKey !== '0000000000') {
      try {
        const submitRes = await fetch('https://stablehorde.net/api/v2/generate/async', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            apikey: hordeKey,
            'Client-Agent': 'KavoshAI3:1.0:kavosh-ai-3.ir'
          },
          body: JSON.stringify({
            prompt: finalPrompt,
            params: {
              width: Math.min(reqW, 512),
              height: Math.min(reqH, 512),
              steps: 15,
              cfg_scale: 7,
              n: 1,
              sampler_name: 'k_euler'
            },
            nsfw: false,
            censor_nsfw: true,
            models: ['stable_diffusion'],
            r2: true,
            slow_workers: true
          }),
          signal: withTimeout(12000)
        });
        providerResponded=true;
        const submitData = await submitRes.json().catch(() => ({}));
        if (submitRes.ok && submitData.id) {
          // تا ~18ث صبر کن اگر زود آماده شد
          for (let i = 0; i < 6; i++) {
            await new Promise(r => setTimeout(r, 3000));
            try {
              const stRes = await fetch('https://stablehorde.net/api/v2/generate/check/' + submitData.id, {
                headers: { apikey: hordeKey, 'Client-Agent': 'KavoshAI3:1.0:kavosh-ai-3.ir' },
                signal: withTimeout(8000)
              });
              providerResponded=true;
              const st = await stRes.json().catch(() => ({}));
              if (st.done) {
                const st2 = await fetch('https://stablehorde.net/api/v2/generate/status/' + submitData.id, {
                  headers: { apikey: hordeKey, 'Client-Agent': 'KavoshAI3:1.0:kavosh-ai-3.ir' },
                  signal: withTimeout(10000)
                });
                providerResponded=true;
                const done = await st2.json().catch(() => ({}));
                const imageUrl = done.generations && done.generations[0] && (done.generations[0].img || done.generations[0].url);
                if (imageUrl) {
                  return res.json({ url: imageUrl, provider: 'ai-horde' });
                }
              }
            } catch (e) {
              errors.push('horde-check: ' + (e.message || e));
            }
          }
          // Bind the provider job to its creator with a signed, stateless token.
          const jobSecret = runtimeAuthSecret;
          if (jobSecret.length < 32) throw new Error('Image job signing secret is unavailable');
          const jobPayload = Buffer.from(JSON.stringify({ h: String(submitData.id), u: String(req.auth.userId) })).toString('base64url');
          const jobSignature = require('crypto').createHmac('sha256', jobSecret).update(jobPayload).digest('base64url');
          return res.json({
            status: 'pending',
            jobId: 'horde_' + jobPayload + '.' + jobSignature,
            provider: 'ai-horde',
            message: 'در صف AI Horde — لطفاً ۱ تا ۳ دقیقه صبر کنید'
          });
        } else {
          errors.push('AIHorde submit: ' + JSON.stringify(submitData).slice(0, 200));
        }
      } catch (e) {
        errors.push('AIHorde: ' + (e.message || e));
      }
    }

    // ===== 3) Hugging Face =====
    if (hfToken) {
      const hfModels = [
        'black-forest-labs/FLUX.1-schnell',
        'stabilityai/stable-diffusion-xl-base-1.0'
      ];
      for (const model of hfModels) {
        try {
          const response = await fetch('https://api-inference.huggingface.co/models/' + model, {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + hfToken,
              'Content-Type': 'application/json',
              Accept: 'image/png'
            },
            signal: withTimeout(20000),
            body: JSON.stringify({
              inputs: finalPrompt,
              parameters: { width: Math.min(reqW, 512), height: Math.min(reqH, 512) }
            })
          });
          providerResponded=true;
          if (!response.ok) {
            const errT = await response.text().catch(() => '');
            errors.push('HF ' + model + ': ' + String(errT || response.status).slice(0, 140));
            continue;
          }
          const ctype = response.headers.get('content-type') || '';
          if (ctype.includes('application/json')) {
            const j = await response.json().catch(() => ({}));
            errors.push('HF ' + model + ': ' + JSON.stringify(j).slice(0, 140));
            continue;
          }
          const contentLength=Number(response.headers.get('content-length')||0);
          if(contentLength>12*1024*1024){errors.push('HF '+model+': image exceeds size limit');continue;}
          const buffer = Buffer.from(await response.arrayBuffer());
          const mime = ctype.includes('jpeg') ? 'image/jpeg' : ctype.includes('webp') ? 'image/webp' : 'image/png';
          if (!isGeneratedImageValid(buffer,mime)) {
            errors.push('HF ' + model + ': invalid or oversized image');
            continue;
          }
          const b64 = buffer.toString('base64');
          return res.json({ url: 'data:' + mime + ';base64,' + b64, provider: 'hf:' + model });
        } catch (e) {
          errors.push('HF ' + model + ': ' + (e.message || e));
        }
      }
    }

    // ===== 4) Gemini image (فقط مدل‌های معتبرتر) =====
    if (geminiKey) {
      const geminiModels = ['gemini-2.5-flash-image', 'gemini-2.0-flash-exp'];
      for (const model of geminiModels) {
        try {
          const gRes = await fetch(
            'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(geminiKey),
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: withTimeout(15000),
              body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: 'Generate an image: ' + finalPrompt }] }],
                generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
              })
            }
          );
          providerResponded=true;
          const gData = await gRes.json().catch(() => ({}));
          if (!gRes.ok) {
            errors.push('gemini:' + model + ': ' + String(gData.error?.message || gRes.status).slice(0, 160));
            continue;
          }
          const parts = (gData.candidates && gData.candidates[0] && gData.candidates[0].content && gData.candidates[0].content.parts) || [];
          for (const p of parts) {
            const b64 = (p.inlineData && p.inlineData.data) || (p.inline_data && p.inline_data.data);
            const mime = (p.inlineData && p.inlineData.mimeType) || (p.inline_data && p.inline_data.mime_type) || 'image/png';
            if (b64) {
              if(!['image/png','image/jpeg','image/webp'].includes(mime)||typeof b64!=='string'||b64.length>Math.ceil(12*1024*1024/3)*4+4||! /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b64)){errors.push('gemini:'+model+': invalid or oversized image payload');continue;}
              const imageBytes=Buffer.from(b64,'base64');
              if(imageBytes.toString('base64')!==b64||!isGeneratedImageValid(imageBytes,mime)){errors.push('gemini:'+model+': image signature or size invalid');continue;}
              return res.json({ url: 'data:' + mime + ';base64,' + b64, provider: 'gemini:' + model });
            }
          }
          errors.push('gemini:' + model + ': no image');
        } catch (e) {
          errors.push('gemini:' + model + ': ' + (e.message || e));
        }
      }
    }

    if(quotaReserved&&providerResponded){await refundUserQuotaReservation(req.auth.userId,'image',requestId);quotaReserved=false;}
    return res.status(500).json({
      error: 'ساخت تصویر ناموفق بود',
      details: errors.slice(0, 8).join(' | ')
    });
  } catch (err) {
    if(quotaReserved&&providerResponded&&requestId){try{await refundUserQuotaReservation(req.auth.userId,'image',requestId);}catch(_){}}
    console.error('image api', err);
    return res.status(500).json({ error: err.message || 'Image generation failed' });
  }
});

app.get('/api/image/job/:id', requireUserSession, async (req, res) => {
  try {
    if (!(await consumeAuthLimit('ai_image_job_poll', req.auth.userId, 1000000, 10 * 1000)))
      return res.status(429).json({status:'error',error:'تعداد بررسی وضعیت پردازش تصویر بیش از حد مجاز است.'});
    const id = String(req.params.id || '');
    const hordeKey = process.env.AI_HORDE_API_KEY || process.env.HORDE_API_KEY || '';
    const tokenMatch = id.match(/^horde_([A-Za-z0-9_-]{8,2048})\.([A-Za-z0-9_-]{40,64})$/);
    if (!tokenMatch) return res.status(404).json({ status: 'error', error: 'job not found — دوباره ساخت تصویر را بزنید' });
    const jobSecret = runtimeAuthSecret;
    if (jobSecret.length < 32) return res.status(503).json({status:'error',error:'بررسی مالکیت پردازش تصویر موقتاً ممکن نیست.'});
    const expectedSignature = require('crypto').createHmac('sha256', jobSecret).update(tokenMatch[1]).digest('base64url');
    if (!safeEqualText(expectedSignature, tokenMatch[2]))
      return res.status(404).json({status:'error',error:'job not found'});
    let jobPayload;
    try { jobPayload = JSON.parse(Buffer.from(tokenMatch[1], 'base64url').toString('utf8')); }
    catch (_) { return res.status(404).json({status:'error',error:'job not found'}); }
    if (!jobPayload || String(jobPayload.u || '') !== String(req.auth.userId) || !/^[A-Za-z0-9_-]{8,128}$/.test(String(jobPayload.h || '')))
      return res.status(404).json({status:'error',error:'job not found'});
    const hordeId = String(jobPayload.h);
    const withTimeout = (ms) =>
      (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(ms) : undefined;

    if (!hordeId) {
      return res.status(404).json({ status: 'error', error: 'job not found — دوباره ساخت تصویر را بزنید' });
    }
    if (!hordeKey || hordeKey === '0000000000') {
      return res.status(500).json({ status: 'error', error: 'AI_HORDE_API_KEY missing' });
    }

    const stRes = await fetch('https://stablehorde.net/api/v2/generate/check/' + encodeURIComponent(hordeId), {
      headers: { apikey: hordeKey, 'Client-Agent': 'KavoshAI3:1.0:kavosh-ai-3.ir' },
      signal: withTimeout(10000)
    });
    if (!stRes.ok) {
      return res.status(502).json({ status: 'error', error: 'وضعیت پردازش از AI Horde دریافت نشد.' });
    }
    const st = await stRes.json().catch(() => ({}));

    if (st.done) {
      const st2 = await fetch('https://stablehorde.net/api/v2/generate/status/' + encodeURIComponent(hordeId), {
        headers: { apikey: hordeKey, 'Client-Agent': 'KavoshAI3:1.0:kavosh-ai-3.ir' },
        signal: withTimeout(15000)
      });
      if (!st2.ok) {
        return res.status(502).json({ status: 'error', error: 'نتیجه پردازش از AI Horde دریافت نشد.' });
      }
      const done = await st2.json().catch(() => ({}));
      const imageUrl = done.generations && done.generations[0] && (done.generations[0].img || done.generations[0].url);
      if (imageUrl) {
        return res.json({ status: 'done', url: imageUrl, provider: 'ai-horde' });
      }
      return res.json({ status: 'error', error: 'no image in horde result' });
    }

    if (st.faulted) {
      return res.json({ status: 'error', error: st.message || 'horde faulted' });
    }

    return res.json({
      status: 'pending',
      queue: st.queue_position || st.waiting || null,
      wait: st.wait_time || null
    });
  } catch (err) {
    return res.status(500).json({ status: 'error', error: err.message || 'poll failed' });
  }
});


app.post('/api/eitaa', requireAdminSession, async (req, res) => {
  try {
    const adminKey = String(req.adminSession && req.adminSession.sub || 'admin');
    if (!(await consumeAuthLimit('eitaa_send', adminKey, 1000000, 10 * 1000)))
      return res.status(429).json({ error: 'تعداد ارسال پیام ایتا بیش از حد مجاز است.' });
    const token = String(process.env.EITAA_BOT_TOKEN || '').trim();
    const body = req.body || {};
    const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : String(process.env.EITAA_CHAT_ID || '').trim();
    const messageText = typeof body.text === 'string' ? body.text.trim() : '';
    if (!token || token.length > 512)
      return res.status(503).json({ error: 'توکن ایتا روی سرور تنظیم نشده است.' });
    if (!chatId || chatId.length > 128 || !messageText || messageText.length > 4000)
      return res.status(400).json({ error: 'chatId or text is invalid' });
    const response = await fetch('https://eitaayar.ir/api/app/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, chat_id: chatId, text: messageText }),
      signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(10000) : undefined
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) return res.status(502).json({ error: 'Eitaa provider rejected the request' });
    res.json(result);
  } catch (err) {
    console.error('Eitaa send failed:', err.message);
    res.status(502).json({ error: 'ارسال پیام ایتا انجام نشد.' });
  }
});


const SETTINGS_PATH = path.join(__dirname, 'kavosh-settings.json');

const defaultSettings = {
  planPrices: {
    'پریمیوم': 25000,
    'پرو': 50000,
    'پرو پریمیوم': 75000,
    'پرو مکس': 100000,
    'پیشرفته': 125000,
    'حرفه‌ای': 150000,
    'اولترا': 175000
  },
  theme: 'default',
  discountCodes: []
};

function readSettings() {
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
      return {
        planPrices: { ...defaultSettings.planPrices, ...(raw.planPrices || {}) },
        theme: raw.theme || 'default',
        discountCodes: Array.isArray(raw.discountCodes) ? raw.discountCodes : []
      };
    }
  } catch (e) {
    console.error('readSettings', e.message);
  }
  return JSON.parse(JSON.stringify(defaultSettings));
}

function writeSettings(data) {
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(data, null, 2), 'utf8');
}

// تنظیمات سراسری (برای همه کاربران)
app.get('/api/settings', (req, res) => {
  res.json(readSettings());
});

app.post('/api/settings', requireAdminSession, (req, res) => {
  try {
    const current = readSettings();
    const body = req.body || {};
    if (body.planPrices && typeof body.planPrices === 'object') {
      current.planPrices = { ...current.planPrices, ...body.planPrices };
    }
    if (typeof body.theme === 'string' && body.theme) {
      current.theme = body.theme;
    }
    if (Array.isArray(body.discountCodes)) {
      current.discountCodes = body.discountCodes;
    }
    writeSettings(current);
    res.json({ ok: true, settings: current });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


const USERS_PATH = path.join(__dirname, 'kavosh-users.json');
const USERS_PATH_FALLBACK = path.join('/tmp', 'kavosh-users.json');
const CHATS_DIR = path.join(__dirname, 'kavosh-chats');
try { if (!fs.existsSync(CHATS_DIR)) fs.mkdirSync(CHATS_DIR, { recursive: true }); } catch(e) {}

function readUsersFile() {
  try {
    if (fs.existsSync(USERS_PATH)) return JSON.parse(fs.readFileSync(USERS_PATH, 'utf8'));
    if (fs.existsSync(USERS_PATH_FALLBACK)) return JSON.parse(fs.readFileSync(USERS_PATH_FALLBACK, 'utf8'));
  } catch (e) {}
  return [];
}
function writeUsersFile(users) {
  const payload = JSON.stringify(users, null, 2);
  try { fs.writeFileSync(USERS_PATH, payload, 'utf8'); }
  catch (e) {
    try { fs.writeFileSync(USERS_PATH_FALLBACK, payload, 'utf8'); }
    catch (e2) { console.error('writeUsersFile', e2); throw e2; }
  }
}


const RECEIPTS_PATH_PRIMARY = path.join(__dirname, 'kavosh-receipts.json');
const RECEIPTS_PATH_FALLBACK = path.join('/tmp', 'kavosh-receipts.json');
function getReceiptsPath() {
  try {
    fs.accessSync(__dirname, fs.constants.W_OK);
    return RECEIPTS_PATH_PRIMARY;
  } catch (e) {
    return RECEIPTS_PATH_FALLBACK;
  }
}
function readReceiptsFile() {
  try {
    if (fs.existsSync(RECEIPTS_PATH_PRIMARY)) return JSON.parse(fs.readFileSync(RECEIPTS_PATH_PRIMARY, 'utf8'));
    if (fs.existsSync(RECEIPTS_PATH_FALLBACK)) return JSON.parse(fs.readFileSync(RECEIPTS_PATH_FALLBACK, 'utf8'));
  } catch (e) {}
  return [];
}
function writeReceiptsFile(list) {
  const payload = JSON.stringify(list, null, 2);
  try { fs.writeFileSync(getReceiptsPath(), payload, 'utf8'); }
  catch (e) {
    try { fs.writeFileSync(RECEIPTS_PATH_FALLBACK, payload, 'utf8'); }
    catch (e2) { console.error('writeReceiptsFile failed', e2); throw e2; }
  }
}

app.get('/api/receipts-sync', async (req, res) => {
  try {
    const admin = await readAdminSession(req);
    const user = admin ? null : await resolveUserSession(req);
    if (!admin && !user) return res.status(401).json({ok:false,error:'برای مشاهده رسیدها وارد حساب شوید.'});
    if (!pgPool || !dbReady) return res.status(503).json({ok:false,error:'پایگاه داده رسیدها آماده نیست.'});
    const result = admin
      ? await pgPool.query('SELECT id,user_id,status,payload,created_at,updated_at FROM kavosh_receipts ORDER BY created_at DESC LIMIT 500')
      : await pgPool.query('SELECT id,user_id,status,payload,created_at,updated_at FROM kavosh_receipts WHERE user_id=$1 ORDER BY created_at DESC LIMIT 200',[user.id]);
    const receipts = result.rows.map(row => ({...(row.payload || {}),id:row.id,status:row.status,ownerId:admin?row.user_id:undefined,createdAt:row.created_at,updatedAt:row.updated_at}));
    res.json({ok:true,receipts});
  } catch(error) {
    console.error('Receipt listing failed:',error.message);
    res.status(503).json({ok:false,error:'دریافت رسیدها انجام نشد.'});
  }
});

app.post('/api/receipts-sync', requireUserSession, async (req, res) => {
  try {
    if (!pgPool || !dbReady) return res.status(503).json({ok:false,error:'پایگاه داده رسیدها آماده نیست.'});
    const body=req.body || {};
    const incoming=Array.isArray(body.receipts)?body.receipts:(body.receipt?[body.receipt]:[]);
    if (!incoming.length || incoming.length>100) return res.status(400).json({ok:false,error:'فهرست رسید نامعتبر است.'});
    const client=await pgPool.connect();
    let saved=0;
    try {
      await client.query('BEGIN');
      for (const raw of incoming) {
        if (!raw || !raw.id) continue;
        const id=String(raw.id).slice(0,120);
        const existing=await client.query('SELECT status,payload FROM kavosh_receipts WHERE id=$1 AND user_id=$2 FOR UPDATE',[id,req.auth.userId]);
        const safePayload={...raw};
        delete safePayload.ownerId; delete safePayload.userId; delete safePayload.username;
        delete safePayload.isAdmin; delete safePayload.role; delete safePayload.approvedBy;
        if (safePayload.image && String(safePayload.image).length>900000) {
          safePayload.imageTooLarge=true;
          if (existing.rows[0] && existing.rows[0].payload.image) safePayload.image=existing.rows[0].payload.image;
          else delete safePayload.image;
        }
        if (existing.rows.length) {
          const status=existing.rows[0].status;
          await client.query('UPDATE kavosh_receipts SET payload=payload || $3::jsonb, updated_at=NOW() WHERE id=$1 AND user_id=$2',[id,req.auth.userId,JSON.stringify(safePayload)]);
          // Receipt owner cannot change its approval state.
          if (status!=='pending') await client.query('UPDATE kavosh_receipts SET status=$3 WHERE id=$1 AND user_id=$2',[id,req.auth.userId,status]);
        } else {
          const initialPayload={...safePayload,status:'pending'};
          await client.query('INSERT INTO kavosh_receipts(id,user_id,status,payload) VALUES($1,$2,\'pending\',$3::jsonb)',[id,req.auth.userId,JSON.stringify(initialPayload)]);
        }
        saved++;
      }
      await client.query('COMMIT');
    } catch(error) {
      await client.query('ROLLBACK').catch(()=>{});
      throw error;
    } finally { client.release(); }
    res.json({ok:true,count:saved});
  } catch(error) {
    console.error('Receipt save failed:',error.message);
    res.status(503).json({ok:false,error:'ذخیره رسید انجام نشد.'});
  }
});


// ===== Safe legacy-data staging: preserve records without granting identity/privileges =====
function sanitizeLegacyValue(value, depth) {
  if (depth > 8) return null;
  if (Array.isArray(value)) return value.slice(0, 500).map(v => sanitizeLegacyValue(v, depth + 1));
  if (!value || typeof value !== 'object') {
    if (typeof value === 'string') return value.slice(0, 2 * 1024 * 1024);
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
    return null;
  }
  const clean = {};
  for (const [key, child] of Object.entries(value).slice(0, 200)) {
    if (/(password|passwd|secret|token|otp|authorization|cookie|credential|privatekey|apikey)/i.test(key)) continue;
    // Legacy privilege claims are never imported as authoritative account roles.
    if (/^(isAdmin|isOwner|isVice|role|admin|owner|approvedBy)$/i.test(key)) continue;
    clean[String(key).slice(0, 100)] = sanitizeLegacyValue(child, depth + 1);
  }
  return clean;
}
function legacySourceKey(kind, row, index) {
  const candidate = row && (row.id || row.username || row.email || row.phone || row.receiptId);
  return String(candidate || (kind + ':' + index)).slice(0, 180);
}
async function stageLegacyRows(client, kind, rows) {
  let staged = 0;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (!row || typeof row !== 'object') continue;
    const payload = sanitizeLegacyValue(row, 0);
    const sourceKey = legacySourceKey(kind, row, index);
    const fingerprint = require('crypto').createHash('sha256')
      .update(kind + ':' + sourceKey + ':' + JSON.stringify(payload)).digest('hex');
    const result = await client.query(
      'INSERT INTO kavosh_legacy_import_rows(id,kind,source_key,fingerprint,payload) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(fingerprint) DO NOTHING',
      [require('crypto').randomUUID(), kind, sourceKey, fingerprint, JSON.stringify(payload)]
    );
    if (result.rowCount) staged++;
  }
  return staged;
}

app.post('/api/admin/legacy-import/stage', requireAdminSession, async (req, res) => {
  if (!pgPool || !dbReady) return res.status(503).json({ok:false,error:'پایگاه داده آماده نیست.'});
  const body = req.body || {};
  if (body.confirm !== 'STAGE_LEGACY_DATA') {
    return res.status(400).json({ok:false,error:'برای اجرای مرحلهٔ قرنطینه، confirm=STAGE_LEGACY_DATA لازم است.'});
  }
  const legacyUsers = readUsersFile();
  const legacyReceipts = readReceiptsFile();
  const legacyActivations = readActivations();
  const activationRows = legacyActivations && typeof legacyActivations === 'object'
    ? Object.entries(legacyActivations).map(([key,value]) => ({sourceKey:key,...(value && typeof value === 'object' ? value : {value})}))
    : [];
  const legacyPurchases = Array.isArray(v2db.purchases) ? v2db.purchases : [];
  const legacyChats = readLegacyChatFiles();
  const legacyFiles = Array.isArray(v2db.files) ? v2db.files : [];
  const counts = {user:0,receipt:0,activation:0,purchase:0,chat:0,file:0};
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    counts.user = await stageLegacyRows(client,'user',Array.isArray(legacyUsers)?legacyUsers:[]);
    counts.receipt = await stageLegacyRows(client,'receipt',Array.isArray(legacyReceipts)?legacyReceipts:[]);
    counts.activation = await stageLegacyRows(client,'activation',activationRows);
    counts.purchase = await stageLegacyRows(client,'purchase',legacyPurchases);
    counts.chat = await stageLegacyRows(client,'chat',legacyChats);
    counts.file = await stageLegacyRows(client,'file',legacyFiles);
    await client.query(
      'INSERT INTO kavosh_audit_log(actor_user_id,action,resource_type,resource_id,details) VALUES(NULL,$1,$2,$3,$4::jsonb)',
      ['legacy_data.staged','legacy_import','batch',JSON.stringify({counts})]
    );
    await client.query('COMMIT');
    const pending = await pgPool.query(
      "SELECT kind,COUNT(*)::int AS count FROM kavosh_legacy_import_rows WHERE status='pending' GROUP BY kind ORDER BY kind"
    );
    return res.json({ok:true,staged:counts,pending:pending.rows,activated:false,linked:false,
      message:'اطلاعات فقط قرنطینه شدند؛ هیچ حساب، رسید یا اشتراکی فعال یا به کاربری متصل نشد.'});
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Legacy staging failed:',error.message);
    return res.status(500).json({ok:false,error:'قرنطینهٔ اطلاعات قدیمی انجام نشد.'});
  } finally { client.release(); }
});

function readLegacyChatFiles() {
  const rows=[];
  try {
    if(!fs.existsSync(CHATS_DIR)) return rows;
    for(const name of fs.readdirSync(CHATS_DIR).filter(x=>x.endsWith('.json')).slice(0,2000)) {
      try {
        const full=path.join(CHATS_DIR,name);
        const stat=fs.statSync(full);
        if(!stat.isFile() || stat.size>5*1024*1024) continue;
        const parsed=JSON.parse(fs.readFileSync(full,'utf8'));
        rows.push({legacyOwnerRef:name.replace(/\\.json$/i,''),chats:Array.isArray(parsed)?parsed:(Array.isArray(parsed.chats)?parsed.chats:[])});
      } catch(_) {}
    }
  } catch(_) {}
  return rows;
}
function linkedLegacyOwnerQuery(client, legacyUserRef) {
  return client.query(
    "SELECT DISTINCT linked_user_id FROM kavosh_legacy_import_rows WHERE kind='user' AND status='linked' AND (source_key=$1 OR payload->>'username'=$1 OR payload->>'email'=$1 OR payload->>'phone'=$1 OR payload->>'eitaaId'=$1) AND linked_user_id IS NOT NULL",
    [String(legacyUserRef||'').trim()]
  );
}
app.post('/api/admin/legacy-import/import-chat', requireAdminSession, async (req,res) => {
  if(!pgPool || !dbReady) return res.status(503).json({ok:false,error:'پایگاه داده آماده نیست.'});
  const {legacyRowId,legacyUserRef}=req.body||{};
  if(!legacyRowId||!legacyUserRef) return res.status(400).json({ok:false,error:'شناسهٔ گفتگو و مرجع حساب قدیمی الزامی است.'});
  const client=await pgPool.connect();
  try {
    await client.query('BEGIN');
    const staged=await client.query("SELECT id,kind,payload,status FROM kavosh_legacy_import_rows WHERE id=$1 FOR UPDATE",[legacyRowId]);
    if(!staged.rows.length||staged.rows[0].kind!=='chat'){await client.query('ROLLBACK');return res.status(404).json({ok:false,error:'گفتگوی قرنطینه‌شده پیدا نشد.'});}
    if(staged.rows[0].status==='linked'){await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'این گفتگو قبلاً منتقل شده است.'});}
    const owners=await linkedLegacyOwnerQuery(client,legacyUserRef);
    const ids=[...new Set(owners.rows.map(x=>x.linked_user_id))];
    if(ids.length!==1){await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'ابتدا حساب قدیمی را به‌طور یکتا متصل کنید.'});}
    const payload=staged.rows[0].payload||{};
    const chats=Array.isArray(payload.chats)?payload.chats:[];
    if(!chats.length||chats.length>500){await client.query('ROLLBACK');return res.status(400).json({ok:false,error:'ساختار یا تعداد گفتگوها معتبر نیست.'});}
    const size=Buffer.byteLength(JSON.stringify(chats),'utf8');
    if(size>5*1024*1024){await client.query('ROLLBACK');return res.status(413).json({ok:false,error:'حجم تاریخچه بیش از ۵ مگابایت است.'});}
    const current=await client.query('SELECT chats FROM kavosh_user_chats WHERE user_id=$1 FOR UPDATE',[ids[0]]);
    const merged=new Map();
    for(const item of [...(current.rows[0]?.chats||[]),...chats]) {
      if(!item||typeof item!=='object') continue;
      const key=String(item.id||item.chatId||JSON.stringify(item).slice(0,160));
      const prev=merged.get(key);
      if(!prev || Number(item.updatedAt||item.ts||0)>=Number(prev.updatedAt||prev.ts||0)) merged.set(key,item);
    }
    const finalChats=[...merged.values()].slice(-500);
    if(Buffer.byteLength(JSON.stringify(finalChats),'utf8')>5*1024*1024){await client.query('ROLLBACK');return res.status(413).json({ok:false,error:'ترکیب تاریخچه‌ها بیش از ۵ مگابایت می‌شود.'});}
    await client.query("INSERT INTO kavosh_user_chats(user_id,chats) VALUES($1,$2::jsonb) ON CONFLICT(user_id) DO UPDATE SET chats=EXCLUDED.chats,updated_at=NOW()",[ids[0],JSON.stringify(finalChats)]);
    await client.query("UPDATE kavosh_legacy_import_rows SET status='linked',linked_user_id=$2,reviewed_at=NOW() WHERE id=$1",[legacyRowId,ids[0]]);
    await client.query("INSERT INTO kavosh_audit_log(actor_user_id,action,resource_type,resource_id,details) VALUES(NULL,'legacy_chat.imported','user_chat',$1,$2::jsonb)",[ids[0],JSON.stringify({legacyRowId,count:chats.length})]);
    await client.query('COMMIT');
    res.json({ok:true,imported:chats.length,total:finalChats.length,ownerId:ids[0]});
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Legacy chat import failed:',error.message);
    res.status(500).json({ok:false,error:'انتقال تاریخچه گفتگو انجام نشد.'});
  } finally {client.release();}
});
app.post('/api/admin/legacy-import/import-file', requireAdminSession, async (req,res) => {
  if(!pgPool || !dbReady) return res.status(503).json({ok:false,error:'پایگاه داده آماده نیست.'});
  const {legacyRowId,legacyUserRef}=req.body||{};
  if(!legacyRowId||!legacyUserRef) return res.status(400).json({ok:false,error:'شناسهٔ فایل و مرجع حساب قدیمی الزامی است.'});
  const client=await pgPool.connect();
  try {
    await client.query('BEGIN');
    const staged=await client.query("SELECT id,kind,payload,status FROM kavosh_legacy_import_rows WHERE id=$1 FOR UPDATE",[legacyRowId]);
    if(!staged.rows.length||staged.rows[0].kind!=='file'){await client.query('ROLLBACK');return res.status(404).json({ok:false,error:'فایل قرنطینه‌شده پیدا نشد.'});}
    if(staged.rows[0].status==='linked'){await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'این فایل قبلاً منتقل شده است.'});}
    const owners=await linkedLegacyOwnerQuery(client,legacyUserRef);
    const ids=[...new Set(owners.rows.map(x=>x.linked_user_id))];
    if(ids.length!==1){await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'ابتدا حساب قدیمی را به‌طور یکتا متصل کنید.'});}
    const p=staged.rows[0].payload||{};
    const name=String(p.name||p.filename||'legacy-file.txt').replace(/[\\/\\\\]/g,'_').slice(0,120);
    const content=typeof p.content==='string'?p.content:(typeof p.text==='string'?p.text:'');
    const size=Buffer.byteLength(content,'utf8');
    if(!content||size>2*1024*1024){await client.query('ROLLBACK');return res.status(413).json({ok:false,error:'محتوای فایل خالی یا بیش از ۲ مگابایت است.'});}
    const id='legacy_'+require('crypto').randomUUID();
    await client.query('INSERT INTO kavosh_user_files(id,user_id,name,mime_type,content_text,size_bytes) VALUES($1,$2,$3,$4,$5,$6)',[id,ids[0],name,String(p.mimeType||p.mime_type||'text/plain').slice(0,120),content,size]);
    await client.query("UPDATE kavosh_legacy_import_rows SET status='linked',linked_user_id=$2,reviewed_at=NOW() WHERE id=$1",[legacyRowId,ids[0]]);
    await client.query("INSERT INTO kavosh_audit_log(actor_user_id,action,resource_type,resource_id,details) VALUES(NULL,'legacy_file.imported','user_file',$1,$2::jsonb)",[id,JSON.stringify({legacyRowId,ownerId:ids[0],size})]);
    await client.query('COMMIT');
    res.json({ok:true,id,name,size,ownerId:ids[0]});
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Legacy file import failed:',error.message);
    res.status(500).json({ok:false,error:'انتقال فایل انجام نشد.'});
  } finally {client.release();}
});

app.get('/api/admin/legacy-import/summary', requireAdminSession, async (req,res) => {
  try {
    if (!pgPool || !dbReady) return res.status(503).json({ok:false,error:'پایگاه داده آماده نیست.'});
    const result = await pgPool.query(
      "SELECT kind,status,COUNT(*)::int AS count,MIN(imported_at) AS first_import,MAX(imported_at) AS last_import FROM kavosh_legacy_import_rows GROUP BY kind,status ORDER BY kind,status"
    );
    res.json({ok:true,summary:result.rows});
  } catch(error) {
    console.error('Legacy import summary failed:',error.message);
    res.status(500).json({ok:false,error:'گزارش مهاجرت قابل دریافت نیست.'});
  }
});


function normalizeLegacyIdentity(value, type) {
  const raw=String(value || '').trim();
  if (!raw) return '';
  if (type==='email') return raw.toLowerCase();
  if (type==='phone') return raw.replace(/\\D/g,'');
  return raw;
}
function legacyIdentityValues(payload) {
  const p=payload && typeof payload==='object' ? payload : {};
  const eitaa=normalizeLegacyIdentity(p.eitaaId || p.eitaa_id || p.telegramId,'eitaa');
  const email=normalizeLegacyIdentity(p.email,'email');
  const phone=normalizeLegacyIdentity(p.phone || p.mobile,'phone');
  return {eitaa,email,phone};
}
async function findVerifiedIdentityMatch(client, payload, targetUserId) {
  const ids=legacyIdentityValues(payload);
  const clauses=[], values=[];
  if(ids.eitaa){values.push(ids.eitaa);clauses.push('eitaa_id=$'+values.length);}
  if(ids.email){values.push(ids.email);clauses.push('LOWER(email)=$'+values.length);}
  if(ids.phone){values.push(ids.phone);clauses.push("regexp_replace(COALESCE(phone,''),'[^0-9]','','g')=$"+values.length);}
  if(!clauses.length) return {ok:false,reason:'no_verified_identity'};
  const matches=await client.query(
    "SELECT id,eitaa_id,email,phone FROM kavosh_users WHERE status='active' AND ("+clauses.join(' OR ')+")",
    values
  );
  const unique=[...new Set(matches.rows.map(r=>r.id))];
  if(unique.length!==1) return {ok:false,reason:unique.length?'ambiguous_identity':'identity_not_found'};
  if(targetUserId && unique[0]!==targetUserId) return {ok:false,reason:'target_identity_mismatch'};
  return {ok:true,userId:unique[0],identifiers:ids};
}

app.post('/api/admin/legacy-import/link-user', requireAdminSession, async (req,res) => {
  if (!pgPool || !dbReady) return res.status(503).json({ok:false,error:'پایگاه داده آماده نیست.'});
  const legacyRowId=String((req.body||{}).legacyRowId||'');
  const targetUserId=String((req.body||{}).targetUserId||'');
  if(!legacyRowId || !targetUserId) return res.status(400).json({ok:false,error:'legacyRowId و targetUserId الزامی هستند.'});
  const client=await pgPool.connect();
  try {
    await client.query('BEGIN');
    const staged=await client.query(
      "SELECT id,kind,payload,status,linked_user_id FROM kavosh_legacy_import_rows WHERE id=$1 FOR UPDATE",[legacyRowId]
    );
    if(!staged.rows.length || staged.rows[0].kind!=='user') {await client.query('ROLLBACK');return res.status(404).json({ok:false,error:'رکورد کاربر قدیمی پیدا نشد.'});}
    if(staged.rows[0].status==='linked') {
      const same=staged.rows[0].linked_user_id===targetUserId;
      await client.query('ROLLBACK');
      return same?res.json({ok:true,alreadyLinked:true,userId:targetUserId}):res.status(409).json({ok:false,error:'این رکورد قبلاً به حساب دیگری متصل شده است.'});
    }
    const match=await findVerifiedIdentityMatch(client,staged.rows[0].payload,targetUserId);
    if(!match.ok) {await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'تطبیق هویت یکتا و معتبر پیدا نشد.',reason:match.reason});}
    await client.query(
      "UPDATE kavosh_legacy_import_rows SET status='linked',linked_user_id=$2,reviewed_at=NOW() WHERE id=$1",
      [legacyRowId,match.userId]
    );
    await client.query(
      "INSERT INTO kavosh_audit_log(actor_user_id,action,resource_type,resource_id,details) VALUES(NULL,'legacy_user.linked','legacy_user',$1,$2::jsonb)",
      [legacyRowId,JSON.stringify({targetUserId:match.userId,method:'exact_verified_identifier'})]
    );
    await client.query('COMMIT');
    res.json({ok:true,linked:true,userId:match.userId,method:'exact_verified_identifier'});
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Legacy user linking failed:',error.message);
    res.status(500).json({ok:false,error:'اتصال حساب قدیمی انجام نشد.'});
  } finally {client.release();}
});

app.post('/api/admin/legacy-import/import-receipt', requireAdminSession, async (req,res) => {
  if (!pgPool || !dbReady) return res.status(503).json({ok:false,error:'پایگاه داده آماده نیست.'});
  const legacyRowId=String((req.body||{}).legacyRowId||'');
  const legacyUserRef=String((req.body||{}).legacyUserRef||'').trim();
  if(!legacyRowId || !legacyUserRef) return res.status(400).json({ok:false,error:'legacyRowId و legacyUserRef الزامی هستند.'});
  const client=await pgPool.connect();
  try {
    await client.query('BEGIN');
    const staged=await client.query(
      "SELECT id,kind,source_key,payload,status FROM kavosh_legacy_import_rows WHERE id=$1 FOR UPDATE",[legacyRowId]
    );
    if(!staged.rows.length || staged.rows[0].kind!=='receipt') {await client.query('ROLLBACK');return res.status(404).json({ok:false,error:'رسید قدیمی پیدا نشد.'});}
    const users=await client.query(
      "SELECT id,linked_user_id,payload FROM kavosh_legacy_import_rows WHERE kind='user' AND status='linked' AND (source_key=$1 OR payload->>'username'=$1 OR payload->>'email'=$1 OR payload->>'phone'=$1 OR payload->>'eitaaId'=$1)",
      [legacyUserRef]
    );
    const ownerIds=[...new Set(users.rows.map(x=>x.linked_user_id).filter(Boolean))];
    if(ownerIds.length!==1) {await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'مالک یکتای تأییدشده برای این رسید پیدا نشد.',reason:ownerIds.length?'ambiguous_owner':'owner_not_linked'});}
    const ownerId=ownerIds[0];
    const payload=sanitizeLegacyValue(staged.rows[0].payload,0);
    const originalId=String(payload.id || staged.rows[0].source_key || legacyRowId).slice(0,120);
    const receiptId=originalId || legacyRowId;
    const existing=await client.query('SELECT user_id FROM kavosh_receipts WHERE id=$1 FOR UPDATE',[receiptId]);
    if(existing.rows.length && existing.rows[0].user_id!==ownerId) {
      await client.query('ROLLBACK');
      return res.status(409).json({ok:false,error:'شناسهٔ رسید با رکورد متعلق به حساب دیگری تداخل دارد.'});
    }
    if(!existing.rows.length) {
      delete payload.ownerId;delete payload.userId;delete payload.username;delete payload.approvedBy;
      payload.legacyImport=true;
      payload.legacyStatus=String(staged.rows[0].payload.status || 'unknown').slice(0,40);
      await client.query(
        "INSERT INTO kavosh_receipts(id,user_id,status,payload) VALUES($1,$2,'pending',$3::jsonb)",
        [receiptId,ownerId,JSON.stringify(payload)]
      );
    }
    await client.query(
      "UPDATE kavosh_legacy_import_rows SET status='linked',linked_user_id=$2,reviewed_at=NOW() WHERE id=$1",
      [legacyRowId,ownerId]
    );
    await client.query(
      "INSERT INTO kavosh_audit_log(actor_user_id,action,resource_type,resource_id,details) VALUES(NULL,'legacy_receipt.imported','receipt',$1,$2::jsonb)",
      [receiptId,JSON.stringify({ownerId,legacyRowId,status:'pending'})]
    );
    await client.query('COMMIT');
    res.json({ok:true,receiptId,ownerId,status:'pending',alreadyPresent:existing.rows.length>0});
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Legacy receipt import failed:',error.message);
    res.status(500).json({ok:false,error:'انتقال رسید قدیمی انجام نشد.'});
  } finally {client.release();}
});


app.get('/api/admin/legacy-import/rows', requireAdminSession, async (req,res) => {
  try {
    if(!pgPool || !dbReady) return res.status(503).json({ok:false,error:'پایگاه داده آماده نیست.'});
    const kind=String(req.query.kind || 'user');
    if(!['user','receipt','activation','purchase','chat','file'].includes(kind)) return res.status(400).json({ok:false,error:'نوع رکورد نامعتبر است.'});
    const limit=Math.min(100,Math.max(1,parseInt(req.query.limit || '50',10)||50));
    const offset=Math.max(0,parseInt(req.query.offset || '0',10)||0);
    const result=await pgPool.query(
      'SELECT id,kind,source_key,payload,status,linked_user_id,imported_at,reviewed_at FROM kavosh_legacy_import_rows WHERE kind=$1 ORDER BY imported_at,id LIMIT $2 OFFSET $3',
      [kind,limit,offset]
    );
    res.json({ok:true,rows:result.rows,limit,offset});
  } catch(error) {
    console.error('Legacy staging rows failed:',error.message);
    res.status(500).json({ok:false,error:'فهرست اطلاعات قرنطینه‌شده دریافت نشد.'});
  }
});
app.get('/api/admin/legacy-import/accounts', requireAdminSession, async (req,res) => {
  try {
    if(!pgPool || !dbReady) return res.status(503).json({ok:false,error:'پایگاه داده آماده نیست.'});
    const result=await pgPool.query(
      "SELECT id,username,email,phone,eitaa_id,display_name FROM kavosh_users WHERE status='active' ORDER BY created_at DESC LIMIT 500"
    );
    res.json({ok:true,accounts:result.rows});
  } catch(error) {
    console.error('Legacy account candidates failed:',error.message);
    res.status(500).json({ok:false,error:'فهرست حساب‌های فعال دریافت نشد.'});
  }
});

app.get('/api/users-sync', requireAdminSession, (req, res) => {
  // Administrative directory access only; never expose password-bearing legacy records.
  const safeUsers = readUsersFile().map(u => ({
    username: u.username, displayName: u.displayName, tier: u.tier,
    plan: u.plan, planExpires: u.planExpires, isAdmin: !!u.isAdmin,
    isVice: !!u.isVice, status: u.status || 'active'
  }));
  res.json({ ok: true, users: safeUsers });
});

app.post('/api/users-sync', requireUserSession, async (req, res) => {
  try {
    const input = req.body && req.body.user;
    if (!input || typeof input !== 'object') return res.status(400).json({ ok:false, error:'user payload required' });
    if (input.deleted) return res.status(403).json({ ok:false, error:'برای حذف حساب، مسیر رسمی حذف حساب لازم است.' });
    const username = String(input.username || '').trim().slice(0, 40);
    if (username && !/^[\\p{L}\\p{N}_.-]{3,40}$/u.test(username)) {
      return res.status(400).json({ ok:false, error:'نام کاربری نامعتبر است.' });
    }
    const displayName = String(input.displayName || input.name || '').trim().slice(0, 80);
    const client = await pgPool.connect();
    let row;
    try {
      await client.query('BEGIN');
      const current = await client.query('SELECT id, username, email, phone, role, tier, status, profile FROM kavosh_users WHERE id=$1 FOR UPDATE',[req.auth.userId]);
      if (!current.rows.length || current.rows[0].status !== 'active') throw new Error('User account is unavailable');
      const old = current.rows[0];
      if (username && username !== old.username) {
        const collision = await client.query('SELECT 1 FROM kavosh_users WHERE username=$1 AND id<>$2',[username,req.auth.userId]);
        if (collision.rows.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({ok:false,error:'این نام کاربری قبلاً استفاده شده است.'});
        }
      }
      const updated = await client.query(
        'UPDATE kavosh_users SET username=COALESCE(NULLIF($2,\'\'),username), display_name=COALESCE(NULLIF($3,\'\'),display_name), profile=profile || $4::jsonb, updated_at=NOW() WHERE id=$1 RETURNING id,username,email,phone,display_name,role,tier,status,profile',
        [req.auth.userId,username,displayName,JSON.stringify({fromEitaa:!!input.fromEitaa})]
      );
      row=updated.rows[0];
      await client.query('COMMIT');
    } catch(error) {
      await client.query('ROLLBACK').catch(()=>{});
      throw error;
    } finally { client.release(); }
    res.json({ok:true,user:{uid:row.id,username:row.username,email:row.email,phone:row.phone,displayName:row.display_name,role:row.role,tier:row.tier}});
  } catch(error) {
    console.error('Authenticated users-sync failed:',error.message);
    res.status(500).json({ok:false,error:'ذخیرهٔ اطلاعات حساب انجام نشد.'});
  }
});

// ===== فعال‌سازی قطعی اشتراک =====
const ACTIVATIONS_PATH = path.join(__dirname, 'kavosh-activations.json');
const ACTIVATIONS_PATH_FALLBACK = path.join('/tmp', 'kavosh-activations.json');
function readActivations() {
  try {
    if (fs.existsSync(ACTIVATIONS_PATH)) return JSON.parse(fs.readFileSync(ACTIVATIONS_PATH, 'utf8'));
    if (fs.existsSync(ACTIVATIONS_PATH_FALLBACK)) return JSON.parse(fs.readFileSync(ACTIVATIONS_PATH_FALLBACK, 'utf8'));
  } catch (e) {}
  return {};
}
function writeActivations(obj) {
  const payload = JSON.stringify(obj, null, 2);
  try { fs.writeFileSync(ACTIVATIONS_PATH, payload, 'utf8'); }
  catch (e) {
    try { fs.writeFileSync(ACTIVATIONS_PATH_FALLBACK, payload, 'utf8'); }
    catch (e2) { console.error('writeActivations', e2); throw e2; }
  }
}

app.post('/api/activate-subscription', requireAdminSession, async (req, res) => {
  const body=req.body || {};
  const planId=String(body.planId || body.planName || body.tier || '').trim().slice(0,80);
  const months=Math.min(36,Math.max(1,parseInt(body.months || body.duration || '1',10)||1));
  const receiptId=String(body.receiptId || '');
  if (!planId || !receiptId) return res.status(400).json({ok:false,error:'planId and receiptId required'});
  if (!pgPool || !dbReady) return res.status(503).json({ok:false,error:'پایگاه داده آماده نیست.'});
  const client=await pgPool.connect();
  try {
    await client.query('BEGIN');
    const receipt=await client.query('SELECT id,user_id,status,payload FROM kavosh_receipts WHERE id=$1 FOR UPDATE',[receiptId]);
    if (!receipt.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ok:false,error:'رسید پیدا نشد.'}); }
    if (receipt.rows[0].status==='approved') { await client.query('ROLLBACK'); return res.status(409).json({ok:false,error:'این رسید قبلاً تأیید شده است.'}); }
    const plan=await client.query('SELECT plan_id,name FROM kavosh_plan_catalog WHERE (plan_id=$1 OR name=$1) AND active=TRUE',[planId]);
    if(!plan.rows.length){await client.query('ROLLBACK');return res.status(400).json({ok:false,error:'طرح اشتراک فعال و معتبری انتخاب نشده است.'});}
    const userId=receipt.rows[0].user_id;
    const expires=new Date(Date.now()+months*30*24*60*60*1000);
    const user=await client.query("UPDATE kavosh_users SET tier=$2, profile=profile || $3::jsonb, updated_at=NOW() WHERE id=$1 AND status='active' RETURNING id,username,tier",[userId,plan.rows[0].name,JSON.stringify({plan:plan.rows[0].name,planExpires:expires.getTime()})]);
    if (!user.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ok:false,error:'حساب مالک رسید فعال نیست.'}); }
    await client.query("UPDATE kavosh_user_entitlements SET status='revoked' WHERE user_id=$1 AND status='active'",[userId]);
    await client.query("INSERT INTO kavosh_user_entitlements(id,user_id,plan_id,status,starts_at,expires_at,source,source_ref) VALUES($1,$2,$3,'active',NOW(),$4,'receipt',$5)",[require('crypto').randomUUID(),userId,plan.rows[0].plan_id,expires,receiptId]);
    const payload={...(receipt.rows[0].payload || {}),activatedPlan:plan.rows[0].name,activatedExpires:expires.getTime()};
    await client.query("UPDATE kavosh_receipts SET status='approved',payload=$2::jsonb,updated_at=NOW() WHERE id=$1",[receiptId,JSON.stringify(payload)]);
    await client.query('INSERT INTO kavosh_audit_log(actor_user_id,action,resource_type,resource_id,details) VALUES($1,$2,$3,$4,$5::jsonb)',[null,'subscription.activated','receipt',receiptId,JSON.stringify({userId,planId,months})]);
    await client.query('COMMIT');
    res.json({ok:true,activation:{username:user.rows[0].username,tier:plan.rows[0].name,plan:plan.rows[0].name,planExpires:expires.getTime(),months,receiptId,activatedAt:Date.now()}});
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Subscription activation failed:',error.message);
    res.status(500).json({ok:false,error:'فعال‌سازی اشتراک انجام نشد.'});
  } finally { client.release(); }
});

app.post('/api/review-coupon/redeem', requireUserSession, async (req,res) => {
  if (!(await consumeAuthLimit('review_coupon_redeem', req.auth.userId, 5, 15 * 60 * 1000)))
    return res.status(429).json({ok:false,error:'تعداد تلاش برای استفاده از کد ارزیابی بیش از حد مجاز است.'});
  const code=String(req.body&&req.body.code||'').trim().toUpperCase();
  const requestedPlanId=String(req.body&&req.body.planId||'').trim().toLowerCase();
  if(code!=='KAVOSH-ETAA-REVIEW-100') return res.status(400).json({ok:false,error:'کد ارزیابی معتبر نیست.'});
  if(!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(requestedPlanId)) return res.status(400).json({ok:false,error:'طرح اشتراک انتخاب‌شده معتبر نیست.'});
  if(!pgPool||!dbReady) return res.status(503).json({ok:false,error:'پایگاه داده آماده نیست.'});
  const client=await pgPool.connect();
  try {
    await client.query('BEGIN');
    const coupon=await client.query("SELECT code,duration_days,max_redemptions,redeemed_count,active,expires_at FROM kavosh_review_coupons WHERE code=$1 FOR UPDATE",[code]);
    if(!coupon.rowCount||!coupon.rows[0].active||(coupon.rows[0].expires_at&&new Date(coupon.rows[0].expires_at).getTime()<=Date.now())) {
      await client.query('ROLLBACK'); return res.status(400).json({ok:false,error:'کد ارزیابی غیرفعال یا منقضی شده است.'});
    }
    const c=coupon.rows[0];
    if(Number(c.redeemed_count)>=Number(c.max_redemptions)) {
      await client.query('ROLLBACK'); return res.status(409).json({ok:false,error:'ظرفیت استفاده از کد ارزیابی تکمیل شده است.'});
    }
    const prior=await client.query('SELECT 1 FROM kavosh_review_coupon_redemptions WHERE code=$1 AND user_id=$2',[code,req.auth.userId]);
    if(prior.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ok:false,error:'این کد قبلاً برای این حساب استفاده شده است.'}); }
    const plan=await client.query("SELECT plan_id,name FROM kavosh_plan_catalog WHERE plan_id=$1 AND plan_id<>'free' AND active=TRUE",[requestedPlanId]);
    if(!plan.rowCount) { await client.query('ROLLBACK'); return res.status(400).json({ok:false,error:'این طرح پولی در حال حاضر برای فعال‌سازی آزمایشی در دسترس نیست.'}); }
    const user=await client.query("SELECT id,username FROM kavosh_users WHERE id=$1 AND status='active' FOR UPDATE",[req.auth.userId]);
    if(!user.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ok:false,error:'حساب کاربری فعال پیدا نشد.'}); }
    const expiresAt=new Date(Date.now()+Number(c.duration_days)*24*60*60*1000);
    const entitlementId=require('crypto').randomUUID();
    await client.query("UPDATE kavosh_user_entitlements SET status='revoked' WHERE user_id=$1 AND status='active'",[req.auth.userId]);
    await client.query("INSERT INTO kavosh_user_entitlements(id,user_id,plan_id,status,starts_at,expires_at,source,source_ref) VALUES($1,$2,$3,'active',NOW(),$4,'review_coupon',$5)",[entitlementId,req.auth.userId,plan.rows[0].plan_id,expiresAt,code]);
    await client.query("UPDATE kavosh_users SET tier=$2,profile=COALESCE(profile,'{}'::jsonb)||$3::jsonb,updated_at=NOW() WHERE id=$1",[req.auth.userId,plan.rows[0].name,JSON.stringify({plan:plan.rows[0].name,planExpires:expiresAt.getTime()})]);
    await client.query("INSERT INTO kavosh_review_coupon_redemptions(code,user_id,entitlement_id) VALUES($1,$2,$3)",[code,req.auth.userId,entitlementId]);
    await client.query("UPDATE kavosh_review_coupons SET redeemed_count=redeemed_count+1 WHERE code=$1",[code]);
    await client.query("INSERT INTO kavosh_audit_log(actor_user_id,action,resource_type,resource_id,details) VALUES($1,'review_coupon.redeemed','entitlement',$2,$3::jsonb)",[req.auth.userId,entitlementId,JSON.stringify({code,planId:plan.rows[0].plan_id,durationDays:c.duration_days})]);
    await client.query('COMMIT');
    return res.json({ok:true,plan:plan.rows[0].name,planId:plan.rows[0].plan_id,expiresAt:expiresAt.getTime(),durationDays:Number(c.duration_days)});
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Review coupon redemption failed:',error.message);
    return res.status(500).json({ok:false,error:'فعال‌سازی کد ارزیابی انجام نشد.'});
  } finally { client.release(); }
});


app.post('/api/wallet/purchase-subscription', requireUserSession, async (req,res) => {
  if(!pgPool||!dbReady)return res.status(503).json({ok:false,error:'کیف پول موقتاً در دسترس نیست.'});
  const planId=String(req.body&&req.body.planId||'').trim().slice(0,80);
  const months=Number(req.body&&req.body.months);
  if(!/^[a-z0-9][a-z0-9_-]{1,63}$/i.test(planId)||![1,3,6,12].includes(months))
    return res.status(400).json({ok:false,error:'طرح یا مدت اشتراک معتبر نیست.'});
  const client=await pgPool.connect();
  try{
    await client.query('BEGIN');
    const user=await client.query("SELECT id FROM kavosh_users WHERE id=$1 AND status='active' FOR UPDATE",[req.auth.userId]);
    if(!user.rowCount){await client.query('ROLLBACK');return res.status(404).json({ok:false,error:'حساب کاربری فعال پیدا نشد.'});}
    const active=await client.query("SELECT id FROM kavosh_user_entitlements WHERE user_id=$1 AND status='active' AND starts_at<=NOW() AND (expires_at IS NULL OR expires_at>NOW()) LIMIT 1 FOR UPDATE",[req.auth.userId]);
    if(active.rowCount){await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'ابتدا اشتراک فعال فعلی را لغو یا تا پایان آن صبر کنید.'});}
    const planResult=await client.query("SELECT plan_id,name FROM kavosh_plan_catalog WHERE plan_id=$1 AND plan_id<>'free' AND active=TRUE",[planId]);
    if(!planResult.rowCount){await client.query('ROLLBACK');return res.status(400).json({ok:false,error:'طرح انتخاب‌شده معتبر یا فعال نیست.'});}
    const plan=planResult.rows[0];
    const settings=readSettings();
    const basePrice=Number(settings.planPrices&&settings.planPrices[plan.name]);
    if(!Number.isSafeInteger(basePrice)||basePrice<=0||basePrice>100000000){await client.query('ROLLBACK');return res.status(503).json({ok:false,error:'قیمت معتبر این طرح در تنظیمات مدیریت ثبت نشده است.'});}
    const discountPercent=months===3?10:months===6?15:months===12?20:0;
    const amountToman=Math.round(basePrice*months*(1-discountPercent/100));
    if(!Number.isSafeInteger(amountToman)||amountToman<=0){await client.query('ROLLBACK');return res.status(400).json({ok:false,error:'مبلغ نهایی اشتراک معتبر نیست.'});}
    await client.query('INSERT INTO kavosh_wallet_accounts(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING',[req.auth.userId]);
    const wallet=await client.query('SELECT balance_toman FROM kavosh_wallet_accounts WHERE user_id=$1 FOR UPDATE',[req.auth.userId]);
    const balance=BigInt(wallet.rows[0].balance_toman);
    if(balance<BigInt(amountToman)){await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'موجودی کیف پول برای خرید این اشتراک کافی نیست.',balanceToman:balance.toString(),requiredToman:amountToman});}
    const purchaseId=require('crypto').randomUUID();
    const entitlementId=require('crypto').randomUUID();
    const nextBalance=balance-BigInt(amountToman);
    const durationMs=months*30*24*60*60*1000;
    const metadata={planName:plan.name,priceToman:amountToman,baseMonthlyPriceToman:basePrice,durationMonths:months,durationMs,discountPercent,paymentMethod:'wallet',entitlementId};
    await client.query('UPDATE kavosh_wallet_accounts SET balance_toman=$2,updated_at=NOW() WHERE user_id=$1',[req.auth.userId,nextBalance.toString()]);
    await client.query("INSERT INTO kavosh_wallet_transactions(id,user_id,type,amount_toman,balance_after_toman,source,reference_id,description) VALUES($1,$2,'debit',$3,$4,'subscription_purchase',$5,$6)",
      [require('crypto').randomUUID(),req.auth.userId,amountToman,nextBalance.toString(),'subscription-purchase:'+purchaseId,'خرید اشتراک '+plan.name+' ('+months+' ماهه)']);
    await client.query("INSERT INTO kavosh_purchases(id,user_id,plan_id,amount,currency,status,metadata) VALUES($1,$2,$3,$4,'IRR','paid',$5::jsonb)",
      [purchaseId,req.auth.userId,planId,amountToman*10,JSON.stringify(metadata)]);
    await client.query("INSERT INTO kavosh_user_entitlements(id,user_id,plan_id,status,starts_at,expires_at,source,source_ref,amount_paid_toman,duration_ms) VALUES($1,$2,$3,'active',NOW(),NOW()+($4::bigint*INTERVAL '1 millisecond'),'wallet',$5,$6,$4)",
      [entitlementId,req.auth.userId,planId,durationMs,purchaseId,amountToman]);
    await client.query("UPDATE kavosh_users SET tier=$2,profile=COALESCE(profile,'{}'::jsonb)||$3::jsonb,updated_at=NOW() WHERE id=$1",
      [req.auth.userId,plan.name,JSON.stringify({plan:plan.name,planExpires:Date.now()+durationMs})]);
    await client.query("INSERT INTO kavosh_audit_log(actor_user_id,action,resource_type,resource_id,details) VALUES($1,'subscription.purchased_from_wallet','entitlement',$2,$3::jsonb)",
      [req.auth.userId,entitlementId,JSON.stringify({purchaseId,planId,amountToman,months,discountPercent})]);
    await client.query('COMMIT');
    return res.status(201).json({ok:true,purchaseId,entitlementId,plan:plan.name,amountToman,balanceToman:nextBalance.toString(),months,expiresAt:Date.now()+durationMs});
  }catch(error){
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Wallet subscription purchase failed:',error.message);
    return res.status(500).json({ok:false,error:'خرید اشتراک از کیف پول انجام نشد.'});
  }finally{client.release();}
});

app.post('/api/subscription/cancel', requireUserSession, async (req,res) => {
  if(!pgPool||!dbReady)return res.status(503).json({ok:false,error:'لغو اشتراک فعلاً در دسترس نیست.'});
  const client=await pgPool.connect();
  try{
    await client.query('BEGIN');
    const user=await client.query("SELECT id FROM kavosh_users WHERE id=$1 AND status='active' FOR UPDATE",[req.auth.userId]);
    if(!user.rowCount){await client.query('ROLLBACK');return res.status(404).json({ok:false,error:'حساب کاربری فعال پیدا نشد.'});}
    const found=await client.query(
      "SELECT e.id,e.plan_id,e.source,e.source_ref,e.starts_at,e.expires_at,e.amount_paid_toman,e.duration_ms,p.name FROM kavosh_user_entitlements e JOIN kavosh_plan_catalog p ON p.plan_id=e.plan_id WHERE e.user_id=$1 AND e.status='active' AND e.starts_at<=NOW() AND e.expires_at>NOW() ORDER BY e.starts_at DESC LIMIT 1 FOR UPDATE OF e",
      [req.auth.userId]);
    if(!found.rowCount){await client.query('ROLLBACK');return res.status(404).json({ok:false,error:'اشتراک فعالی برای لغو پیدا نشد.'});}
    const entitlement=found.rows[0];
    if(entitlement.source!=='wallet'||!entitlement.source_ref||!Number(entitlement.amount_paid_toman)||!Number(entitlement.duration_ms)){
      await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'بازپرداخت خودکار فقط برای اشتراک‌هایی که با کیف پول خریده شده‌اند فعال است.'});
    }
    const now=Date.now(), expiry=new Date(entitlement.expires_at).getTime();
    const duration=Math.max(1,Number(entitlement.duration_ms));
    const remaining=Math.max(0,Math.min(duration,expiry-now));
    const paid=Number(entitlement.amount_paid_toman);
    const refund=Math.max(0,Math.min(paid,Math.round(paid*remaining/duration)));
    const consumed=paid-refund;
    await client.query("UPDATE kavosh_user_entitlements SET status='revoked',cancelled_at=NOW(),refunded_toman=$2,consumed_toman=$3 WHERE id=$1 AND status='active'",
      [entitlement.id,refund,consumed]);
    await client.query("UPDATE kavosh_users SET tier='رایگان',profile=COALESCE(profile,'{}'::jsonb)||jsonb_build_object('plan','رایگان','planExpires',0),updated_at=NOW() WHERE id=$1",[req.auth.userId]);
    await client.query('INSERT INTO kavosh_wallet_accounts(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING',[req.auth.userId]);
    const wallet=await client.query('SELECT balance_toman FROM kavosh_wallet_accounts WHERE user_id=$1 FOR UPDATE',[req.auth.userId]);
    const next=BigInt(wallet.rows[0].balance_toman)+BigInt(refund);
    if(next>BigInt(Number.MAX_SAFE_INTEGER)){await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'موجودی کیف پول از حد مجاز بیشتر می‌شود.'});}
    const balanceAfter=next.toString();
    if(refund>0){
      await client.query('UPDATE kavosh_wallet_accounts SET balance_toman=$2,updated_at=NOW() WHERE user_id=$1',[req.auth.userId,balanceAfter]);
      await client.query("INSERT INTO kavosh_wallet_transactions(id,user_id,type,amount_toman,balance_after_toman,source,reference_id,description) VALUES($1,$2,'credit',$3,$4,'subscription_cancellation',$5,$6)",
        [require('crypto').randomUUID(),req.auth.userId,refund,balanceAfter,'subscription-refund:'+entitlement.id,'بازگشت مانده اشتراک '+entitlement.name]);
    }
    await client.query("UPDATE kavosh_purchases SET status='refunded',metadata=metadata||$2::jsonb,updated_at=NOW() WHERE id=$1 AND user_id=$3",
      [entitlement.source_ref,JSON.stringify({cancelledAt:now,refundedToman:refund,consumedToman:consumed}),req.auth.userId]);
    await client.query("INSERT INTO kavosh_audit_log(actor_user_id,action,resource_type,resource_id,details) VALUES($1,'subscription.cancelled_and_refunded','entitlement',$2,$3::jsonb)",
      [req.auth.userId,entitlement.id,JSON.stringify({paidToman:paid,refundedToman:refund,consumedToman:consumed,remainingMs:remaining})]);
    await client.query('COMMIT');
    return res.json({ok:true,refundedToman:refund,consumedToman:consumed,paidToman:paid,balanceToman:balanceAfter});
  }catch(error){
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Subscription cancellation failed:',error.message);
    return res.status(500).json({ok:false,error:'لغو اشتراک و محاسبه بازپرداخت انجام نشد.'});
  }finally{client.release();}
});

app.get('/api/user-plan', requireUserSession, async (req,res) => {
  try {
    const result=await pgPool.query(
      `SELECT e.id AS entitlement_id,e.plan_id,p.name,p.quotas,e.expires_at,e.status,e.source,e.amount_paid_toman,e.refunded_toman,e.consumed_toman
       FROM kavosh_user_entitlements e JOIN kavosh_plan_catalog p ON p.plan_id=e.plan_id
       WHERE e.user_id=$1 AND e.status IN ('active','expired') AND e.starts_at<=NOW()
       ORDER BY e.starts_at DESC,e.created_at DESC LIMIT 1`,[req.auth.userId]);
    const latest=result.rows[0] || null;
    const now=Date.now();
    const expiresAt=latest&&latest.expires_at?new Date(latest.expires_at).getTime():null;
    const expired=!!latest&&(latest.status==='expired'||(expiresAt!==null&&expiresAt<=now));
    if(expired&&latest.status!=='expired') {
      await pgPool.query("UPDATE kavosh_user_entitlements SET status='expired' WHERE user_id=$1 AND plan_id=$2 AND status='active' AND expires_at<=NOW()",[req.auth.userId,latest.plan_id]);
    }
    const active=latest&&!expired?latest:null;
    const fallback=await pgPool.query("SELECT plan_id,name,quotas FROM kavosh_plan_catalog WHERE plan_id='free' AND active=TRUE");
    const current=active||fallback.rows[0];
    if(!current)return res.status(503).json({ok:false,error:'فهرست طرح‌ها آماده نیست.'});
    const expiresSoon=!!active&&expiresAt!==null&&expiresAt>now&&expiresAt-now<=3*24*60*60*1000;
    res.json({ok:true,plan:{
      planId:current.plan_id,plan:current.name,tier:current.name,quotas:current.quotas,
      planExpires:expiresAt,expired,expiresSoon,active:!!active,
      canCancel:!!(active && active.source==='wallet' && Number(active.amount_paid_toman)>0),
      entitlementId:active?active.entitlement_id:null,
      amountPaidToman:active?Number(active.amount_paid_toman||0):0,
      refundedToman:active?Number(active.refunded_toman||0):0,
      expiredPlan:expired?latest.name:null
    }});
  } catch(error) {
    console.error('User plan lookup failed:',error.message);
    res.status(503).json({ok:false,error:'دریافت وضعیت اشتراک ممکن نیست.'});
  }
});

app.get('/api/usage', requireUserSession, async (req,res) => {
  try {
    const entitlement=await pgPool.query(
      `SELECT p.plan_id,p.name,p.quotas FROM kavosh_user_entitlements e
       JOIN kavosh_plan_catalog p ON p.plan_id=e.plan_id
       WHERE e.user_id=$1 AND e.status='active' AND e.starts_at<=NOW()
         AND (e.expires_at IS NULL OR e.expires_at>NOW())
       ORDER BY e.starts_at DESC LIMIT 1`,[req.auth.userId]);
    const free=await pgPool.query("SELECT plan_id,name,quotas FROM kavosh_plan_catalog WHERE plan_id='free' AND active=TRUE");
    const plan=entitlement.rows[0]||free.rows[0];
    if(!plan)return res.status(503).json({ok:false,error:'طرح پایه پیکربندی نشده است.'});
    const usage=await pgPool.query(
      "SELECT metric,COALESCE(SUM(quantity),0)::int AS used FROM kavosh_usage_events WHERE user_id=$1 AND created_at>=date_trunc('month',NOW()) GROUP BY metric",
      [req.auth.userId]);
    const used=Object.fromEntries(usage.rows.map(row=>[row.metric,Number(row.used)]));
    res.json({ok:true,plan:{id:plan.plan_id,name:plan.name},quotas:plan.quotas,used});
  } catch(error) {
    console.error('Usage lookup failed:',error.message);
    res.status(503).json({ok:false,error:'دریافت سهمیه مصرف ممکن نیست.'});
  }
});

// Authenticated self-metering endpoint. It can only consume the caller's own quota.
app.post('/api/usage/consume', requireUserSession, async (req,res) => {
  const body=req.body||{};
  const metric=String(body.metric||'');
  const rawQuantity=body.quantity === undefined ? 1 : Number(body.quantity);
  const quantity=rawQuantity;
  const idempotencyKey=normalizeUsageRequestId(body.idempotencyKey);
  if(!idempotencyKey)return res.status(400).json({ok:false,error:'شناسه درخواست معتبر نیست.'});
  if(!['chat','image','file','audio','video_edit'].includes(metric)||!Number.isSafeInteger(quantity)||quantity<1||quantity>10)
    return res.status(400).json({ok:false,error:'شاخص یا مقدار مصرف معتبر نیست.'});
  try {
    const metered=await consumeUserQuota(req.auth.userId,metric,quantity,idempotencyKey);
    if(!metered.ok) return res.status(metered.duplicate?409:429).json({ok:false,error:metered.duplicate?'این درخواست قبلاً ثبت شده است.':'سهمیه این قابلیت برای دوره جاری کافی نیست.',metric,...metered});
    return res.json({ok:true,metric,duplicate:!!metered.duplicate,used:metered.used,limit:metered.limit,remaining:metered.remaining});
  } catch(error) {
    console.error('Usage consume failed:',error.message);
    return res.status(503).json({ok:false,error:'ثبت مصرف انجام نشد.'});
  }
});


app.get('/api/user-chats', requireUserSession, async (req, res) => {
  try {
    const result = await pgPool.query(
      'SELECT chats, updated_at FROM kavosh_user_chats WHERE user_id=$1',
      [req.auth.userId]
    );
    res.json({ chats: result.rows[0] ? result.rows[0].chats : [], updatedAt: result.rows[0] ? result.rows[0].updated_at : null });
  } catch (e) {
    console.error('User chat read failed:', e.message);
    res.status(503).json({ ok: false, error: 'دریافت تاریخچه گفتگو ممکن نیست.' });
  }
});

app.post('/api/user-chats', requireUserSession, async (req, res) => {
  try {
    const chats = req.body && req.body.chats;
    if (!Array.isArray(chats)) return res.status(400).json({ ok: false, error: 'chats must be an array' });
    if (Buffer.byteLength(JSON.stringify(chats), 'utf8') > 5 * 1024 * 1024) return res.status(413).json({ ok: false, error: 'chat history too large' });
    await pgPool.query(
      `INSERT INTO kavosh_user_chats (user_id,chats) VALUES ($1,$2::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET chats=EXCLUDED.chats, updated_at=NOW()`,
      [req.auth.userId, JSON.stringify(chats.slice(-500))]
    );
    res.json({ ok: true, count: Math.min(chats.length, 500) });
  } catch (e) {
    console.error('User chat save failed:', e.message);
    res.status(503).json({ ok: false, error: 'ذخیره تاریخچه گفتگو ممکن نیست.' });
  }
});



const crypto = require('crypto');

// ==================== ورود یکپارچه ایتا (اعتبارسنجی initData) ====================
// مستندات: https://developer.eitaa.com/docs/Develop/AuthorizationViaHash
function parseEitaaInitData(initData) {
  const src = String(initData || '');
  const map = {};
  const pairs = [];
  src.split('&').forEach((part) => {
    if (!part) return;
    const eq = part.indexOf('=');
    if (eq < 0) return;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    let decoded = v;
    try { decoded = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) {}
    map[k] = decoded;
    if (k !== 'hash') pairs.push(k + '=' + decoded);
  });
  pairs.sort();
  const dataCheckString = pairs.join('\n');
  let user = null;
  try {
    if (map.user) user = JSON.parse(map.user);
  } catch (e) {}
  return {
    hash: map.hash || null,
    dataCheckString,
    authDate: Number(map.auth_date || 0),
    deviceId: map.device_id || null,
    user,
    map
  };
}

function validateEitaaInitData(initData, botToken) {
  if (!initData) return { ok: false, error: 'missing data', user: null };
  const parsed = parseEitaaInitData(initData);
  if (!parsed.user || !parsed.user.id) {
    return { ok: false, error: 'user missing', user: parsed.user };
  }
  if (!parsed.hash) {
    return { ok: false, error: 'hash missing', user: parsed.user, soft: true, authDate: parsed.authDate, deviceId: parsed.deviceId };
  }
  if (!botToken) {
    return { ok: false, error: 'EITAA_BOT_TOKEN missing', user: parsed.user, soft: true, authDate: parsed.authDate, deviceId: parsed.deviceId };
  }

  const secretKey1 = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calc1 = crypto.createHmac('sha256', secretKey1).update(parsed.dataCheckString).digest('hex');
  const secretKey2 = crypto.createHmac('sha256', botToken).update('WebAppData').digest();
  const calc2 = crypto.createHmac('sha256', secretKey2).update(parsed.dataCheckString).digest('hex');

  if (!safeEqualText(calc1, parsed.hash) && !safeEqualText(calc2, parsed.hash)) {
    return { ok: false, error: 'invalid hash', user: parsed.user, authDate: parsed.authDate, deviceId: parsed.deviceId };
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!parsed.authDate || parsed.authDate > nowSeconds + 60 || nowSeconds - parsed.authDate > 86400) {
    return { ok: false, error: 'auth_date missing, expired, or in the future', user: parsed.user, authDate: parsed.authDate, deviceId: parsed.deviceId };
  }
  return { ok: true, user: parsed.user, authDate: parsed.authDate, deviceId: parsed.deviceId };
}

function buildEitaaUserPayload(u, deviceId) {
  const eitaaId = String(u.id || '');
  let username = '';
  if (u.username) username = String(u.username).trim().replace(/\s+/g, '_').slice(0, 32);
  if (!username && u.first_name) {
    username = String(u.first_name).trim().replace(/[^\u0600-\u06FFa-zA-Z0-9_]/g, '').slice(0, 24);
  }
  if (!username) username = 'eitaa' + eitaaId.replace(/\D/g, '').slice(-6);
  const displayName = [u.first_name, u.last_name].filter(Boolean).join(' ') || username;
  const phone = String(u.phone_number || u.phone || u.mobile || '').replace(/\D/g, '');
  return {
    username,
    eitaaId,
    displayName,
    phone,
    language_code: u.language_code || 'fa',
    fromEitaa: true,
    tier: 'رایگان',
    deviceId: deviceId || null
  };
}

app.post('/api/eitaa-auth', async (req, res) => {
  try {
    const initData = req.body && (req.body.initData || req.body.init_data);
    const botToken = process.env.EITAA_BOT_TOKEN || process.env.EITAA_TOKEN || '';
    if (!initData) {
      return res.status(400).json({ error: 'initData required', ok: false });
    }
    const result = validateEitaaInitData(String(initData), botToken);
    const u = result.user || {};
    if (!result.ok || !u.id) {
      return res.status(401).json({ ok: false, error: result.error || 'Eitaa authentication could not be verified' });
    }
    const userPayload = buildEitaaUserPayload(u, result.deviceId);
    if (!pgPool || !dbReady) return res.status(503).json({ ok:false, error:'پایگاه دادهٔ نشست آماده نیست.' });
    const dbUser = await upsertEitaaUser(userPayload);
    const session = await createUserSession(dbUser, 'eitaa');
    setUserSessionCookie(res, session.token, session.expiresIn);
    if (String(userPayload.eitaaId) === KAVOSH_EITAA_OWNER_ID && adminConfig && runtimeAuthSecret.length >= 32) {
      const expiresAt = Date.now() + 8 * 60 * 60 * 1000;
      const adminToken = signAdminPayload({ sub: adminConfig.username, role: 'owner', exp: expiresAt });
      const tokenHash = require('crypto').createHash('sha256').update(adminToken).digest('hex');
      await pgPool.query(
        "INSERT INTO kavosh_admin_sessions(token_hash,username,role,expires_at) VALUES($1,$2,'owner',to_timestamp($3::double precision/1000))",
        [tokenHash,adminConfig.username,expiresAt]
      );
      // Preserve the regular Eitaa user-session cookie; this response must set BOTH cookies.
      res.append('Set-Cookie', ADMIN_COOKIE + '=' + encodeURIComponent(adminToken) + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=28800');
      userPayload.role = 'owner';
      userPayload.isAdmin = true;
      userPayload.isOwner = true;
    }
    return res.json({ ok:true, verified:true, warning:null, authenticated:true, user:userPayload });
  } catch (e) {
    console.error('eitaa-auth', e);
    res.status(500).json({ ok: false, error: e.message });
  }
});



// ===== قابلیت‌های هم‌سطح کاوش ۲ (فاز ۱ — پیاده‌سازی اصل) =====
const memoryStore = new Map(); // userKey -> [{role, content, ts}]
const knowledgeStore = []; // {id, title, text, userKey, ts}
const newsCache = { items: [], at: 0 };

app.get('/api/chat/models', (req, res) => {
  res.json({
    ok: true,
    models: [
      { id: 'gemini-2.0-flash', name: 'Gemini Flash', provider: 'google' },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', provider: 'google' },
      { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B', provider: 'groq' },
      { id: 'gpt-oss', name: 'پایه سیستم', provider: 'system' }
    ]
  });
});


app.get('/api/memory', requireUserSession, async (req, res) => {
  try {
    const result = await pgPool.query(
      'SELECT role,content,created_at FROM kavosh_user_memory WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT 50',
      [req.auth.userId]
    );
    res.json({ ok: true, items: result.rows.reverse().map(row => ({ role: row.role, content: row.content, ts: new Date(row.created_at).getTime() })) });
  } catch (e) {
    console.error('Memory read failed:', e.message);
    res.status(503).json({ ok: false, error: 'دریافت حافظه ممکن نیست.' });
  }
});

app.post('/api/memory', requireUserSession, async (req, res) => {
  try {
    const role = String((req.body && req.body.role) || 'user').slice(0, 20);
    const content = String((req.body && req.body.content) || '').slice(0, 4000);
    if (!content.trim()) return res.status(400).json({ ok: false, error: 'content required' });
    if (!['user','assistant'].includes(role)) return res.status(400).json({ ok: false, error: 'invalid role' });
    await pgPool.query('INSERT INTO kavosh_user_memory (user_id,role,content) VALUES ($1,$2,$3)', [req.auth.userId, role, content]);
    await pgPool.query(
      'DELETE FROM kavosh_user_memory WHERE user_id=$1 AND id NOT IN (SELECT id FROM kavosh_user_memory WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT 100)',
      [req.auth.userId]
    );
    const count = await pgPool.query('SELECT COUNT(*)::int AS count FROM kavosh_user_memory WHERE user_id=$1', [req.auth.userId]);
    res.json({ ok: true, count: count.rows[0].count });
  } catch (e) {
    console.error('Memory save failed:', e.message);
    res.status(503).json({ ok: false, error: 'ذخیره حافظه ممکن نیست.' });
  }
});

app.delete('/api/memory', requireUserSession, async (req, res) => {
  try {
    await pgPool.query('DELETE FROM kavosh_user_memory WHERE user_id=$1', [req.auth.userId]);
    res.json({ ok: true });
  } catch (e) {
    console.error('Memory clear failed:', e.message);
    res.status(503).json({ ok: false, error: 'پاک‌کردن حافظه ممکن نیست.' });
  }
});

app.post('/api/knowledge/ingest', requireUserSession, async (req, res) => {
  try {
    if (!(await consumeAuthLimit('knowledge_ingest', req.auth.userId, 1000000, 10 * 1000)))
      return res.status(429).json({ ok: false, error: 'تعداد ثبت اسناد دانش در ۱۵ دقیقه بیش از حد مجاز است.' });
  } catch (error) {
    console.error('Knowledge ingest rate limit unavailable:', error.message);
    return res.status(503).json({ ok: false, error: 'بررسی محدودیت ثبت سند موقتاً ممکن نیست.' });
  }
  try {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    if (typeof body.text !== 'string') return res.status(400).json({ ok: false, error: 'text must be a string' });
    const content = body.text.trim();
    if (!content) return res.status(400).json({ ok: false, error: 'text required' });
    if (content.length > 20000) return res.status(413).json({ ok: false, error: 'text too large (20000 characters max)' });
    if (body.title !== undefined && typeof body.title !== 'string')
      return res.status(400).json({ ok: false, error: 'title must be a string' });
    const title = String(body.title || 'بدون عنوان').trim().slice(0, 200) || 'بدون عنوان';
    const id = 'k_' + require('crypto').randomUUID();
    await pgPool.query(
      'INSERT INTO kavosh_knowledge_documents (id,user_id,title,content,metadata) VALUES ($1,$2,$3,$4,$5::jsonb)',
      [id, req.auth.userId, title, content, JSON.stringify({ source: 'user-ingest' })]
    );
    res.json({ ok: true, id });
  } catch (e) {
    console.error('Knowledge ingest failed:', e.message);
    res.status(503).json({ ok: false, error: 'ذخیره سند دانش ممکن نیست.' });
  }
});

app.get('/api/knowledge/search', requireUserSession, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 200);
    if (!q) return res.json({ ok: true, items: [] });
    const result = await pgPool.query(
      `SELECT id,title,LEFT(content,280) AS snippet,created_at
       FROM kavosh_knowledge_documents
       WHERE user_id=$1 AND (title ILIKE $2 OR content ILIKE $2)
       ORDER BY created_at DESC LIMIT 20`,
      [req.auth.userId, '%' + q.replace(/[\\%_]/g, '\\$&') + '%']
    );
    res.json({ ok: true, items: result.rows.map(row => ({ id: row.id, title: row.title, snippet: row.snippet, ts: new Date(row.created_at).getTime() })) });
  } catch (e) {
    console.error('Knowledge search failed:', e.message);
    res.status(503).json({ ok: false, error: 'جستجو در دانش ذخیره‌شده ممکن نیست.' });
  }
});


app.get('/api/news', async (req, res) => {
  try {
    const now = Date.now();
    if (newsCache.items.length && (now - newsCache.at) < 60 * 1000) return res.json({ ok: true, items: newsCache.items, cached: true });
    const published = await pgPool.query(
      "SELECT id,title,body,created_at,expires_at FROM kavosh_admin_news WHERE expires_at IS NULL OR expires_at > NOW() ORDER BY created_at DESC LIMIT 50"
    );
    const items = published.rows.map(row => ({
      id: row.id, title: row.title, body: row.body, source: 'kavosh',
      imageUrl: '/api/news/' + row.id + '/image',
      ts: new Date(row.created_at).getTime(),
      expiresAt: row.expires_at ? new Date(row.expires_at).getTime() : null
    }));
    // RSS is supplemental; administrator-published Kavosh news is always included first.
    try {
      const r = await fetch('https://www.farsnews.ir/rss', { signal: AbortSignal.timeout(8000) });
      const xml = await r.text();
      const blocks = xml.split('<item>').slice(1, 8);
      const rss = blocks.map(b => {
        const title = (b.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/) || b.match(/<title>(.*?)<\/title>/) || [])[1] || '';
        const link = (b.match(/<link>(.*?)<\/link>/) || [])[1] || '';
        return { title: String(title).replace(/<[^>]+>/g, '').trim(), link: String(link).trim(), source: 'news' };
      }).filter(x => x.title);
      items.push(...rss);
    } catch (_) {}
    newsCache.items = items; newsCache.at = now;
    res.json({ ok: true, items, cached: false });
  } catch (e) {
    console.error('News delivery failed:', e.message);
    res.status(503).json({ ok: false, error: 'دریافت اخبار در حال حاضر ممکن نیست.' });
  }
});

app.get('/api/admin/news', requireOwnerSession, async (req,res) => {
  try {const q=await pgPool.query('SELECT id,title,created_at,expires_at FROM kavosh_admin_news ORDER BY created_at DESC LIMIT 100');res.json({ok:true,items:q.rows});}
  catch(e){res.status(503).json({ok:false,error:'فهرست اخبار دریافت نشد.'});}
});
app.delete('/api/admin/news/:id', requireOwnerSession, async (req,res) => {
  try {const q=await pgPool.query('DELETE FROM kavosh_admin_news WHERE id=$1 RETURNING id',[req.params.id]);if(!q.rowCount)return res.status(404).json({ok:false,error:'خبر پیدا نشد.'});newsCache.at=0;res.json({ok:true});}
  catch(e){res.status(503).json({ok:false,error:'حذف خبر انجام نشد.'});}
});
app.get('/api/news/:id/image', async (req,res) => {
  try {
    if(!/^\d+$/.test(String(req.params.id||'')))return res.status(400).end();
    const result=await pgPool.query('SELECT image_data,image_mime FROM kavosh_admin_news WHERE id=$1 LIMIT 1',[req.params.id]);
    if(!result.rowCount||!result.rows[0].image_data||!result.rows[0].image_mime)return res.status(404).end();
    res.setHeader('Content-Type',result.rows[0].image_mime);
    res.setHeader('Cache-Control','public, max-age=3600');
    res.setHeader('X-Content-Type-Options','nosniff');
    return res.send(result.rows[0].image_data);
  }catch(error){return res.status(503).end();}
});

app.post('/api/web-search', async (req, res) => {
  try {
    const q = String((req.body && req.body.q) || req.query.q || '').trim().slice(0, 200);
    if (!q) return res.status(400).json({ ok: false, error: 'q required' });
    // جستجوی سبک از طریق DuckDuckGo instant answer (عمومی)
    const url = 'https://api.duckduckgo.com/?q=' + encodeURIComponent(q) + '&format=json&no_html=1&skip_disambig=1';
    const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const data = await r.json().catch(function () { return {}; });
    const results = [];
    if (data.AbstractText) {
      results.push({ title: data.Heading || q, snippet: data.AbstractText, url: data.AbstractURL || '' });
    }
    (data.RelatedTopics || []).slice(0, 8).forEach(function (t) {
      if (t.Text) results.push({ title: (t.Text || '').slice(0, 80), snippet: t.Text, url: t.FirstURL || '' });
      if (t.Topics) t.Topics.slice(0, 3).forEach(function (x) {
        if (x.Text) results.push({ title: (x.Text || '').slice(0, 80), snippet: x.Text, url: x.FirstURL || '' });
      });
    });
    res.json({ ok: true, q, results: results.slice(0, 10) });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});


app.post('/api/files/create', requireUserSession, async (req, res) => {
  try {
    if (!(await consumeAuthLimit('file_upload', req.auth.userId, 1000000, 10 * 1000)))
      return res.status(429).json({ok:false,error:'تعداد بارگذاری فایل در ۱۵ دقیقه بیش از حد مجاز است.'});
  } catch (error) {
    console.error('File create rate limit unavailable:', error.message);
    return res.status(503).json({ok:false,error:'بررسی محدودیت بارگذاری موقتاً ممکن نیست.'});
  }
  const body=req.body||{};
  const name=String(body.name||('file-'+Date.now()+'.txt')).replace(/[^\w\u0600-\u06FF.\-]+/g,'_').slice(0,80);
  const content=typeof body.content==='string'?body.content:'';
  const size=Buffer.byteLength(content,'utf8');
  if(size>2*1024*1024)return res.status(413).json({ok:false,error:'file too large (2 MB max)'});
  let requestId=null, quotaReserved=false, persisted=false;
  try {
    requestId=normalizeUsageRequestId(body.requestId);
    if(!requestId)return res.status(400).json({ok:false,error:'شناسه درخواست معتبر نیست.'});
    const q=await consumeUserQuota(req.auth.userId,'file',1,requestId);
    if(!q.ok)return res.status(q.duplicate?409:429).json({ok:false,error:q.duplicate?'این درخواست قبلاً ثبت شده است.':'سهمیه فایل ماهانه تمام شده است.',usage:q});
    quotaReserved=true;
    const id='file_'+require('crypto').randomUUID();
    await pgPool.query(
      'INSERT INTO kavosh_user_files (id,user_id,name,mime_type,content_text,size_bytes) VALUES ($1,$2,$3,$4,$5,$6)',
      [id,req.auth.userId,name,'text/plain; charset=utf-8',content,size]
    );
    persisted=true;
    const b64=Buffer.from(content,'utf8').toString('base64');
    res.json({ok:true,id,name,size,dataUrl:'data:text/plain;charset=utf-8;base64,'+b64});
  }catch(e){if(quotaReserved&&!persisted)await refundUserQuotaReservation(req.auth.userId,'file',requestId).catch(()=>{});console.error('File create failed:',e.message);res.status(503).json({ok:false,error:'ذخیره فایل ممکن نیست.'});}
});



// ===== همه ماژول‌های هم‌سطح کاوش۲ (پیاده‌سازی اصل — حافظه سرور) =====
const v2db = {
  classes: [],
  classBooks: [],
  grades: [],
  contests: [],
  tickets: [],
  banks: [{ id: 'b1', name: 'بانک کاوش', balance: 0 }],
  bourse: { holdings: {}, cash: 1000000 },
  market: [{ id: 'm1', name: 'سهام نمونه', price: 1200 }],
  shop: [{ id: 's1', name: 'پکیج پیام اضافه', price: 50000 }],
  purchases: [],
  plans: [
    { id: 'free', name: 'رایگان', price: 0 },
    { id: 'premium', name: 'پریمیوم', price: 25000 },
    { id: 'pro', name: 'پرو', price: 50000 }
  ],
  notifications: [],
  messages: [],
  rooms: {},
  videos: [],
  teacherName: 'معلم کاوش',
  teacherChat: [],
  ktba: { status: 'idle', hp: 100 },
  files: []
};

function uid(prefix) {
  return String(prefix || 'id') + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
}

app.get('/api/v2-features', (req, res) => {
  res.json({
    ok: true,
    phase: 'all',
    enabled: [
      'chat', 'image', 'auth', 'memory', 'knowledge', 'news', 'web-search', 'files',
      'models', 'health', 'classes', 'grades', 'class-books', 'contests', 'tickets',
      'banks', 'bourse', 'market', 'shop', 'plans', 'purchases', 'notifications',
      'messages', 'room', 'video', 'teacher-chat', 'ktba', 'me'
    ]
  });
});

app.get('/api/me', (req, res) => {
  const user = String(req.query.user || req.query.uid || 'guest');
  res.json({
    ok: true,
    user: {
      id: user,
      username: user,
      tier: 'رایگان',
      cash: v2db.bourse.cash,
      notifications: (v2db.notifications || []).filter(n => !n.user || n.user === user).slice(-20)
    }
  });
});

app.get('/api/plans', async (req,res) => {
  try {
    if(!pgPool||!dbReady)return res.status(503).json({ok:false,error:'فهرست طرح‌ها فعلاً در دسترس نیست.'});
    const result=await pgPool.query('SELECT plan_id AS id,name,price,currency,quotas FROM kavosh_plan_catalog WHERE active=TRUE ORDER BY sort_order,price');
    res.json({ok:true,plans:result.rows.map(p=>({...p,price:Number(p.price)/10,amount:Number(p.price)}))});
  }catch(error){res.status(503).json({ok:false,error:'دریافت طرح‌ها انجام نشد.'});}
});

// Purchases are owned by the authenticated account and persisted in PostgreSQL.
// Client-provided usernames, prices, amounts and payment statuses are never authoritative.
app.get('/api/purchases', requireUserSession, async (req, res) => {
  try {
    if (!pgPool || !dbReady) return res.status(503).json({ ok: false, error: 'پایگاه داده آماده نیست.' });
    const result = await pgPool.query(
      'SELECT id, plan_id, amount, currency, status, metadata, created_at FROM kavosh_purchases WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',
      [req.auth.userId]
    );
    const items = result.rows.map(row => ({
      id: row.id,
      user: req.auth.userId,
      planId: row.plan_id,
      name: row.metadata && row.metadata.planName ? row.metadata.planName : row.plan_id,
      price: row.metadata && Number.isFinite(Number(row.metadata.priceToman)) ? Number(row.metadata.priceToman) : Number(row.amount) / 10,
      amount: Number(row.amount),
      currency: row.currency,
      status: row.status,
      ts: new Date(row.created_at).getTime()
    }));
    return res.json({ ok: true, items });
  } catch (error) {
    console.error('Purchase list failed:', error.message);
    return res.status(500).json({ ok: false, error: 'دریافت خریدها انجام نشد.' });
  }
});

app.post('/api/purchases', requireUserSession, async (req, res) => {
  try {
    if (!pgPool || !dbReady) return res.status(503).json({ ok: false, error: 'پایگاه داده آماده نیست.' });
    const planId = String((req.body && req.body.planId) || '').trim().slice(0, 80);
    const planResult = await pgPool.query('SELECT plan_id AS id,name,price,currency FROM kavosh_plan_catalog WHERE plan_id=$1 AND active=TRUE',[planId]);
    const plan = planResult.rows[0];
    if (!plan) return res.status(400).json({ ok: false, error: 'طرح انتخاب‌شده معتبر نیست.' });
    const priceToman = Math.round(Number(plan.price) / 10);
    if (!Number.isSafeInteger(priceToman) || priceToman < 0 || priceToman > 100000000) {
      return res.status(400).json({ ok: false, error: 'قیمت طرح معتبر نیست.' });
    }
    const purchaseId = require('crypto').randomUUID();
    const metadata = { planName: String(plan.name || plan.id).slice(0, 100), priceToman, createdBy: 'user-session' };
    const result = await pgPool.query(
      'INSERT INTO kavosh_purchases (id,user_id,plan_id,amount,currency,status,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) RETURNING id,plan_id,amount,currency,status,created_at',
      [purchaseId, req.auth.userId, plan.id, priceToman * 10, 'IRR', 'pending', JSON.stringify(metadata)]
    );
    const row = result.rows[0];
    const item = { id: row.id, user: req.auth.userId, planId: row.plan_id, name: metadata.planName, price: priceToman, amount: Number(row.amount), currency: row.currency, status: row.status, ts: new Date(row.created_at).getTime() };
    return res.status(201).json({ ok: true, item });
  } catch (error) {
    console.error('Purchase create failed:', error.message);
    return res.status(500).json({ ok: false, error: 'ثبت خرید انجام نشد.' });
  }
});

app.post('/api/purchases/update', requireAdminSession, async (req, res) => {
  try {
    if (!pgPool || !dbReady) return res.status(503).json({ ok: false, error: 'پایگاه داده آماده نیست.' });
    const id = String((req.body && req.body.id) || '').trim();
    const status = String((req.body && req.body.status) || '').trim();
    // "paid" is reserved for a verified payment-provider callback, never manual/client updates.
    if (!id || !['failed', 'cancelled', 'refunded'].includes(status)) {
      return res.status(400).json({ ok: false, error: 'وضعیت درخواستی معتبر نیست؛ پرداخت موفق فقط پس از تأیید درگاه ثبت می‌شود.' });
    }
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        'UPDATE kavosh_purchases SET status=$2,updated_at=NOW() WHERE id=$1 AND status <> \'paid\' RETURNING id,user_id,plan_id,amount,currency,status,metadata,created_at',
        [id, status]
      );
      if (!updated.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: 'خرید پیدا نشد یا قبلاً پرداخت شده است.' });
      }
      const row = updated.rows[0];
      await client.query(
        'INSERT INTO kavosh_audit_log(actor_user_id,action,resource_type,resource_id,details) VALUES($1,$2,$3,$4,$5::jsonb)',
        [null, 'purchase.status_changed', 'purchase', id, JSON.stringify({ status, userId: row.user_id })]
      );
      await client.query('COMMIT');
      return res.json({ ok: true, item: { id: row.id, user: row.user_id, planId: row.plan_id, amount: Number(row.amount), currency: row.currency, status: row.status, ...(row.metadata || {}) } });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Purchase status update failed:', error.message);
    return res.status(500).json({ ok: false, error: 'به‌روزرسانی وضعیت خرید انجام نشد.' });
  }
});

app.get('/api/classes', (req, res) => {
  res.json({ ok: true, items: v2db.classes });
});

app.post('/api/classes', requireAdminSession, (req, res) => {
  const name = String((req.body && req.body.name) || 'کلاس جدید').slice(0, 80);
  const teacher = String((req.body && req.body.teacher) || 'معلم').slice(0, 40);
  const item = { id: uid('cls'), name, teacher, members: [], ts: Date.now() };
  v2db.classes.push(item);
  res.json({ ok: true, item });
});

app.post('/api/classes/join', requireUserSession, (req, res) => {
  const id = String((req.body && req.body.id) || '');
  const user = String(req.auth.userId);
  const cls = v2db.classes.find(c => c.id === id);
  if (!cls) return res.status(404).json({ ok: false, error: 'class not found' });
  if (!cls.members.includes(user)) cls.members.push(user);
  res.json({ ok: true, item: cls });
});

app.post('/api/classes/delete', requireAdminSession, (req, res) => {
  const id = String((req.body && req.body.id) || req.query.id || '');
  const before = v2db.classes.length;
  v2db.classes = v2db.classes.filter(c => c.id !== id);
  res.json({ ok: true, removed: before - v2db.classes.length });
});

app.get('/api/class-books', (req, res) => {
  const classId = String(req.query.classId || '');
  const items = classId ? v2db.classBooks.filter(b => b.classId === classId) : v2db.classBooks;
  res.json({ ok: true, items });
});

app.post('/api/class-books', requireAdminSession, (req, res) => {
  const classId = String((req.body && req.body.classId) || '');
  const title = String((req.body && req.body.title) || 'کتاب').slice(0, 120);
  const item = { id: uid('book'), classId, title, ts: Date.now() };
  v2db.classBooks.push(item);
  res.json({ ok: true, item });
});

app.get('/api/class-package', (req, res) => {
  res.json({
    ok: true,
    package: {
      name: 'پکیج کلاسی پایه',
      lessons: 12,
      price: 75000,
      features: ['کتاب', 'نمره', 'چت معلم']
    }
  });
});

app.get('/api/grades', requireUserSession, (req, res) => {
  const user = String(req.auth.userId);
  const items = v2db.grades.filter(g => g.user === user);
  res.json({ ok: true, items });
});

app.post('/api/grades', requireAdminSession, (req, res) => {
  const user = String(req.auth.userId);
  const subject = String((req.body && req.body.subject) || 'عمومی').slice(0, 60);
  const score = Number((req.body && req.body.score) || 0);
  const item = { id: uid('gr'), user, subject, score, ts: Date.now() };
  v2db.grades.push(item);
  res.json({ ok: true, item });
});

app.get('/api/contests', (req, res) => {
  res.json({ ok: true, items: v2db.contests });
});

app.post('/api/contests', requireAdminSession, (req, res) => {
  const title = String((req.body && req.body.title) || 'مسابقه').slice(0, 100);
  const item = { id: uid('ct'), title, entries: [], ts: Date.now() };
  v2db.contests.push(item);
  res.json({ ok: true, item });
});

app.post('/api/contests/join', requireUserSession, (req, res) => {
  const id = String((req.body && req.body.id) || '');
  const user = String(req.auth.userId);
  const c = v2db.contests.find(x => x.id === id);
  if (!c) return res.status(404).json({ ok: false, error: 'not found' });
  if (!c.entries.includes(user)) c.entries.push(user);
  res.json({ ok: true, item: c });
});

app.get('/api/tickets', requireUserSession, (req, res) => {
  const user = String(req.auth.userId);
  const items = v2db.tickets.filter(t => t.user === user);
  res.json({ ok: true, items });
});

app.post('/api/tickets', requireUserSession, (req, res) => {
  const user = String((req.body && req.body.user) || 'guest');
  const text = String((req.body && req.body.text) || '').slice(0, 2000);
  if (!text.trim()) return res.status(400).json({ ok: false, error: 'text required' });
  const item = { id: uid('tk'), user, text, status: 'open', replies: [], ts: Date.now() };
  v2db.tickets.push(item);
  res.json({ ok: true, item });
});

app.post('/api/tickets/reply', requireAdminSession, (req, res) => {
  const id = String((req.body && req.body.id) || '');
  const from = 'admin';
  const text = String((req.body && req.body.text) || '').slice(0, 2000);
  const item = v2db.tickets.find(t => t.id === id);
  if (!item) return res.status(404).json({ ok: false, error: 'not found' });
  item.replies.push({ from, text, ts: Date.now() });
  res.json({ ok: true, item });
});

app.get('/api/banks', (req, res) => {
  res.json({ ok: true, items: v2db.banks });
});

app.get('/api/market', (req, res) => {
  res.json({ ok: true, items: v2db.market });
});

app.get('/api/bourse', (req, res) => {
  res.json({ ok: true, cash: v2db.bourse.cash, holdings: v2db.bourse.holdings, market: v2db.market });
});

app.get('/api/bourse/holdings', (req, res) => {
  res.json({ ok: true, holdings: v2db.bourse.holdings, cash: v2db.bourse.cash });
});

app.post('/api/bourse/grant', requireAdminSession, (req, res) => {
  const amount = Number((req.body && req.body.amount) || 0);
  v2db.bourse.cash += amount;
  res.json({ ok: true, cash: v2db.bourse.cash });
});

app.post('/api/bourse/teacher-grant', requireAdminSession, (req, res) => {
  const amount = Number((req.body && req.body.amount) || 0);
  const user = String((req.body && req.body.user) || 'student');
  v2db.notifications.push({ user, text: 'کمک‌هزینه معلم: ' + amount, ts: Date.now() });
  v2db.bourse.cash += amount;
  res.json({ ok: true, cash: v2db.bourse.cash });
});

app.post('/api/bourse/transfer', requireAdminSession, (req, res) => {
  const symbol = String((req.body && req.body.symbol) || 'm1');
  const qty = Number((req.body && req.body.qty) || 0);
  const side = String((req.body && req.body.side) || 'buy');
  const m = v2db.market.find(x => x.id === symbol) || v2db.market[0];
  if (!m || !qty) return res.status(400).json({ ok: false, error: 'invalid' });
  const cost = m.price * qty;
  if (side === 'buy') {
    if (v2db.bourse.cash < cost) return res.status(400).json({ ok: false, error: 'موجودی کافی نیست' });
    v2db.bourse.cash -= cost;
    v2db.bourse.holdings[m.id] = (v2db.bourse.holdings[m.id] || 0) + qty;
  } else {
    const have = v2db.bourse.holdings[m.id] || 0;
    if (have < qty) return res.status(400).json({ ok: false, error: 'سهام کافی نیست' });
    v2db.bourse.holdings[m.id] = have - qty;
    v2db.bourse.cash += cost;
  }
  res.json({ ok: true, cash: v2db.bourse.cash, holdings: v2db.bourse.holdings });
});

app.get('/api/shop', async (req,res) => {
  try {
    if(!pgPool||!dbReady)return res.status(503).json({ok:false,error:'فروشگاه فعلاً در دسترس نیست.'});
    const result=await pgPool.query('SELECT item_id AS id,name,description,price,currency,stock FROM kavosh_shop_items WHERE active=TRUE ORDER BY name');
    res.json({ok:true,items:result.rows.map(x=>({...x,price:Number(x.price)}))});
  }catch(error){res.status(503).json({ok:false,error:'دریافت فروشگاه انجام نشد.'});}
});

app.post('/api/shop/buy', requireUserSession, async (req,res) => {
  const itemId=String((req.body||{}).id||'').slice(0,80);
  const quantity=Math.floor(Number((req.body||{}).quantity||1));
  if(!itemId||!Number.isInteger(quantity)||quantity<1||quantity>20)return res.status(400).json({ok:false,error:'کالا یا تعداد معتبر نیست.'});
  const client=await pgPool.connect();
  try{
    await client.query('BEGIN');
    const item=await client.query('SELECT item_id,name,price,currency,stock FROM kavosh_shop_items WHERE item_id=$1 AND active=TRUE FOR UPDATE',[itemId]);
    if(!item.rows.length){await client.query('ROLLBACK');return res.status(404).json({ok:false,error:'کالا پیدا نشد.'});}
    const row=item.rows[0];
    if(row.stock!==null&&Number(row.stock)<quantity){await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'موجودی کالا کافی نیست.'});}
    const total=Number(row.price)*quantity;
    if(!Number.isSafeInteger(total)){await client.query('ROLLBACK');return res.status(400).json({ok:false,error:'مبلغ سفارش معتبر نیست.'});}
    const id=require('crypto').randomUUID();
    await client.query("INSERT INTO kavosh_shop_orders(id,user_id,item_id,quantity,unit_price,total_amount,currency,status) VALUES($1,$2,$3,$4,$5,$6,$7,'pending')",[id,req.auth.userId,itemId,quantity,row.price,total,row.currency]);
    await client.query('COMMIT');
    res.status(201).json({ok:true,order:{id,itemId,name:row.name,quantity,unitPrice:Number(row.price),totalAmount:total,currency:row.currency,status:'pending'}});
  }catch(error){await client.query('ROLLBACK').catch(()=>{});console.error('Shop order failed:',error.message);res.status(503).json({ok:false,error:'ثبت سفارش انجام نشد.'});}
  finally{client.release();}
});

app.get('/api/shop/orders', requireUserSession, async (req,res) => {
  try{
    const result=await pgPool.query('SELECT o.id,o.item_id,o.quantity,o.unit_price,o.total_amount,o.currency,o.status,o.created_at,i.name FROM kavosh_shop_orders o JOIN kavosh_shop_items i ON i.item_id=o.item_id WHERE o.user_id=$1 ORDER BY o.created_at DESC LIMIT 100',[req.auth.userId]);
    res.json({ok:true,orders:result.rows.map(o=>({...o,unit_price:Number(o.unit_price),total_amount:Number(o.total_amount)}))});
  }catch(error){res.status(503).json({ok:false,error:'دریافت سفارش‌ها انجام نشد.'});}
});


// Admin-managed catalog and order review. Approval is an order workflow state,
// not proof of online payment and does not create a subscription.
app.post('/api/admin/plans', requireAdminSession, async (req,res) => {
  const b=req.body||{};
  const id=String(b.id||'').trim().slice(0,80), name=String(b.name||'').trim().slice(0,100);
  const price=Math.round(Number(b.amount));
  const quotas=b.quotas&&typeof b.quotas==='object'&&!Array.isArray(b.quotas)?b.quotas:{};
  if(!id||!name||!Number.isSafeInteger(price)||price<0||price>100000000000)return res.status(400).json({ok:false,error:'اطلاعات طرح معتبر نیست.'});
  for(const key of Object.keys(quotas))if(!['chat','image','file'].includes(key)||!Number.isInteger(Number(quotas[key]))||Number(quotas[key])<0||Number(quotas[key])>1000000)return res.status(400).json({ok:false,error:'سهمیه طرح معتبر نیست.'});
  try{
    await pgPool.query(`INSERT INTO kavosh_plan_catalog(plan_id,name,price,currency,quotas,active,sort_order)
      VALUES($1,$2,$3,'IRR',$4::jsonb,COALESCE($5,TRUE),COALESCE($6,0))
      ON CONFLICT(plan_id) DO UPDATE SET name=EXCLUDED.name,price=EXCLUDED.price,quotas=EXCLUDED.quotas,active=EXCLUDED.active,sort_order=EXCLUDED.sort_order,updated_at=NOW()`,
      [id,name,price,JSON.stringify(quotas),typeof b.active==='boolean'?b.active:null,Number.isInteger(b.sortOrder)?b.sortOrder:null]);
    res.json({ok:true});
  }catch(error){res.status(503).json({ok:false,error:'ذخیره طرح انجام نشد.'});}
});

app.post('/api/admin/shop/items', requireAdminSession, async (req,res) => {
  const b=req.body||{}, id=String(b.id||'').trim().slice(0,80), name=String(b.name||'').trim().slice(0,120), price=Math.round(Number(b.amount));
  if(!id||!name||!Number.isSafeInteger(price)||price<0||price>100000000000)return res.status(400).json({ok:false,error:'اطلاعات کالا معتبر نیست.'});
  const stock=b.stock===null||b.stock===undefined?null:Number(b.stock);
  if(stock!==null&&(!Number.isInteger(stock)||stock<0||stock>1000000))return res.status(400).json({ok:false,error:'موجودی معتبر نیست.'});
  try{
    await pgPool.query(`INSERT INTO kavosh_shop_items(item_id,name,description,price,currency,active,stock)
      VALUES($1,$2,$3,$4,'IRR',COALESCE($5,TRUE),$6)
      ON CONFLICT(item_id) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,price=EXCLUDED.price,active=EXCLUDED.active,stock=EXCLUDED.stock,updated_at=NOW()`,
      [id,name,String(b.description||'').slice(0,500),price,typeof b.active==='boolean'?b.active:null,stock]);
    res.json({ok:true});
  }catch(error){res.status(503).json({ok:false,error:'ذخیره کالا انجام نشد.'});}
});

app.post('/api/admin/shop/orders/update', requireAdminSession, async (req,res) => {
  const id=String((req.body||{}).id||''), status=String((req.body||{}).status||'');
  if(!id||!['approved','rejected','cancelled'].includes(status))return res.status(400).json({ok:false,error:'وضعیت سفارش معتبر نیست.'});
  const client=await pgPool.connect();
  try{
    await client.query('BEGIN');
    const order=await client.query('SELECT id,item_id,quantity,status FROM kavosh_shop_orders WHERE id=$1 FOR UPDATE',[id]);
    if(!order.rows.length){await client.query('ROLLBACK');return res.status(404).json({ok:false,error:'سفارش پیدا نشد.'});}
    if(order.rows[0].status!=='pending'){await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'این سفارش قبلاً بررسی شده است.'});}
    if(status==='approved'){
      const item=await client.query('SELECT stock FROM kavosh_shop_items WHERE item_id=$1 FOR UPDATE',[order.rows[0].item_id]);
      if(item.rows[0]&&item.rows[0].stock!==null){
        const changed=await client.query('UPDATE kavosh_shop_items SET stock=stock-$2,updated_at=NOW() WHERE item_id=$1 AND stock >= $2 RETURNING item_id',[order.rows[0].item_id,order.rows[0].quantity]);
        if(!changed.rows.length){await client.query('ROLLBACK');return res.status(409).json({ok:false,error:'موجودی کافی نیست.'});}
      }
    }
    await client.query('UPDATE kavosh_shop_orders SET status=$2,updated_at=NOW() WHERE id=$1',[id,status]);
    await client.query('INSERT INTO kavosh_audit_log(actor_user_id,action,resource_type,resource_id,details) VALUES(NULL,$1,$2,$3,$4::jsonb)',['shop_order.'+status,'shop_order',id,JSON.stringify({status})]);
    await client.query('COMMIT');res.json({ok:true,id,status});
  }catch(error){await client.query('ROLLBACK').catch(()=>{});res.status(503).json({ok:false,error:'به‌روزرسانی سفارش انجام نشد.'});}
  finally{client.release();}
});

app.post('/api/admin/notifications', requireOwnerSession, async (req,res) => {
  try {
    const text=String((req.body&&req.body.text)||'').trim().slice(0,500);
    const target=String((req.body&&req.body.user)||'').trim().slice(0,80);
    const expiresAt=req.body&&req.body.expiresAt?new Date(req.body.expiresAt):null;
    if(!text)return res.status(400).json({ok:false,error:'متن اعلان الزامی است.'});
    if(expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date()))return res.status(400).json({ok:false,error:'تاریخ انقضا باید در آینده باشد.'});
    let userId=null;
    if(target){const user=await pgPool.query('SELECT id FROM kavosh_users WHERE lower(username)=lower($1) LIMIT 1',[target]);if(!user.rowCount)return res.status(404).json({ok:false,error:'کاربر گیرنده پیدا نشد.'});userId=user.rows[0].id;}
    const saved=await pgPool.query('INSERT INTO kavosh_notifications(user_id,text,expires_at,created_by) VALUES($1,$2,$3,$4) RETURNING id',[userId,text,expiresAt,req.adminSession.sub]);
    return res.json({ok:true,item:{id:saved.rows[0].id}});
  }catch(error){console.error('Admin notification failed:',error.message);return res.status(503).json({ok:false,error:'ثبت اعلان مدیر انجام نشد.'});}
});
app.get('/api/admin/notifications', requireOwnerSession, async (req,res) => {
  try { const q=await pgPool.query("SELECT n.id,n.text,n.created_at,n.expires_at,u.username FROM kavosh_notifications n LEFT JOIN kavosh_users u ON u.id=n.user_id WHERE n.expires_at IS NULL OR n.expires_at>NOW() ORDER BY n.created_at DESC LIMIT 100");res.json({ok:true,items:q.rows}); }
  catch(e){res.status(503).json({ok:false,error:'فهرست اعلان‌ها دریافت نشد.'});}
});
app.delete('/api/admin/notifications/:id', requireOwnerSession, async (req,res) => {
  try {const q=await pgPool.query('DELETE FROM kavosh_notifications WHERE id=$1 RETURNING id',[req.params.id]);if(!q.rowCount)return res.status(404).json({ok:false,error:'اعلان پیدا نشد.'});res.json({ok:true});}
  catch(e){res.status(503).json({ok:false,error:'حذف اعلان انجام نشد.'});}
});

app.post('/api/admin/news', requireOwnerSession, async (req,res) => {
  try {
    const title=String((req.body&&req.body.title)||'').trim().slice(0,140);
    const body=String((req.body&&req.body.body)||'').trim().slice(0,5000);
    const data=String((req.body&&req.body.imageData)||'');
    const expiresAt=req.body&&req.body.expiresAt?new Date(req.body.expiresAt):null;
    if(!title||!body)return res.status(400).json({ok:false,error:'عنوان و متن خبر الزامی است.'});
    if(expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date()))return res.status(400).json({ok:false,error:'تاریخ انقضا باید در آینده باشد.'});
    let mime=null, bytes=null;
    if(data){
      const match=data.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
      if(!match)return res.status(400).json({ok:false,error:'فرمت تصویر معتبر نیست.'});
      mime=match[1];bytes=Buffer.from(match[2],'base64');
      if(bytes.length>5*1024*1024)return res.status(413).json({ok:false,error:'حجم تصویر نباید بیشتر از ۵ مگابایت باشد.'});
      const signatures={'image/png':'89504e470d0a1a0a','image/jpeg':'ffd8ff','image/webp':'52494646'};
      if(!bytes.subarray(0,signatures[mime].length/2).equals(Buffer.from(signatures[mime],'hex')) || (mime==='image/webp' && bytes.subarray(8,12).toString('ascii')!=='WEBP'))return res.status(400).json({ok:false,error:'محتوای فایل با نوع تصویر هم‌خوانی ندارد.'});
    }
    const saved=await pgPool.query('INSERT INTO kavosh_admin_news(title,body,image_data,image_mime,author,expires_at) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,created_at',[title,body,bytes,mime,req.adminSession.sub,expiresAt]);
    newsCache.at=0; return res.json({ok:true,item:{id:saved.rows[0].id}});
  }catch(error){console.error('Admin news publish failed:',error.message);return res.status(503).json({ok:false,error:'ذخیره خبر انجام نشد؛ اتصال پایگاه‌داده را بررسی کنید.'});}
});

app.get('/api/notifications', requireUserSession, async (req, res) => {
  try {const q=await pgPool.query("SELECT id,text,created_at AS ts,expires_at FROM kavosh_notifications WHERE (user_id IS NULL OR user_id=$1) AND (expires_at IS NULL OR expires_at>NOW()) ORDER BY created_at DESC LIMIT 50",[req.auth.userId]);res.json({ok:true,items:q.rows});}
  catch(e){console.error('Notifications delivery failed:',e.message);res.status(503).json({ok:false,error:'دریافت اعلان‌ها ممکن نیست.'});}
});

app.post('/api/notifications', requireUserSession, (req, res) => {
  const user = req.auth.userId;
  const text = String((req.body && req.body.text) || '').trim().slice(0, 500);
  if (!text) return res.status(400).json({ ok: false, error: 'متن اعلان الزامی است.' });
  const item = { id: uid('nt'), user, text, ts: Date.now() };
  v2db.notifications.push(item);
  res.json({ ok: true, item });
});

// ===== Account-scoped social layer (PostgreSQL) =====
app.get('/api/messages', requireUserSession, async (req,res) => {
  try {
    const room=String(req.query.room||'global').slice(0,80);
    const q=await pgPool.query("SELECT m.id,m.room_key AS room,m.body AS text,m.created_at AS ts,u.username,u.display_name AS displayName FROM kavosh_social_messages m JOIN kavosh_users u ON u.id=m.sender_id WHERE m.room_key=$1 AND m.recipient_id IS NULL ORDER BY m.created_at DESC LIMIT 100",[room]);
    res.json({ok:true,items:q.rows.reverse()});
  } catch(e){res.status(503).json({ok:false,error:'دریافت پیام‌ها ممکن نشد.'});}
});
app.post('/api/messages', requireUserSession, async (req,res) => {
  try {
    const room=String((req.body||{}).room||'global').trim().slice(0,80);
    const body=String((req.body||{}).text||'').trim().slice(0,1000);
    if(!body) return res.status(400).json({ok:false,error:'متن پیام الزامی است.'});
    const q=await pgPool.query("INSERT INTO kavosh_social_messages(sender_id,room_key,body) VALUES($1,$2,$3) RETURNING id,room_key AS room,body AS text,created_at AS ts",[req.auth.userId,room,body]);
    res.json({ok:true,item:{...q.rows[0],user:req.auth.user.username}});
  } catch(e){res.status(503).json({ok:false,error:'ذخیره پیام ممکن نشد.'});}
});
app.get('/api/messages/inbox',requireUserSession,async(req,res)=>{
  try{
    const q=await pgPool.query(`WITH conversations AS (
      SELECT CASE WHEN sender_id=$1 THEN recipient_id ELSE sender_id END AS other_id,
        MAX(created_at) AS latest_at
      FROM kavosh_social_messages
      WHERE recipient_id IS NOT NULL AND (sender_id=$1 OR recipient_id=$1)
      GROUP BY CASE WHEN sender_id=$1 THEN recipient_id ELSE sender_id END
    )
    SELECT u.id,u.username,u.display_name AS "displayName",m.id AS "messageId",m.body AS "lastMessage",m.created_at AS "lastAt",
      (SELECT COUNT(*)::int FROM kavosh_social_messages unread WHERE unread.sender_id=u.id AND unread.recipient_id=$1 AND unread.read_at IS NULL) AS unread
    FROM conversations c JOIN kavosh_users u ON u.id=c.other_id
    JOIN LATERAL (SELECT id,body,created_at FROM kavosh_social_messages WHERE recipient_id IS NOT NULL AND ((sender_id=$1 AND recipient_id=u.id) OR (sender_id=u.id AND recipient_id=$1)) ORDER BY created_at DESC LIMIT 1) m ON TRUE
    ORDER BY c.latest_at DESC LIMIT 100`,[req.auth.userId]);
    res.json({ok:true,items:q.rows});
  }catch(e){res.status(503).json({ok:false,error:'صندوق پیام‌ها در دسترس نیست.'});}
});
app.post('/api/messages/direct/:userId/read',requireUserSession,async(req,res)=>{
  try{
    const q=await pgPool.query("UPDATE kavosh_social_messages SET read_at=NOW() WHERE sender_id=$1 AND recipient_id=$2 AND read_at IS NULL",[String(req.params.userId),req.auth.userId]);
    res.json({ok:true,marked:q.rowCount});
  }catch(e){res.status(503).json({ok:false,error:'ثبت وضعیت خواندن پیام‌ها انجام نشد.'});}
});
app.get('/api/messages/direct/:userId', requireUserSession, async (req,res) => {
  try {
    const other=String(req.params.userId);
    const q=await pgPool.query("SELECT id,sender_id,recipient_id,body AS text,created_at AS ts FROM kavosh_social_messages WHERE recipient_id IS NOT NULL AND ((sender_id=$1 AND recipient_id=$2) OR (sender_id=$2 AND recipient_id=$1)) ORDER BY created_at DESC LIMIT 100",[req.auth.userId,other]);
    res.json({ok:true,items:q.rows.reverse()});
  } catch(e){res.status(503).json({ok:false,error:'دریافت پیام خصوصی ممکن نشد.'});}
});
app.post('/api/messages/direct/:userId', requireUserSession, async (req,res) => {
  try {
    if(!await consumeAuthLimit('social_direct_message',req.auth.userId,1000000,10*1000))return res.status(429).json({ok:false,error:'تعداد پیام‌های شما بیش از حد مجاز است.'});
    const other=String(req.params.userId), body=String((req.body||{}).text||'').trim().slice(0,2000);
    if(other===req.auth.userId) return res.status(400).json({ok:false,error:'ارسال پیام به خودتان ممکن نیست.'});
    if(!body) return res.status(400).json({ok:false,error:'متن پیام الزامی است.'});
    const target=await pgPool.query("SELECT id FROM kavosh_users WHERE id=$1 AND status='active'",[other]);
    if(!target.rows.length) return res.status(404).json({ok:false,error:'کاربر مقصد پیدا نشد.'});
    const q=await pgPool.query("INSERT INTO kavosh_social_messages(sender_id,recipient_id,body) VALUES($1,$2,$3) RETURNING id,body AS text,created_at AS ts",[req.auth.userId,other,body]);
    res.json({ok:true,item:q.rows[0]});
  } catch(e){res.status(503).json({ok:false,error:'ارسال پیام خصوصی ممکن نشد.'});}
});
app.get('/api/social/following', requireUserSession, async (req,res) => {
  try {
    const q=await pgPool.query("SELECT u.id,u.username,u.display_name AS \"displayName\",f.created_at AS \"followedAt\" FROM kavosh_user_follows f JOIN kavosh_users u ON u.id=f.followed_id WHERE f.follower_id=$1 ORDER BY f.created_at DESC LIMIT 500",[req.auth.userId]);
    res.json({ok:true,items:q.rows});
  } catch(e){res.status(503).json({ok:false,error:'فهرست دنبال‌شوندگان دریافت نشد.'});}
});
app.post('/api/social/follow/:userId', requireUserSession, async (req,res) => {
  try {
    if(!await consumeAuthLimit('social_follow',req.auth.userId,1000000,10*1000))return res.status(429).json({ok:false,error:'تعداد درخواست‌های دنبال‌کردن بیش از حد مجاز است.'});
    const target=String(req.params.userId);
    if(target===req.auth.userId) return res.status(400).json({ok:false,error:'نمی‌توانید خودتان را دنبال کنید.'});
    const q=await pgPool.query("INSERT INTO kavosh_user_follows(follower_id,followed_id) SELECT $1,id FROM kavosh_users WHERE id=$2 AND status='active' ON CONFLICT DO NOTHING RETURNING follower_id",[req.auth.userId,target]);
    if(!q.rowCount) {const exists=await pgPool.query("SELECT 1 FROM kavosh_user_follows WHERE follower_id=$1 AND followed_id=$2",[req.auth.userId,target]);if(!exists.rowCount)return res.status(404).json({ok:false,error:'کاربر مقصد پیدا نشد.'});}
    res.json({ok:true,following:true});
  } catch(e){res.status(503).json({ok:false,error:'دنبال‌کردن کاربر انجام نشد.'});}
});
app.delete('/api/social/follow/:userId', requireUserSession, async (req,res) => {
  try {await pgPool.query("DELETE FROM kavosh_user_follows WHERE follower_id=$1 AND followed_id=$2",[req.auth.userId,String(req.params.userId)]);res.json({ok:true,following:false});}
  catch(e){res.status(503).json({ok:false,error:'حذف دنبال‌کردن انجام نشد.'});}
});
async function requireRoomMembership(userId,room){
  const q=await pgPool.query("SELECT 1 FROM kavosh_room_members WHERE room_key=$1 AND user_id=$2 AND last_seen_at>NOW()-INTERVAL '2 minutes'",[room,userId]);
  return q.rowCount>0;
}
app.post('/api/room/leave',requireUserSession,async(req,res)=>{
  try{
    const room=String((req.body||{}).room||'lobby').trim().slice(0,80);
    const q=await pgPool.query("DELETE FROM kavosh_room_members WHERE room_key=$1 AND user_id=$2",[room,req.auth.userId]);
    res.json({ok:true,left:q.rowCount>0});
  }catch(e){res.status(503).json({ok:false,error:'خروج از اتاق انجام نشد.'});}
});
app.post('/api/room/join', requireUserSession, async (req,res) => {
  try {
    const room=String((req.body||{}).room||'lobby').trim().slice(0,80);
    await pgPool.query("INSERT INTO kavosh_rooms(room_key,created_by) VALUES($1,$2) ON CONFLICT(room_key) DO NOTHING",[room,req.auth.userId]);
    await pgPool.query("INSERT INTO kavosh_room_members(room_key,user_id,last_seen_at) VALUES($1,$2,NOW()) ON CONFLICT(room_key,user_id) DO UPDATE SET last_seen_at=NOW()",[room,req.auth.userId]);
    const q=await pgPool.query("SELECT u.username FROM kavosh_room_members m JOIN kavosh_users u ON u.id=m.user_id WHERE m.room_key=$1 AND m.last_seen_at>NOW()-INTERVAL '60 seconds' ORDER BY u.username LIMIT 100",[room]);
    res.json({ok:true,room,users:q.rows.map(x=>x.username)});
  } catch(e){res.status(503).json({ok:false,error:'ورود به اتاق انجام نشد.'});}
});
app.post('/api/room/heartbeat', requireUserSession, async (req,res) => {
  try {
    const room=String((req.body||{}).room||'lobby').trim().slice(0,80);
    await pgPool.query("INSERT INTO kavosh_rooms(room_key,created_by) VALUES($1,$2) ON CONFLICT(room_key) DO NOTHING",[room,req.auth.userId]);
    await pgPool.query("INSERT INTO kavosh_room_members(room_key,user_id,last_seen_at) VALUES($1,$2,NOW()) ON CONFLICT(room_key,user_id) DO UPDATE SET last_seen_at=NOW()",[room,req.auth.userId]);
    const q=await pgPool.query("SELECT u.username FROM kavosh_room_members m JOIN kavosh_users u ON u.id=m.user_id WHERE m.room_key=$1 AND m.last_seen_at>NOW()-INTERVAL '60 seconds' ORDER BY u.username LIMIT 100",[room]);
    res.json({ok:true,users:q.rows.map(x=>x.username)});
  } catch(e){res.status(503).json({ok:false,error:'به‌روزرسانی حضور در اتاق انجام نشد.'});}
});
app.get('/api/room/board', requireUserSession, async (req,res) => {
  try {
    const room=String(req.query.room||'lobby').slice(0,80); if(!await requireRoomMembership(req.auth.userId,room))return res.status(403).json({ok:false,error:'ابتدا وارد اتاق شوید.'});
    const q=await pgPool.query("SELECT board FROM kavosh_rooms WHERE room_key=$1",[room]);
    res.json({ok:true,board:q.rows[0]?.board||''});
  } catch(e){res.status(503).json({ok:false,error:'دریافت تخته اتاق انجام نشد.'});}
});
app.post('/api/room/board', requireUserSession, async (req,res) => {
  try {
    if(!await consumeAuthLimit('room_board_write',req.auth.userId,1000000,10*1000))return res.status(429).json({ok:false,error:'تعداد به‌روزرسانی‌های تخته بیش از حد مجاز است.'});
    const room=String((req.body||{}).room||'lobby').slice(0,80),board=String((req.body||{}).board||'').slice(0,20000); if(!await requireRoomMembership(req.auth.userId,room))return res.status(403).json({ok:false,error:'ابتدا وارد اتاق شوید.'});
    await pgPool.query("INSERT INTO kavosh_rooms(room_key,created_by,board) VALUES($1,$2,$3) ON CONFLICT(room_key) DO UPDATE SET board=EXCLUDED.board,updated_at=NOW()",[room,req.auth.userId,board]);
    res.json({ok:true});
  } catch(e){res.status(503).json({ok:false,error:'ذخیره تخته اتاق انجام نشد.'});}
});
app.get('/api/room/chat', requireUserSession, async (req,res) => {
  try {
    const room=String(req.query.room||'lobby').slice(0,80); if(!await requireRoomMembership(req.auth.userId,room))return res.status(403).json({ok:false,error:'ابتدا وارد اتاق شوید.'});
    const q=await pgPool.query("SELECT m.id,m.body AS text,m.created_at AS ts,u.username AS \"user\" FROM kavosh_room_posts m JOIN kavosh_users u ON u.id=m.user_id WHERE m.room_key=$1 ORDER BY m.created_at DESC LIMIT 100",[room]);
    res.json({ok:true,items:q.rows.reverse()});
  } catch(e){res.status(503).json({ok:false,error:'دریافت گفتگوی اتاق انجام نشد.'});}
});
app.post('/api/room/chat', requireUserSession, async (req,res) => {
  try {
    if(!await consumeAuthLimit('room_chat_message',req.auth.userId,1000000,10*1000))return res.status(429).json({ok:false,error:'تعداد پیام‌های اتاق بیش از حد مجاز است.'});
    const room=String((req.body||{}).room||'lobby').slice(0,80),body=String((req.body||{}).text||'').trim().slice(0,1000); if(!await requireRoomMembership(req.auth.userId,room))return res.status(403).json({ok:false,error:'ابتدا وارد اتاق شوید.'});
    if(!body)return res.status(400).json({ok:false,error:'متن پیام الزامی است.'});
    await pgPool.query("INSERT INTO kavosh_rooms(room_key,created_by) VALUES($1,$2) ON CONFLICT(room_key) DO NOTHING",[room,req.auth.userId]);
    const q=await pgPool.query("INSERT INTO kavosh_room_posts(room_key,user_id,body) VALUES($1,$2,$3) RETURNING id,body AS text,created_at AS ts",[room,req.auth.userId,body]);
    res.json({ok:true,item:{...q.rows[0],user:req.auth.user.username}});
  } catch(e){res.status(503).json({ok:false,error:'ارسال پیام اتاق انجام نشد.'});}
});
app.get('/api/videos', requireUserSession, async (req,res) => {
  try {const q=await pgPool.query("SELECT v.id,v.title,v.url,v.status,v.created_at AS ts,u.username AS \"owner\" FROM kavosh_videos v JOIN kavosh_users u ON u.id=v.owner_id WHERE v.visibility='public' OR v.owner_id=$1 ORDER BY v.created_at DESC LIMIT 200",[req.auth.userId]);res.json({ok:true,items:q.rows});}
  catch(e){res.status(503).json({ok:false,error:'فهرست ویدیوها دریافت نشد.'});}
});
app.post('/api/videos', requireUserSession, async (req,res) => {
  try {
    if(!await consumeAuthLimit('video_link_create',req.auth.userId,1000000,10*1000))return res.status(429).json({ok:false,error:'تعداد ثبت ویدیو در ۱۰ ثانیه بیش از حد مجاز است.'});
    const title=String((req.body||{}).title||'ویدیو').trim().slice(0,120),url=String((req.body||{}).url||'').trim().slice(0,1000);
    if(!/^https:\/\//i.test(url))return res.status(400).json({ok:false,error:'نشانی ویدیو باید HTTPS باشد.'});
    const q=await pgPool.query("INSERT INTO kavosh_videos(owner_id,title,url,status,visibility) VALUES($1,$2,$3,'ready','private') RETURNING id,title,url,status,visibility,created_at AS ts",[req.auth.userId,title,url]);
    res.json({ok:true,item:q.rows[0]});
  } catch(e){res.status(503).json({ok:false,error:'ثبت ویدیو انجام نشد.'});}
});
app.post('/api/videos/upload', requireUserSession, async (req,res) => {
  let requestId=null, quotaReserved=false, persisted=false;
  try {
    if (!(await consumeAuthLimit('video_upload', req.auth.userId, 1000000, 10 * 1000)))
      return res.status(429).json({ok:false,error:'تعداد بارگذاری ویدیو در ۱۵ دقیقه بیش از حد مجاز است.'});
    const body=req.body||{};
    const title=String(body.title||'ویدیو').trim().slice(0,120);
    const visibility=body.visibility==='public'?'public':'private';
    const mime=String(body.mimeType||'video/mp4').toLowerCase().split(';')[0];
    const allowed=['video/mp4','video/webm','video/quicktime'];
    let encoded=String(body.data||body.base64||'');
    if(encoded.startsWith('data:')){
      const m=encoded.match(/^data:([^;]+);base64,(.+)$/s);
      if(!m)return res.status(400).json({ok:false,error:'فرمت ویدیو معتبر نیست.'});
      if(m[1].toLowerCase()!==mime)return res.status(400).json({ok:false,error:'نوع فایل با داده هم‌خوانی ندارد.'});
      encoded=m[2];
    }
    if(!allowed.includes(mime)||encoded.length<16||encoded.length>Math.ceil(18*1024*1024/3)*4+4||
       !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))
      return res.status(400).json({ok:false,error:'فقط MP4، WebM و MOV با دادهٔ Base64 معتبر پشتیبانی می‌شود.'});
    const binary=Buffer.from(encoded,'base64');
    if(binary.length>18*1024*1024)return res.status(413).json({ok:false,error:'حداکثر حجم ویدیو ۱۸ مگابایت است.'});
    if(binary.length<128)return res.status(400).json({ok:false,error:'فایل ویدیو خالی یا نامعتبر است.'});
    const isWebm=binary.subarray(0,4).equals(Buffer.from('1a45dfa3','hex'));
    const brand=binary.length>=12&&binary.subarray(4,8).toString('ascii')==='ftyp'
      ? binary.subarray(8,12).toString('ascii') : '';
    const isQuicktime=/^(qt  |isom|iso[2-9]|mp4[1-9]|avc1|M4V )$/.test(brand);
    const signatureOk=mime==='video/webm'?isWebm:
      mime==='video/quicktime'?brand==='qt  ':
      mime==='video/mp4'&&brand!==''&&!isQuicktime;
    if(!signatureOk)return res.status(400).json({ok:false,error:'امضای فایل با فرمت ویدیوی انتخاب‌شده مطابقت ندارد.'});
    requestId=normalizeUsageRequestId(body.requestId);
    if(!requestId)return res.status(400).json({ok:false,error:'شناسه درخواست معتبر نیست.'});
    const meter=await consumeUserQuota(req.auth.userId,'file',1,requestId);
    if(!meter.ok)return res.status(meter.duplicate?409:429).json({ok:false,error:meter.duplicate?'این درخواست قبلاً ثبت شده است.':'سهمیه فایل ماهانه تمام شده است.',usage:meter});
    quotaReserved=true;
    const id='vid_'+require('crypto').randomUUID();
    await pgPool.query("INSERT INTO kavosh_videos(id,owner_id,title,url,status,visibility,video_data,mime_type,size_bytes) VALUES($1,$2,$3,'','ready',$7,$4,$5,$6)",[id,req.auth.userId,title,binary,mime,binary.length,visibility]);
    persisted=true;
    res.status(201).json({ok:true,item:{id,title,status:'ready',visibility,mimeType:mime,size:binary.length,contentUrl:'/api/video/content/'+encodeURIComponent(id)}});
  }catch(e){if(quotaReserved&&!persisted)await refundUserQuotaReservation(req.auth.userId,'file',requestId).catch(()=>{});console.error('Video upload failed:',e.message);res.status(503).json({ok:false,error:'ذخیره ویدیو ممکن نشد.'});}
});


app.get('/api/video/content/:id',requireUserSession,async(req,res)=>{
  try{
    const q=await pgPool.query("SELECT title,mime_type,size_bytes,video_data FROM kavosh_videos WHERE id=$1 AND (visibility='public' OR owner_id=$2) AND status='ready'",[req.params.id,req.auth.userId]);
    if(!q.rowCount||!q.rows[0].video_data)return res.status(404).json({ok:false,error:'فایل ویدیو پیدا نشد.'});
    const v=q.rows[0];res.set('Content-Type',v.mime_type);res.set('Content-Length',String(v.size_bytes));res.set('Content-Disposition',"inline; filename*=UTF-8''"+encodeURIComponent(v.title));res.set('X-Content-Type-Options','nosniff');res.send(v.video_data);
  }catch(e){res.status(503).json({ok:false,error:'دریافت ویدیو ممکن نشد.'});}
});
app.get('/api/video', requireUserSession, async (req,res) => {
  try {
    const id=String(req.query.id||'');
    const q=await pgPool.query("SELECT id,title,url,status,created_at AS ts,owner_id FROM kavosh_videos WHERE id=$1 AND (visibility='public' OR owner_id=$2)",[id,req.auth.userId]);
    if(!q.rows.length)return res.status(404).json({ok:false,error:'ویدیو پیدا نشد.'});
    res.json({ok:true,item:q.rows[0]});
  } catch(e){res.status(503).json({ok:false,error:'دریافت ویدیو انجام نشد.'});}
});

app.get('/api/room/rtc', requireUserSession, async (req,res) => {
  const room=String(req.query.room||'lobby').trim().slice(0,80);
  try{
    const member=await pgPool.query("SELECT 1 FROM kavosh_room_members WHERE room_key=$1 AND user_id=$2 AND last_seen_at>NOW()-INTERVAL '2 minutes'",[room,req.auth.userId]);
    if(!member.rowCount)return res.status(403).json({ok:false,error:'ابتدا باید وارد اتاق شوید.'});
    const apiKey=process.env.LIVEKIT_API_KEY,apiSecret=process.env.LIVEKIT_API_SECRET,url=process.env.LIVEKIT_URL;
    if(!apiKey||!apiSecret||!url)return res.status(503).json({ok:false,error:'سرویس تماس زنده پیکربندی نشده است.'});
    const {AccessToken}=require('livekit-server-sdk');
    const token=new AccessToken(apiKey,apiSecret,{identity:req.auth.userId,name:String(req.auth.user.username||'user').slice(0,80),ttl:'10m'});
    token.addGrant({roomJoin:true,room,canPublish:true,canSubscribe:true,canPublishData:true});
    res.json({ok:true,mode:'livekit',url,token:await token.toJwt(),expiresIn:600});
  }catch(e){console.error('LiveKit token error:',e.message);res.status(503).json({ok:false,error:'دریافت دسترسی تماس زنده ممکن نشد.'});}
});
app.post('/api/room/token',requireUserSession,async(req,res)=>{
  req.query.room=String((req.body||{}).room||'lobby');
  const room=req.query.room;
  try{
    const member=await pgPool.query("SELECT 1 FROM kavosh_room_members WHERE room_key=$1 AND user_id=$2 AND last_seen_at>NOW()-INTERVAL '2 minutes'",[room,req.auth.userId]);
    if(!member.rowCount)return res.status(403).json({ok:false,error:'ابتدا باید وارد اتاق شوید.'});
    const {AccessToken}=require('livekit-server-sdk');
    const {LIVEKIT_API_KEY:key,LIVEKIT_API_SECRET:secret,LIVEKIT_URL:url}=process.env;
    if(!key||!secret||!url)return res.status(503).json({ok:false,error:'سرویس تماس زنده پیکربندی نشده است.'});
    const token=new AccessToken(key,secret,{identity:req.auth.userId,name:String(req.auth.user.username||'user').slice(0,80),ttl:'10m'});
    token.addGrant({roomJoin:true,room,canPublish:true,canSubscribe:true,canPublishData:true});
    res.json({ok:true,url,token:await token.toJwt(),expiresIn:600});
  }catch(e){res.status(503).json({ok:false,error:'دریافت دسترسی تماس زنده ممکن نشد.'});}
});

// Legacy in-memory video routes removed; all video operations are account-scoped in PostgreSQL.

app.get('/api/teacher/name', (req, res) => {
  res.json({ ok: true, name: v2db.teacherName });
});

app.post('/api/teacher/name', requireAdminSession, (req, res) => {
  v2db.teacherName = String((req.body && req.body.name) || v2db.teacherName).trim().slice(0, 60);
  res.json({ ok: true, name: v2db.teacherName });
});

app.get('/api/teacher-chat', requireUserSession, (req, res) => {
  res.json({ ok: true, items: v2db.teacherChat.slice(-100) });
});

app.post('/api/teacher-chat', requireUserSession, (req, res) => {
  const text = String((req.body && req.body.text) || '').trim().slice(0, 2000);
  if (!text) return res.status(400).json({ ok: false, error: 'text required' });
  const item = { id: uid('tc'), user: String(req.auth.user.displayName || req.auth.user.username || 'student').slice(0, 80), text, reply: 'یادداشت شد. معلم به‌زودی بررسی می‌کند.', ts: Date.now() };
  v2db.teacherChat.push(item);
  res.json({ ok: true, item });
});

app.get('/api/ktba/status', (req, res) => {
  res.json({ ok: true, ...v2db.ktba });
});

app.post('/api/ktba/attack', requireUserSession, (req, res) => {
  v2db.ktba.status = 'under_attack';
  v2db.ktba.hp = Math.max(0, (v2db.ktba.hp || 100) - 10);
  res.json({ ok: true, ...v2db.ktba });
});

app.post('/api/ktba/repair', requireUserSession, (req, res) => {
  v2db.ktba.status = 'idle';
  v2db.ktba.hp = 100;
  res.json({ ok: true, ...v2db.ktba });
});


app.post('/api/files/upload', requireUserSession, async (req, res) => {
  try {
    if (!(await consumeAuthLimit('file_upload', req.auth.userId, 1000000, 10 * 1000)))
      return res.status(429).json({ok:false,error:'تعداد بارگذاری فایل در ۱۵ دقیقه بیش از حد مجاز است.'});
  } catch (error) {
    console.error('File upload rate limit unavailable:', error.message);
    return res.status(503).json({ok:false,error:'بررسی محدودیت بارگذاری موقتاً ممکن نیست.'});
  }
  const body=req.body||{};
  const name=String(body.name||'upload.txt').replace(/[\\/\\\\]/g,'_').slice(0,120);
  const content=typeof body.content==='string'?body.content:'';
  const size=Buffer.byteLength(content,'utf8');
  if(size>2*1024*1024)return res.status(413).json({ok:false,error:'file too large (2 MB max)'});
  const mimeType=String(body.mimeType||'text/plain').split(';')[0].trim().toLowerCase();
  if(!['text/plain','text/markdown','text/csv','application/json'].includes(mimeType))
    return res.status(415).json({ok:false,error:'فقط فایل‌های متنی پشتیبانی می‌شوند.'});
  let requestId=null, quotaReserved=false, persisted=false;
  try {
    requestId=normalizeUsageRequestId(body.requestId);
    if(!requestId)return res.status(400).json({ok:false,error:'شناسه درخواست معتبر نیست.'});
    const q=await consumeUserQuota(req.auth.userId,'file',1,requestId);
    if(!q.ok)return res.status(q.duplicate?409:429).json({ok:false,error:q.duplicate?'این درخواست قبلاً ثبت شده است.':'سهمیه فایل ماهانه تمام شده است.',usage:q});
    quotaReserved=true;
    const id=uid('file');
    await pgPool.query(
      'INSERT INTO kavosh_user_files (id,user_id,name,mime_type,content_text,size_bytes) VALUES ($1,$2,$3,$4,$5,$6)',
      [id,req.auth.userId,name,mimeType,content,size]
    );
    persisted=true;
    res.json({ok:true,item:{id,name,size,ts:Date.now()}});
  }catch(e){if(quotaReserved&&!persisted)await refundUserQuotaReservation(req.auth.userId,'file',requestId).catch(()=>{});console.error('File upload failed:',e.message);res.status(503).json({ok:false,error:'ذخیره فایل ممکن نیست.'});}
});

app.get('/api/files', requireUserSession, async (req, res) => {
  try {
    const result = await pgPool.query(
      'SELECT id,name,mime_type,size_bytes,created_at FROM kavosh_user_files WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',
      [req.auth.userId]
    );
    res.json({ ok: true, items: result.rows.map(row => ({ id: row.id, name: row.name, mimeType: row.mime_type, size: row.size_bytes, ts: new Date(row.created_at).getTime() })) });
  } catch (e) {
    console.error('File list failed:', e.message);
    res.status(503).json({ ok: false, error: 'فهرست فایل‌ها در دسترس نیست.' });
  }
});

app.get('/api/files/:id', requireUserSession, async (req, res) => {
  try {
    const result = await pgPool.query(
      'SELECT id,name,mime_type,content_text,size_bytes FROM kavosh_user_files WHERE id=$1 AND user_id=$2',
      [req.params.id, req.auth.userId]
    );
    if (!result.rows.length) return res.status(404).json({ ok: false, error: 'فایل پیدا نشد.' });
    const file = result.rows[0];
    res.json({ ok: true, item: { id: file.id, name: file.name, mimeType: file.mime_type, content: file.content_text, size: file.size_bytes } });
  } catch (e) {
    console.error('File read failed:', e.message);
    res.status(503).json({ ok: false, error: 'دریافت فایل ممکن نیست.' });
  }
});

app.delete('/api/files/:id', requireUserSession, async (req, res) => {
  try {
    const result = await pgPool.query('DELETE FROM kavosh_user_files WHERE id=$1 AND user_id=$2', [req.params.id, req.auth.userId]);
    if (!result.rowCount) return res.status(404).json({ ok: false, error: 'فایل پیدا نشد.' });
    res.json({ ok: true });
  } catch (e) {
    console.error('File delete failed:', e.message);
    res.status(503).json({ ok: false, error: 'حذف فایل ممکن نیست.' });
  }
});


app.get('/api/owner/requests/today', requireOwnerSession, (req, res) => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const items = v2db.purchases.filter(p => p.ts >= start.getTime());
  res.json({ ok: true, count: items.length, items });
});

app.get('/api/admin/summary', requireAdminSession, (req, res) => {
  res.json({
    ok: true,
    usersHint: 'از /api/users-sync',
    classes: v2db.classes.length,
    contests: v2db.contests.length,
    ticketsOpen: v2db.tickets.filter(t => t.status === 'open').length,
    purchases: v2db.purchases.length,
    videos: v2db.videos.length
  });
});

app.get('/api/admin/providers', requireAdminSession, (req, res) => {
  res.json({
    ok: true,
    providers: [
      { id: 'gemini', name: 'Google Gemini', configured: !!process.env.GEMINI_API_KEY },
      { id: 'groq', name: 'Groq', configured: !!process.env.GROQ_API_KEY },
      { id: 'horde', name: 'AI Horde', configured: !!process.env.AI_HORDE_API_KEY }
    ]
  });
});

app.get('/api/admin/llm-config', requireAdminSession, (req, res) => {
  res.json({
    ok: true,
    defaultModel: process.env.DEFAULT_CHAT_MODEL || 'gemini-2.0-flash',
    imageProvider: 'horde-first'
  });
});

app.post('/api/admin/test-connection', requireAdminSession, async (req, res) => {
  const provider = String((req.body && req.body.provider) || 'gemini');
  res.json({ ok: true, provider, status: 'reachable-or-not-configured', ts: Date.now() });
});

app.get('/api/admin/csrf', requireAdminSession, (req, res) => {
  res.json({ ok: true, token: uid('csrf') });
});




// PostgreSQL-backed durable state for prototype modules, memory and knowledge.
async function persistAppState() {
  if (!pgPool || !dbReady) return;
  const snapshot = {
    v2db,
    memory: Array.from(memoryStore.entries()),
    knowledge: knowledgeStore,
    onlineClasses: Array.from(onlineClasses.entries())
  };
  await pgPool.query(
    `INSERT INTO kavosh_app_state (state_key, state_value, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (state_key) DO UPDATE SET state_value = EXCLUDED.state_value, updated_at = NOW()`,
    ['main', JSON.stringify(snapshot)]
  );
}

async function runDatabaseMigrations() {
  if (!pgPool) return;
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(734921006)");
    await client.query(`CREATE TABLE IF NOT EXISTS kavosh_schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    const migrationDir = path.join(__dirname, 'migrations');
    if (!fs.existsSync(migrationDir)) throw new Error('Required migrations directory is missing');
    const files = fs.readdirSync(migrationDir).filter(name => /^\d{3}_[a-z0-9_]+\.sql$/i.test(name)).sort();
    if (!files.length) throw new Error('No database migrations were found');
    const migrationNumbers = files.map(file => Number(file.slice(0, 3)));
    if (new Set(migrationNumbers).size !== migrationNumbers.length) throw new Error('Duplicate database migration number detected');
    if (migrationNumbers.some((number, index) => number !== index + 1)) throw new Error('Database migration sequence must be contiguous from 001');
    for (const file of files) {
      const version = file.replace(/\.sql$/i, '');
      const applied = await client.query('SELECT 1 FROM kavosh_schema_migrations WHERE version = $1', [version]);
      if (applied.rows.length) continue;
      let migrationSql = fs.readFileSync(path.join(migrationDir, file), 'utf8');
      migrationSql = migrationSql.replace(/^(?:\s*--[^\n]*\n)*\s*BEGIN;\s*/i, '').replace(/\s*COMMIT;\s*$/i, '');
      await client.query(migrationSql);
      await client.query('INSERT INTO kavosh_schema_migrations (version) VALUES ($1)', [version]);
      console.log('Applied database migration:', version);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function initializePostgres() {
  if (!pgPool) {
    console.warn('DATABASE_URL is not configured; PostgreSQL persistence is disabled.');
    return;
  }
  await runDatabaseMigrations();
  // Admin credentials and signing key are initialized once and persisted in PostgreSQL.
  await pgPool.query(`CREATE TABLE IF NOT EXISTS kavosh_admin_config (
    singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton = TRUE),
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    session_secret TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  let adminRow = await pgPool.query('SELECT username,password_hash,session_secret FROM kavosh_admin_config WHERE singleton=TRUE');
  const configuredAdminUsername = String(process.env.ADMIN_USERNAME || '').trim();
  const configuredAdminPassword = String(process.env.ADMIN_PASSWORD || '');
  if (configuredAdminUsername || configuredAdminPassword) {
    if (!configuredAdminUsername || !configuredAdminPassword) {
      throw new Error('Set both ADMIN_USERNAME and ADMIN_PASSWORD in the service environment.');
    }
    if (configuredAdminUsername.length < 3 || configuredAdminPassword.length < 12) {
      throw new Error('ADMIN_USERNAME must be at least 3 characters and ADMIN_PASSWORD at least 12 characters.');
    }
    const configuredPasswordHash = await hashLocalPassword(configuredAdminPassword);
    if (adminRow.rows.length) {
      await pgPool.query(
        'UPDATE kavosh_admin_config SET username=$1,password_hash=$2,updated_at=NOW() WHERE singleton=TRUE',
        [configuredAdminUsername, configuredPasswordHash]
      );
    } else {
      const durableSecret = require('crypto').randomBytes(48).toString('hex');
      await pgPool.query(
        'INSERT INTO kavosh_admin_config(singleton,username,password_hash,session_secret) VALUES(TRUE,$1,$2,$3)',
        [configuredAdminUsername, configuredPasswordHash, durableSecret]
      );
    }
    console.log('Kavosh admin credentials synchronized from service environment.');
    adminRow = await pgPool.query('SELECT username,password_hash,session_secret FROM kavosh_admin_config WHERE singleton=TRUE');
  } else if (!adminRow.rows.length) {
    const crypto = require('crypto');
    const username = 'parham';
    const initialPassword = crypto.randomBytes(24).toString('base64url');
    const passwordHash = await hashLocalPassword(initialPassword);
    const durableSecret = crypto.randomBytes(48).toString('hex');
    const insertedAdmin = await pgPool.query(
      'INSERT INTO kavosh_admin_config(singleton,username,password_hash,session_secret) VALUES(TRUE,$1,$2,$3) ON CONFLICT(singleton) DO NOTHING RETURNING username',
      [username,passwordHash,durableSecret]
    );
    adminRow = await pgPool.query('SELECT username,password_hash,session_secret FROM kavosh_admin_config WHERE singleton=TRUE');
    if (insertedAdmin.rowCount === 1) {
      console.log('INITIAL KAVOSH ADMIN LOGIN — username: ' + username + ' — password: ' + initialPassword);
      console.log('Save this password now. It is generated once and will not be printed again.');
    }
  }
  if (!adminRow.rows.length) throw new Error('Persistent admin account could not be initialized');
  adminConfig = { username: adminRow.rows[0].username, password_hash: adminRow.rows[0].password_hash };
  runtimeAuthSecret = String(adminRow.rows[0].session_secret || '');
  if (runtimeAuthSecret.length < 32) throw new Error('Persistent admin signing secret is invalid');
  await pgPool.query(`CREATE TABLE IF NOT EXISTS kavosh_app_state (
    state_key TEXT PRIMARY KEY,
    state_value JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  const result = await pgPool.query('SELECT state_value FROM kavosh_app_state WHERE state_key = $1', ['main']);
  if (result.rows.length) {
    const saved = result.rows[0].state_value || {};
    if (saved.v2db && typeof saved.v2db === 'object') {
      for (const key of Object.keys(v2db)) {
        if (Object.prototype.hasOwnProperty.call(saved.v2db, key)) v2db[key] = saved.v2db[key];
      }
    }
    if (Array.isArray(saved.memory)) {
      memoryStore.clear();
      for (const entry of saved.memory) if (Array.isArray(entry) && entry.length === 2) memoryStore.set(entry[0], entry[1]);
    }
    if (Array.isArray(saved.knowledge)) {
      knowledgeStore.splice(0, knowledgeStore.length, ...saved.knowledge);
    }
    if (Array.isArray(saved.onlineClasses)) {
      onlineClasses.clear();
      for (const entry of saved.onlineClasses) {
        if (Array.isArray(entry) && entry.length === 2 && entry[1] && typeof entry[1] === 'object') {
          onlineClasses.set(entry[0], entry[1]);
        }
      }
    }
  }
  dbReady = true;
  console.log('PostgreSQL connected; persistent application state loaded.');
  // Create initial durable snapshot if this is a fresh database.
  if (!result.rows.length) await persistAppState();
}

const ROOT = __dirname;
const INDEX_HTML = path.join(ROOT, 'index.html');

app.get('/api/db-status', async (req, res) => {
  if (!pgPool) return res.status(503).json({ ok: false, configured: false, connected: false });
  try {
    await pgPool.query('SELECT 1');
    return res.json({ ok: true, configured: true, connected: true, persistence: dbReady });
  } catch (e) {
    return res.status(503).json({ ok: false, configured: true, connected: false, error: 'database connection failed' });
  }
});

// ==================== کلاس آنلاین کاوش (LiveKit Cloud) ====================
let LiveKitSDK = null;
try { LiveKitSDK = require('livekit-server-sdk'); } catch (_) {}
const onlineClasses = new Map(); // room -> { ownerKey, createdAt, ended }
function liveKitReady() {
  return !!(LiveKitSDK && process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET);
}
function getLiveKitRoomService() {
  const host = String(process.env.LIVEKIT_URL || '').replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
  return new LiveKitSDK.RoomServiceClient(host, process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET);
}
app.get('/api/classes/online/status', (req, res) => {
  res.json({ configured: liveKitReady(), provider: 'LiveKit' });
});
app.post('/api/classes/online/create', async (req, res) => {
  try {
    if (!liveKitReady()) return res.status(503).json({ error: 'سرویس کلاس آنلاین هنوز در تنظیمات Render فعال نشده است.' });
    const roomName = 'kavosh-' + require('crypto').randomBytes(9).toString('hex');
    const ownerKey = require('crypto').randomBytes(32).toString('hex');
    await getLiveKitRoomService().createRoom({ name: roomName, emptyTimeout: 600, departureTimeout: 30, maxParticipants: 50 });
    onlineClasses.set(roomName, { ownerKey, createdAt: Date.now(), ended: false });
    await persistAppState().catch(err => console.error('Online class persistence failed:', err.message));
    const url = process.env.LIVEKIT_URL;
    const identity = 'host-' + require('crypto').randomBytes(6).toString('hex');
    const at = new LiveKitSDK.AccessToken(process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET, { identity, name: String(req.body.name || 'میزبان').slice(0, 80), ttl: '2h' });
    at.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true, canPublishData: true });
    res.json({ ok: true, room: roomName, ownerKey, token: await at.toJwt(), serverUrl: url, identity, inviteUrl: 'https://' + req.get('host') + '/?class=' + encodeURIComponent(roomName) });
  } catch (e) {
    console.error('Online class create failed:', e);
    res.status(500).json({ error: 'ساخت کلاس انجام نشد.' });
  }
});
app.post('/api/classes/online/join', async (req, res) => {
  try {
    if (!liveKitReady()) return res.status(503).json({ error: 'سرویس کلاس آنلاین هنوز فعال نشده است.' });
    const roomName = String(req.body.room || '').trim();
    const name = String(req.body.name || 'شرکت‌کننده').trim().slice(0, 80);
    if (!/^kavosh-[a-f0-9]{18}$/.test(roomName)) return res.status(400).json({ error: 'لینک یا کد کلاس معتبر نیست.' });
    const record = onlineClasses.get(roomName);
    if (!record || record.ended) return res.status(404).json({ error: 'این کلاس وجود ندارد یا پایان یافته است.' });
    const identity = 'guest-' + require('crypto').randomBytes(8).toString('hex');
    const at = new LiveKitSDK.AccessToken(process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET, { identity, name, ttl: '2h' });
    at.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true, canPublishData: true });
    res.json({ ok: true, token: await at.toJwt(), serverUrl: process.env.LIVEKIT_URL, identity });
  } catch (e) {
    console.error('Online class join failed:', e);
    res.status(500).json({ error: 'ورود به کلاس انجام نشد.' });
  }
});

function authorizeOnlineHost(roomName, ownerKey) {
  const record = onlineClasses.get(roomName);
  return !!(record && !record.ended && ownerKey && record.ownerKey === ownerKey);
}
app.post('/api/classes/online/participants', async (req, res) => {
  try {
    const roomName = String(req.body.room || '').trim();
    const ownerKey = String(req.body.ownerKey || '');
    if (!authorizeOnlineHost(roomName, ownerKey)) return res.status(403).json({ error: 'فقط میزبان کلاس به فهرست شرکت‌کنندگان دسترسی دارد.' });
    const participants = await getLiveKitRoomService().listParticipants(roomName);
    res.json({ ok: true, participants: participants.map(p => ({
      identity: p.identity, name: p.name || p.identity,
      permissions: {
        canPublish: !p.permission || p.permission.canPublish !== false,
        canSubscribe: !p.permission || p.permission.canSubscribe !== false,
        canPublishData: !p.permission || p.permission.canPublishData !== false
      }
    })) });
  } catch (e) {
    console.error('Online class participants failed:', e);
    res.status(500).json({ error: 'دریافت فهرست شرکت‌کنندگان انجام نشد.' });
  }
});
app.post('/api/classes/online/permissions', async (req, res) => {
  try {
    const roomName = String(req.body.room || '').trim();
    const ownerKey = String(req.body.ownerKey || '');
    const identity = String(req.body.identity || '').trim();
    if (!authorizeOnlineHost(roomName, ownerKey)) return res.status(403).json({ error: 'فقط میزبان می‌تواند دسترسی‌ها را تغییر دهد.' });
    if (!identity || identity.length > 128 || identity.startsWith('host-')) return res.status(400).json({ error: 'شرکت‌کننده معتبر نیست.' });
    const permissions = req.body.permissions || {};
    const allowed = {
      canPublish: permissions.canPublish !== false,
      canSubscribe: permissions.canSubscribe !== false,
      canPublishData: permissions.canPublishData !== false
    };
    const participants = await getLiveKitRoomService().listParticipants(roomName);
    if (!participants.some(p => p.identity === identity)) return res.status(404).json({ error: 'شرکت‌کننده در کلاس حضور ندارد.' });
    await getLiveKitRoomService().updateParticipant(roomName, identity, undefined, allowed);
    res.json({ ok: true, identity, permissions: allowed });
  } catch (e) {
    console.error('Online class permission update failed:', e);
    res.status(500).json({ error: 'تغییر دسترسی شرکت‌کننده انجام نشد.' });
  }
});
app.post('/api/classes/online/remove-participant', async (req, res) => {
  try {
    const roomName = String(req.body.room || '').trim();
    const ownerKey = String(req.body.ownerKey || '');
    const identity = String(req.body.identity || '').trim();
    if (!authorizeOnlineHost(roomName, ownerKey)) return res.status(403).json({ error: 'فقط میزبان می‌تواند شرکت‌کننده را خارج کند.' });
    if (!identity || identity.length > 128 || identity.startsWith('host-')) return res.status(400).json({ error: 'شرکت‌کننده معتبر نیست.' });
    const participants = await getLiveKitRoomService().listParticipants(roomName);
    if (!participants.some(p => p.identity === identity)) return res.status(404).json({ error: 'شرکت‌کننده در کلاس حضور ندارد.' });
    await getLiveKitRoomService().removeParticipant(roomName, identity);
    res.json({ ok: true });
  } catch (e) {
    console.error('Online class participant removal failed:', e);
    res.status(500).json({ error: 'خروج شرکت‌کننده انجام نشد.' });
  }
});

app.post('/api/classes/online/end', async (req, res) => {
  try {
    const roomName = String(req.body.room || '').trim();
    const ownerKey = String(req.body.ownerKey || '');
    const record = onlineClasses.get(roomName);
    if (!record || record.ended || !ownerKey || record.ownerKey !== ownerKey) return res.status(403).json({ error: 'فقط سازنده کلاس می‌تواند آن را پایان دهد.' });
    await getLiveKitRoomService().deleteRoom(roomName);
    record.ended = true;
    onlineClasses.delete(roomName);
    await persistAppState().catch(err => console.error('Online class persistence failed:', err.message));
    res.json({ ok: true });
  } catch (e) {
    console.error('Online class end failed:', e);
    res.status(500).json({ error: 'پایان‌دادن به کلاس انجام نشد.' });
  }
});

// فایل‌های استاتیک (index.html، txt اینماد، و ...)
app.use(express.static(ROOT, { index: 'index.html' }));

// صفحه اصلی صریح
app.get('/', (req, res) => {
  if (fs.existsSync(INDEX_HTML)) {
    return res.sendFile(INDEX_HTML);
  }
  console.error('index.html NOT FOUND in', ROOT);
  return res.status(500).send('index.html missing on server. Upload index.html next to server.js');
});

// SPA fallback فقط برای مسیرهای غیر API
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  if (fs.existsSync(INDEX_HTML)) {
    return res.sendFile(INDEX_HTML);
  }
  return res.status(404).send('Not Found');
});

const PORT = process.env.PORT || 3000;
(async () => {
  try {
    await initializePostgres();
  } catch (err) {
    console.error('PostgreSQL initialization failed:', err.message);
    // Fail fast when a DATABASE_URL was supplied but the database cannot initialize.
    if (process.env.DATABASE_URL) process.exit(1);
  }
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
    console.log('ROOT:', ROOT);
    console.log('index.html exists:', fs.existsSync(INDEX_HTML));
  });
})();

process.on('SIGTERM', async () => {
  try { await persistQueue; } catch (_) {}
  if (pgPool) await pgPool.end().catch(() => {});
  process.exit(0);
});

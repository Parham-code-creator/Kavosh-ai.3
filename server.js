require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch (e) { console.warn('nodemailer not installed — email OTP disabled until npm install'); }
const app = express();
const { Pool } = require('pg');
const pgPool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  // Render internal database URLs generally use TLS only when explicitly requested.
  ssl: process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: false } : undefined,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
}) : null;
if (pgPool) {
  pgPool.on('error', error => {
    console.error('Unexpected PostgreSQL idle-client error:', error.message);
  });
}
let dbReady = false;
let persistQueue = Promise.resolve();

const corsOrigins = String(process.env.CORS_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
app.set('trust proxy', 1);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const host = req.get('host');
  const sameOrigin = !!origin && (origin === 'https://' + host || origin === 'http://' + host);
  const allowed = !origin || sameOrigin || corsOrigins.includes(origin);
  if (!allowed) return res.status(403).json({ ok: false, error: 'Origin is not allowed' });
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '25mb' }));
// Persist successful API mutations before acknowledging them to the client.
app.use((req, res, next) => {
  const originalJson = res.json.bind(res);
  let responseStarted = false;
  res.json = (body) => {
    if (responseStarted) return res;
    const shouldPersist = dbReady && req.path.startsWith('/api/') &&
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && res.statusCode < 400;
    if (!shouldPersist) return originalJson(body);
    responseStarted = true;
    persistQueue = persistQueue.catch(() => {}).then(() => persistAppState());
    persistQueue.then(() => {
      if (!res.headersSent) originalJson(body);
    }).catch(err => {
      console.error('PostgreSQL persistence failed:', err.message);
      if (!res.headersSent) {
        res.status(503);
        originalJson({ ok: false, error: 'ذخیره پایدار اطلاعات ناموفق بود؛ دوباره تلاش کنید' });
      }
    });
    return res;
  };
  next();
});

// ذخیره موقت کدهای OTP در حافظه سرور (کلید = ایمیل)
const otpStore = new Map(); // email -> { code, expires }
const verifiedOtpStore = new Map(); // contact -> verified-until
const otpRequestLimiter = new Map();
const otpVerifyLimiter = new Map();
const otpRequestIpLimiter = new Map();
const otpVerifyIpLimiter = new Map();
const passwordResetIpLimiter = new Map();
function isAdminSession(auth) {
  const allow = String(process.env.ADMIN_EITAA_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
  return !!(auth && auth.eitaaId && allow.includes(String(auth.eitaaId)));
}
function getUserQuotaLimits(username) {
  const key = String(username || '').toLowerCase();
  const activations = readActivations();
  const activation = activations[key] || activations[username] || null;
  const users = readUsersFile();
  const user = users.find(x => x && String(x.username).toLowerCase() === key) || {};
  const expiry = Number((activation && activation.planExpires) || user.planExpires || 0);
  const tier = expiry && Date.now() > expiry ? 'رایگان' : String((activation && (activation.tier || activation.plan)) || user.tier || user.plan || 'رایگان').toLowerCase();
  if (tier.includes('اولترا') || tier.includes('ultra')) return { messages: 350, images: 40 };
  if (tier.includes('حرفه‌ای') || tier.includes('professional')) return { messages: 300, images: 35 };
  if (tier.includes('پیشرفته') || tier.includes('advanced')) return { messages: 250, images: 30 };
  if (tier.includes('پرو مکس') || tier.includes('pro max')) return { messages: 200, images: 25 };
  if (tier.includes('پرو پریمیوم') || tier.includes('pro premium')) return { messages: 150, images: 20 };
  if (tier.includes('پرو') || tier.includes('pro')) return { messages: 100, images: 15 };
  if (tier.includes('پریمیوم') || tier.includes('premium')) return { messages: 50, images: 10 };
  return { messages: 25, images: 2 };
}
function consumeUserQuota(auth, feature) {
  if (isAdminSession(auth)) return { allowed: true, unlimited: true };
  const username = String(auth && (auth.username || auth.sub) || '').slice(0, 128);
  const day = new Date().toISOString().slice(0, 10);
  const key = username + ':' + day;
  const limits = auth && auth.isGuest ? { messages: 8, images: 2 } : getUserQuotaLimits(username);
  const row = quotaUsage.get(key) || { messages: 0, images: 0 };
  const field = feature === 'image' ? 'images' : 'messages';
  const limit = limits[field];
  if (row[field] >= limit) return { allowed: false, used: row[field], limit, feature, key, field };
  row[field] += 1;
  quotaUsage.set(key, row);
  if (quotaUsage.size > 20000) {
    for (const storedKey of quotaUsage.keys()) if (!storedKey.endsWith(':' + day)) quotaUsage.delete(storedKey);
  }
  return { allowed: true, key, field };
}
function refundUserQuota(reservation) {
  if (!reservation || !reservation.allowed || reservation.unlimited || !reservation.key) return;
  const row = quotaUsage.get(reservation.key);
  if (row && row[reservation.field] > 0) {
    row[reservation.field] -= 1;
    quotaUsage.set(reservation.key, row);
  }
}

function allowOtpAttempt(store, key, limit, windowMs) {
  const now = Date.now();
  const normalizedKey = String(key || 'unknown').slice(0, 180);
  const row = store.get(normalizedKey);
  if (!row && store.size > 10000) {
    for (const [storedKey, stored] of store.entries()) {
      if (!stored || now - stored.startedAt > windowMs) store.delete(storedKey);
    }
    while (store.size > 12000) store.delete(store.keys().next().value);
  }
  if (!row || now - row.startedAt > windowMs) {
    store.set(normalizedKey, { startedAt: now, count: 1 });
    return true;
  }
  if (row.count >= limit) return false;
  row.count += 1;
  return true;
}

const imageJobs = new Map(); // jobId -> { hordeId, owner, createdAt }

function generateOtp() {
  return String(require('crypto').randomInt(100000, 1000000));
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
  if (process.env.NODE_ENV !== 'production' && expose) console.log(`[OTP DEV] ${to} => ${code} (${err})`);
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
  try {
    const requestIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    if (!allowOtpAttempt(otpRequestIpLimiter, requestIp, 20, 15 * 60 * 1000)) {
      return res.status(429).json({ ok: false, error: 'درخواست‌های این اتصال بیش از حد مجاز است؛ کمی بعد تلاش کنید' });
    }
    const rawPhone = req.body.phone || '';
    const rawEmail = req.body.email || '';
    const asPhone = isValidPhone(rawPhone) ? normalizePhone(rawPhone) : (isValidPhone(rawEmail) ? normalizePhone(rawEmail) : '');
    const asEmail = isValidEmail(rawEmail) ? normalizeEmail(rawEmail) : (isValidEmail(rawPhone) ? normalizeEmail(rawPhone) : '');

    if (!asPhone && !asEmail) {
      return res.status(400).json({ error: 'شماره موبایل یا ایمیل نامعتبر است' });
    }

    const key = asPhone || asEmail;
    if (!allowOtpAttempt(otpRequestLimiter, key, 5, 15 * 60 * 1000)) {
      return res.status(429).json({ ok: false, error: 'تعداد درخواست کد بیش از حد مجاز است؛ کمی بعد تلاش کنید' });
    }
    const code = generateOtp();
    otpStore.set(key, { code, expires: Date.now() + 3 * 60 * 1000, attempts: 0 });
    const expose = process.env.OTP_EXPOSE_CODE === 'true';

    let sentOk = false;
    let sendError = null;
    let channel = '';

    if (asPhone) {
      try {
        const result = await sendOtpSms(asPhone, code);
        sentOk = !!result.ok;
        sendError = result.ok ? null : (result.error || 'ارسال پیامک ناموفق');
        channel = 'sms';
      } catch (e) {
        sendError = e.message || String(e);
        console.error('SMS OTP failed:', sendError);
      }
    } else if (asEmail) {
      try {
        const result = await sendOtpEmail(asEmail, code);
        sentOk = !!result.ok;
        sendError = result.ok ? null : (result.error || 'ارسال ایمیل ناموفق');
        channel = 'email';
      } catch (e) {
        sendError = e.message || String(e);
        console.error('Email OTP failed:', sendError);
      }
    }

    // هرگز کد را در پاسخ JSON برنگردان
    if (expose && process.env.NODE_ENV !== 'production') console.log(`[OTP DEV LOG ONLY] ${key} => ${code}`);

    return res.status(sentOk ? 200 : 503).json({
      ok: sentOk,
      message: sentOk
        ? (channel === 'sms' ? 'کد تأیید به موبایل ارسال شد' : 'کد تأیید به ایمیل ارسال شد')
        : ('ارسال ناموفق: ' + (sendError || 'unknown')),
      smsOk: sentOk,
      mailOk: sentOk && channel === 'email',
      channel: channel || null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== بررسی کد تأیید ====================
app.post('/api/verify-otp', async (req, res) => {
  try {
    const requestIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    if (!allowOtpAttempt(otpVerifyIpLimiter, requestIp, 30, 15 * 60 * 1000)) {
      return res.status(429).json({ ok: false, error: 'تلاش‌های تأیید از این اتصال بیش از حد مجاز است' });
    }
    const rawPhone = req.body.phone || '';
    const rawEmail = req.body.email || '';
    const asPhone = isValidPhone(rawPhone) ? normalizePhone(rawPhone) : (isValidPhone(rawEmail) ? normalizePhone(rawEmail) : '');
    const asEmail = isValidEmail(rawEmail) ? normalizeEmail(rawEmail) : (isValidEmail(rawPhone) ? normalizeEmail(rawPhone) : '');
    const key = asPhone || asEmail;
    const code = String(req.body.code || '').trim();
    const row = otpStore.get(key);

    if (!row) {
      return res.status(400).json({ error: 'کدی برای این شماره/ایمیل درخواست نشده است' });
    }
    if (!allowOtpAttempt(otpVerifyLimiter, key, 10, 15 * 60 * 1000) || row.attempts >= 5) {
      otpStore.delete(key);
      return res.status(429).json({ ok: false, error: 'تعداد تلاش ناموفق بیش از حد مجاز است' });
    }
    if (Date.now() > row.expires) {
      otpStore.delete(key);
      return res.status(400).json({ error: 'کد منقضی شده است (اعتبار ۳ دقیقه). دوباره ارسال کنید' });
    }
    if (row.code !== code) {
      row.attempts = (row.attempts || 0) + 1;
      return res.status(400).json({ error: 'کد تأیید نادرست است' });
    }

    otpStore.delete(key);
    verifiedOtpStore.set(key, Date.now() + 10 * 60 * 1000);
    return res.json({ ok: true, verified: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const GEMINI_MODELS = [
  'gemini-2.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
  'gemini-3.5-flash',
  'gemini-2.0-flash'
];
const GEMINI_VISION_MODELS = [
  'gemini-2.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
  'gemini-3.5-flash',
  'gemini-2.0-flash'
];


app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    gemini: !!(process.env.GEMINI_API_KEY && String(process.env.GEMINI_API_KEY).length > 10),
    groq: !!(process.env.GROQ_API_KEY && String(process.env.GROQ_API_KEY).length > 10),
    horde: !!(process.env.AI_HORDE_API_KEY && String(process.env.AI_HORDE_API_KEY).length > 5 && process.env.AI_HORDE_API_KEY !== '0000000000'),
    hf: !!(process.env.HF_TOKEN && String(process.env.HF_TOKEN).length > 5)
  });
});

app.post('/api/groq', requireAuthOrGuest, async (req, res) => {
  let quotaReservation = null;
  try {
    const aiUser = String(req.auth.username || req.auth.sub);
    const aiIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    if (!allowOtpAttempt(aiUserLimiter, aiUser, 30, 60 * 1000) || !allowOtpAttempt(aiIpLimiter, aiIp, 90, 60 * 1000)) {
      return res.status(429).json({ error: { message: 'تعداد درخواست‌های هوش مصنوعی بیش از حد مجاز است؛ کمی بعد دوباره تلاش کنید.' } });
    }
    const requestedModel = String((req.body && req.body.model) || 'auto').trim();
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey && requestedModel !== 'llama-3.3-70b-versatile') {
      return res.status(503).json({ error: { message: 'GEMINI_API_KEY is not set on the server' } });
    }

    const messages = Array.isArray(req.body && req.body.messages) ? req.body.messages : [];
    if (!messages.length || messages.length > 50) return res.status(400).json({ error: { message: 'messages must contain between 1 and 50 items' } });
    const rawTemperature = Number(req.body.temperature);
    const temperature = Number.isFinite(rawTemperature) ? Math.max(0, Math.min(2, rawTemperature)) : 0.7;
    const rawMaxTokens = Number(req.body.max_tokens || req.body.maxOutputTokens || 4096);
    const maxOutputTokens = Number.isFinite(rawMaxTokens) ? Math.max(1, Math.min(65536, Math.floor(rawMaxTokens))) : 4096;
    const contents = [];
    let systemText = '';
    const bodyImages = Array.isArray(req.body.images) ? req.body.images : [];

    // Route the explicitly selected Groq model to Groq instead of silently sending it to Gemini.
    if (requestedModel === 'llama-3.3-70b-versatile') {
      if (bodyImages.length || messages.some(m => Array.isArray(m.content) && m.content.some(p => p && (p.inline_data || p.inlineData || p.type === 'image_url')))) {
        return res.status(400).json({ error: { message: 'مدل انتخاب‌شده Groq در این مسیر ورودی تصویر را پشتیبانی نمی‌کند؛ یک مدل Gemini انتخاب کنید.' } });
      }
      const groqKey = process.env.GROQ_API_KEY;
      if (!groqKey) return res.status(503).json({ error: { message: 'GROQ_API_KEY روی سرور تنظیم نشده است.' } });
      quotaReservation = consumeUserQuota(req.auth, 'message');
      if (!quotaReservation.allowed) return res.status(429).json({ error: { message: 'سهمیه روزانه پیام شما تکمیل شده است.', quota: { used: quotaReservation.used, limit: quotaReservation.limit } } });
      const userKey = String(req.auth.username || req.auth.sub).slice(0, 64);
      const groqMessages = messages.filter(m => m && ['system', 'user', 'assistant'].includes(m.role)).map(m => ({
        role: m.role,
        content: typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map(p => typeof p === 'string' ? p : (p && (p.text || '')).toString()).join('\\n') : ''
      }));
      if (!req.auth.isGuest && req.body.remember === true && messages.filter(m => m && m.role !== 'system').length <= 1) {
        const memoryContext = getLongTermMemoryContext(userKey);
        if (memoryContext) groqMessages.unshift({ role: 'system', content: 'حافظه بلندمدت انتخابی کاربر برای تداوم گفتگو:\\n' + memoryContext });
      }
      try {
        const groqResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + groqKey },
          body: JSON.stringify({
            model: requestedModel,
            messages: groqMessages,
            temperature,
            max_tokens: Math.min(8192, maxOutputTokens)
          }),
          signal: AbortSignal.timeout(120000)
        });
        const groqData = await groqResponse.json().catch(() => ({}));
        if (!groqResponse.ok) { refundUserQuota(quotaReservation); return res.status(groqResponse.status).json({ error: { message: groqData.error?.message || 'Groq request failed' } }); }
        const answer = groqData.choices?.[0]?.message?.content || '';
        if (!answer) { refundUserQuota(quotaReservation); return res.status(502).json({ error: { message: 'Groq returned an empty response' } }); }
        if (!req.auth.isGuest && req.body.remember === true) saveLongTermMemoryTurn(userKey, messages, answer);
        return res.json({ choices: [{ message: { role: 'assistant', content: answer } }] });
      } catch (groqError) {
        refundUserQuota(quotaReservation);
        return res.status(502).json({ error: { message: groqError.message || 'Groq connection failed' } });
      }
    }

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

    const userKey = String(req.auth.username || req.auth.sub).slice(0, 64);
    if (req.body.remember === true && messages.filter(m => m && m.role !== 'system').length <= 1) {
      const memoryContext = getLongTermMemoryContext(userKey);
      if (memoryContext) systemText += '\\nحافظه بلندمدت انتخابی کاربر برای تداوم گفتگو:\\n' + memoryContext + '\\n';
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

    if (systemText && contents.length && contents[0].role === 'user') {
      const firstText = contents[0].parts.find(p => p.text != null);
      if (firstText) firstText.text = systemText.trim() + '\n\n' + (firstText.text || '');
      else contents[0].parts.unshift({ text: systemText.trim() });
    }

    const body = {
      contents: contents.length ? contents : [{ role: 'user', parts: [{ text: 'سلام' }] }],
      generationConfig: {
        temperature,
        maxOutputTokens
      }
    };

    // اگر تصویر/فایل هست، مدل‌های vision را اولویت بده
    const hasVision = bodyImages.length > 0 || contents.some(c =>
      (c.parts || []).some(p => p.inline_data || p.inlineData)
    );
    const requested = requestedModel;
    const allowedGeminiModels = new Set([...GEMINI_MODELS, ...GEMINI_VISION_MODELS]);
    if (requested && requested !== 'auto' && !allowedGeminiModels.has(requested)) {
      return res.status(400).json({ error: { message: 'مدل انتخاب‌شده پشتیبانی نمی‌شود.' } });
    }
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

    quotaReservation = consumeUserQuota(req.auth, 'message');
    if (!quotaReservation.allowed) return res.status(429).json({ error: { message: 'سهمیه روزانه پیام شما تکمیل شده است.', quota: { used: quotaReservation.used, limit: quotaReservation.limit } } });

    let lastError = null;
    for (const model of modelsToTry.slice(0, 4)) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(120000) : undefined
        });
        const data = await response.json();

        if (response.ok) {
          const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
          if (text) {
            if (!req.auth.isGuest && req.body.remember === true) saveLongTermMemoryTurn(userKey, messages, text);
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

        refundUserQuota(quotaReservation);
        return res.status(response.status).json({ error: { message: errMsg } });
      } catch (e) {
        lastError = { message: e.message };
      }
    }

    refundUserQuota(quotaReservation);
    return res.status(503).json({
      error: { message: lastError?.message || 'All Gemini models unavailable' }
    });
  } catch (error) {
    refundUserQuota(quotaReservation);
    res.status(500).json({ error: { message: error.message || 'Proxy error' } });
  }
});


// ==================== درگاه SEP (پرداخت الکترونیک سامان) ====================
const SEP_TOKEN_URL = process.env.SEP_TOKEN_URL || 'https://sep.shaparak.ir/onlinepg/onlinepg';
const SEP_PAYMENT_URL = process.env.SEP_PAYMENT_URL || 'https://sep.shaparak.ir/OnlinePG/OnlinePG';
const SEP_VERIFY_URL = process.env.SEP_VERIFY_URL || 'https://sep.shaparak.ir/verifyTxnRandomSessionkey/ipg/VerifyTransaction';
const pendingPayments = new Map();
const paymentVerificationLocks = new Set(); // resNum -> payment meta

function getPublicBaseUrl(req) {
  const envBase = process.env.PUBLIC_BASE_URL || process.env.SITE_URL;
  if (envBase) return envBase.replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').toString().split(',')[0];
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

app.post('/api/payment/sep/create', requireAuth, async (req, res) => {
  try {
    const { planName, months, cellNumber, discountCode } = req.body || {};
    const authenticatedUsername = String(req.auth.username || req.auth.sub);
    const safePlanName = String(planName || '').trim();
    const settings = readSettings();
    const configuredPrice = Number(settings.planPrices && settings.planPrices[safePlanName]);
    const duration = Number.parseInt(months || '1', 10);
    const durationDiscount = ({ 1: 0, 3: 10, 6: 15, 12: 20 })[duration];
    if (!safePlanName || !Number.isFinite(configuredPrice) || configuredPrice < 1000 || durationDiscount === undefined) {
      return res.status(400).json({ ok: false, error: 'پلن یا مدت اشتراک معتبر نیست' });
    }

    const rawPrice = Math.round(configuredPrice * duration);
    let amount = Math.round(rawPrice * (1 - durationDiscount / 100));
    const requestedCode = String(discountCode || '').trim().toUpperCase();
    if (requestedCode) {
      const codes = Array.isArray(settings.discountCodes) ? settings.discountCodes : [];
      const discount = codes.find(item => item && String(item.code || '').trim().toUpperCase() === requestedCode);
      if (!discount || discount.active !== true || (discount.expiresAt && Date.now() > Number(discount.expiresAt))) {
        return res.status(400).json({ ok: false, error: 'کد تخفیف معتبر یا فعال نیست' });
      }
      const allowed = Array.isArray(discount.allowedPlans) ? discount.allowedPlans : [];
      if (allowed.length && !allowed.some(name => String(name).toUpperCase() === 'ALL' || safePlanName.toLowerCase().includes(String(name).toLowerCase()))) {
        return res.status(400).json({ ok: false, error: 'این کد برای پلن انتخاب‌شده معتبر نیست' });
      }
      if (discount.type === 'amount') {
        amount = Math.max(0, amount - Math.max(0, Math.round(Number(discount.amount) || 0)));
      } else {
        const percent = Math.max(0, Math.min(100, Math.round(Number(discount.percent) || 0)));
        amount = percent >= 100 ? 0 : Math.round(amount * (1 - percent / 100));
      }
    }

    // Server-calculated total is authoritative; never trust a price from the browser.
    if (amount > 0 && amount < 1000) return res.status(400).json({ ok: false, error: 'مبلغ نهایی کمتر از حداقل مبلغ قابل پرداخت است' });
    if (amount === 0) {
      const activations = readActivations();
      const existing = activations[authenticatedUsername] || activations[authenticatedUsername.toLowerCase()] || {};
      const expires = Math.max(Date.now(), Number(existing.planExpires || 0)) + duration * 30 * 24 * 60 * 60 * 1000;
      const receiptId = 'free_' + Date.now() + crypto.randomBytes(5).toString('hex');
      const activation = {
        username: authenticatedUsername, tier: safePlanName, plan: safePlanName,
        planExpires: expires, months: duration, receiptId, activatedAt: Date.now(),
        paymentRef: null, discountCode: requestedCode || null
      };
      activations[authenticatedUsername] = activation;
      activations[authenticatedUsername.toLowerCase()] = activation;
      writeActivations(activations);
      recordPurchaseOnce(receiptId, authenticatedUsername, safePlanName, 0, duration);
      const users = readUsersFile();
      const userIndex = users.findIndex(user => String(user.username).toLowerCase() === authenticatedUsername.toLowerCase());
      if (userIndex >= 0) {
        users[userIndex].tier = safePlanName;
        users[userIndex].plan = safePlanName;
        users[userIndex].planExpires = expires;
        writeUsersFile(users);
      }
      if (dbReady) await persistAppState();
      return res.json({ ok: true, free: true, planName: safePlanName, months: duration, amountToman: 0, planExpires: expires });
    }

    const terminalId = process.env.SEP_TERMINAL_ID || process.env.SEP_TERMINAL || '';
    if (!terminalId) return res.status(503).json({ ok: false, error: 'درگاه سپ روی سرور پیکربندی نشده است' });

    const amountRial = amount * 10;
    const now = Date.now();
    for (const [oldResNum, oldPayment] of pendingPayments.entries()) {
      const age = now - Number(oldPayment && oldPayment.createdAt || 0);
      if (oldPayment && oldPayment.status === 'pending' && age > 30 * 60 * 1000) oldPayment.status = 'expired';
      if (age > 7 * 24 * 60 * 60 * 1000) pendingPayments.delete(oldResNum);
    }
    while (pendingPayments.size > 5000) pendingPayments.delete(pendingPayments.keys().next().value);
    const resNum = 'KAV' + now + crypto.randomBytes(5).toString('hex').toUpperCase();
    const redirectUrl = getPublicBaseUrl(req) + '/api/payment/sep/callback';
    const phone = String(cellNumber || '').replace(/\D/g, '').replace(/^0/, '').slice(0, 15);
    const tokenBody = {
      action: 'Token', TerminalId: terminalId, Amount: amountRial,
      ResNum: resNum, RedirectUrl: redirectUrl, CellNumber: phone || undefined
    };

    const tokenRes = await fetch(SEP_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(tokenBody)
    });
    const tokenData = await tokenRes.json().catch(() => ({}));
    const token = tokenData.token || tokenData.Token;
    const status = tokenData.status != null ? Number(tokenData.status) : Number(tokenData.Status);
    if (!token || (!tokenRes.ok && !token)) {
      return res.status(502).json({ ok: false, error: 'دریافت توکن سپ ناموفق بود', detail: tokenData.errorDesc || tokenData.errorCode || tokenData });
    }
    if (!tokenData.token && status !== 1 && status !== 0) {
      return res.status(502).json({ ok: false, error: 'درگاه سپ درخواست پرداخت را نپذیرفت', detail: tokenData.errorDesc || tokenData.errorCode || status });
    }

    let paymentUrl = SEP_PAYMENT_URL;
    const returnedUrl = tokenRes.headers.get('x-ipg-url');
    if (returnedUrl) {
      try {
        const parsed = new URL(returnedUrl);
        if (parsed.protocol === 'https:' && ['sep.shaparak.ir', 'neo-pg.sep.ir'].includes(parsed.hostname)) paymentUrl = parsed.toString();
      } catch (_) {}
    }

    pendingPayments.set(resNum, {
      username: authenticatedUsername, planName: safePlanName, months: duration,
      amountToman: amount, amountRial, discountCode: requestedCode || null,
      createdAt: Date.now(), status: 'pending'
    });
    return res.json({ ok: true, token, resNum, paymentUrl, amountToman: amount });
  } catch (e) {
    console.error('SEP create error', e);
    res.status(500).json({ ok: false, error: 'ایجاد درخواست پرداخت ناموفق بود' });
  }
});

function recordPurchaseOnce(id, username, planName, amountToman, months) {
  if (!Array.isArray(v2db.purchases)) v2db.purchases = [];
  const key = String(id || '');
  if (!key || v2db.purchases.some(item => item && String(item.id || item.receiptId || '') === key)) return;
  const amount = Math.max(0, Number(amountToman) || 0);
  v2db.purchases.push({
    id: key, receiptId: key, user: String(username || ''),
    plan: String(planName || ''), planName: String(planName || ''),
    amount, amountToman: amount, months: Number(months) || 1,
    status: 'paid', ts: Date.now(), createdAt: Date.now()
  });
  v2db.purchases = v2db.purchases.slice(-5000);
}

async function sepVerify(refNum) {
  const terminalId = process.env.SEP_TERMINAL_ID || process.env.SEP_TERMINAL || '';
  const response = await fetch(SEP_VERIFY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      RefNum: refNum,
      TerminalNumber: Number(terminalId) || terminalId
    })
  });
  const data = await response.json().catch(() => ({}));
  return data;
}

app.all('/api/payment/sep/callback', async (req, res) => {
  try {
    const body = { ...(req.query || {}), ...(req.body || {}) };
    const state = String(body.State || body.state || '').toLowerCase();
    const status = String(body.Status || body.status || '');
    const refNum = String(body.RefNum || body.refNum || '').slice(0, 100);
    const resNum = String(body.ResNum || body.resNum || '').slice(0, 100);
    const meta = pendingPayments.get(resNum) || null;
    const site = (process.env.PUBLIC_BASE_URL || 'https://kavosh-ai-3.ir').replace(/\/$/, '');

    if (meta && meta.status === 'paid') {
      const q = new URLSearchParams({ pay: 'ok', plan: meta.planName, months: String(meta.months), user: meta.username, resNum });
      return res.redirect(302, site + '/?payment=success&' + q.toString());
    }
    if (!meta) return res.redirect(302, site + '/?payment=failed&resNum=' + encodeURIComponent(resNum || ''));
    if (meta.status === 'pending' && Date.now() - Number(meta.createdAt || 0) > 30 * 60 * 1000) {
      meta.status = 'expired';
      pendingPayments.set(resNum, meta);
      if (dbReady) await persistAppState();
      return res.redirect(302, site + '/?payment=failed&resNum=' + encodeURIComponent(resNum));
    }
    if (meta.status === 'expired' || meta.status === 'failed') {
      return res.redirect(302, site + '/?payment=failed&resNum=' + encodeURIComponent(resNum));
    }

    const okState = state === 'ok' || status === '0' || status === '00' || String(body.State) === 'OK';
    let verified = false;
    let verificationError = false;
    let paidAmount = 0;

    if (okState && refNum && meta.status === 'pending') {
      if (paymentVerificationLocks.has(resNum)) {
        verificationError = true;
      } else {
        paymentVerificationLocks.add(resNum);
        try {
          const verifyData = await sepVerify(refNum);
          const rc = verifyData.ResultCode != null ? Number(verifyData.ResultCode) : null;
          const providerSuccess = rc === 0 || verifyData.Success === true || verifyData.success === true;
          const detail = verifyData.TransactionDetail || {};
          paidAmount = Number(detail.OrginalAmount || detail.OriginalAmount || detail.Amount || verifyData.Amount || 0);
          // A successful status is not enough: the verified amount must match the server-side order.
          verified = providerSuccess && paidAmount > 0 && paidAmount === Number(meta.amountRial);
        } catch (e) {
          verificationError = true;
          console.error('SEP verify error', e);
        } finally {
          paymentVerificationLocks.delete(resNum);
        }
      }
    }

    meta.status = verified ? 'paid' : (verificationError ? 'pending' : 'failed');
    meta.refNum = refNum;
    meta.verifiedAmountRial = verified ? paidAmount : null;
    meta.verifiedAt = verified ? Date.now() : null;
    meta.lastVerifyError = verificationError ? 'provider_unavailable' : null;
    pendingPayments.set(resNum, meta);

    if (verified) {
      const activations = readActivations();
      const existing = activations[meta.username] || activations[String(meta.username).toLowerCase()] || {};
      const startAt = Math.max(Date.now(), Number(existing.planExpires || 0));
      const expires = startAt + Number(meta.months || 1) * 30 * 24 * 60 * 60 * 1000;
      const activation = {
        username: meta.username, tier: meta.planName, plan: meta.planName,
        planExpires: expires, months: Number(meta.months || 1),
        receiptId: resNum, activatedAt: Date.now(), paymentRef: refNum
      };
      activations[meta.username] = activation;
      activations[String(meta.username).toLowerCase()] = activation;
      writeActivations(activations);
      recordPurchaseOnce(resNum, meta.username, meta.planName, meta.amountToman, meta.months);
      const users = readUsersFile();
      const userIndex = users.findIndex(u => String(u.username).toLowerCase() === String(meta.username).toLowerCase());
      if (userIndex >= 0) {
        users[userIndex].tier = meta.planName;
        users[userIndex].plan = meta.planName;
        users[userIndex].planExpires = expires;
        writeUsersFile(users);
      }
    }
    if (dbReady) await persistAppState();

    if (verified) {
      const q = new URLSearchParams({
        pay: 'ok', plan: meta.planName, months: String(meta.months),
        user: meta.username, resNum
      });
      return res.redirect(302, site + '/?payment=success&' + q.toString());
    }
    if (verificationError) return res.redirect(302, site + '/?payment=pending&resNum=' + encodeURIComponent(resNum));
    return res.redirect(302, site + '/?payment=failed&resNum=' + encodeURIComponent(resNum));
  } catch (e) {
    console.error('SEP callback', e);
    res.status(500).send('callback error');
  }
});

async function retrySepPaymentVerification(resNum, meta) {
  if (!meta || meta.status !== 'pending' || !meta.refNum) return meta;
  if (paymentVerificationLocks.has(resNum)) return meta;
  paymentVerificationLocks.add(resNum);
  try {
  if (Date.now() - Number(meta.createdAt || 0) > 30 * 60 * 1000) {
    meta.status = 'expired';
  } else {
    try {
      const verifyData = await sepVerify(meta.refNum);
      const rc = verifyData.ResultCode != null ? Number(verifyData.ResultCode) : null;
      const providerSuccess = rc === 0 || verifyData.Success === true || verifyData.success === true;
      const detail = verifyData.TransactionDetail || {};
      const paidAmount = Number(detail.OrginalAmount || detail.OriginalAmount || detail.Amount || verifyData.Amount || 0);
      if (providerSuccess && paidAmount > 0 && paidAmount === Number(meta.amountRial)) {
        const activations = readActivations();
        const existing = activations[meta.username] || activations[String(meta.username).toLowerCase()] || {};
        const expires = Math.max(Date.now(), Number(existing.planExpires || 0)) + Number(meta.months || 1) * 30 * 24 * 60 * 60 * 1000;
        const activation = { username: meta.username, tier: meta.planName, plan: meta.planName, planExpires: expires, months: Number(meta.months || 1), receiptId: resNum, activatedAt: Date.now(), paymentRef: meta.refNum };
        activations[meta.username] = activation;
        activations[String(meta.username).toLowerCase()] = activation;
        writeActivations(activations);
        recordPurchaseOnce(resNum, meta.username, meta.planName, meta.amountToman, meta.months);
        const users = readUsersFile();
        const userIndex = users.findIndex(u => String(u.username).toLowerCase() === String(meta.username).toLowerCase());
        if (userIndex >= 0) {
          users[userIndex].tier = meta.planName;
          users[userIndex].plan = meta.planName;
          users[userIndex].planExpires = expires;
          writeUsersFile(users);
        }
        meta.status = 'paid';
        meta.verifiedAmountRial = paidAmount;
        meta.verifiedAt = Date.now();
        meta.lastVerifyError = null;
      } else {
        meta.status = 'failed';
      }
    } catch (error) {
      console.error('SEP status retry failed:', error.message);
      meta.status = 'pending';
      meta.lastVerifyError = 'provider_unavailable';
    }
  }
  } finally {
    paymentVerificationLocks.delete(resNum);
  }
  pendingPayments.set(resNum, meta);
  if (dbReady) await persistAppState();
  return meta;
}

app.get('/api/payment/sep/status', requireAuth, async (req, res) => {
  const resNum = String(req.query.resNum || '').slice(0, 100);
  let meta = pendingPayments.get(resNum);
  if (!meta) return res.json({ ok: false, status: 'not_found' });
  const isOwner = String(meta.username) === String(req.auth.username || req.auth.sub);
  const isAdmin = isAdminSession(req.auth);
  if (!isOwner && !isAdmin) return res.status(403).json({ ok: false, error: 'دسترسی به این پرداخت مجاز نیست' });
  if (meta.status === 'pending' && meta.refNum) meta = await retrySepPaymentVerification(resNum, meta);
  else if (meta.status === 'pending' && Date.now() - Number(meta.createdAt || 0) > 30 * 60 * 1000) {
    meta.status = 'expired';
    pendingPayments.set(resNum, meta);
    if (dbReady) await persistAppState();
  }
  res.json({
    ok: true,
    status: meta.status,
    planName: meta.planName,
    months: meta.months,
    username: meta.username,
    amountToman: meta.amountToman
  });
});

app.post('/api/image', requireAuthOrGuest, async (req, res) => {
  let quotaReservation = null;
  try {
    const imageUser = String(req.auth.username || req.auth.sub);
    const imageIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    if (!allowOtpAttempt(imageUserLimiter, imageUser, 8, 10 * 60 * 1000) || !allowOtpAttempt(imageIpLimiter, imageIp, 20, 10 * 60 * 1000)) {
      return res.status(429).json({ error: 'تعداد درخواست‌های تصویرسازی بیش از حد مجاز است؛ کمی بعد دوباره تلاش کنید.' });
    }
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
    const hfToken = process.env.HF_TOKEN || process.env.HF_API_TOKEN || '';
    const geminiKey = process.env.GEMINI_API_KEY || '';

    if ((!hordeKey || hordeKey === '0000000000') && !hfToken && !geminiKey) {
      return res.status(500).json({ error: 'هیچ کلید تصویرسازی تنظیم نشده', hint: 'AI_HORDE_API_KEY یا HF_TOKEN' });
    }
    quotaReservation = consumeUserQuota(req.auth, 'image');
    if (!quotaReservation.allowed) return res.status(429).json({ error: 'سهمیه روزانه تصویرسازی شما تکمیل شده است.', quota: { used: quotaReservation.used, limit: quotaReservation.limit } });

    const withTimeout = (ms) =>
      (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(ms) : undefined;

    // ===== 1) AI Horde اول (کلید شما فعال است) =====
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
              const st = await stRes.json().catch(() => ({}));
              if (st.done) {
                const st2 = await fetch('https://stablehorde.net/api/v2/generate/status/' + submitData.id, {
                  headers: { apikey: hordeKey, 'Client-Agent': 'KavoshAI3:1.0:kavosh-ai-3.ir' },
                  signal: withTimeout(10000)
                });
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
          // Keep the Horde job bound to its authenticated owner and persist the mapping.
          const jobId = 'horde_' + submitData.id;
          const owner = String(req.auth.username || req.auth.sub);
          for (const [oldId, oldJob] of imageJobs.entries()) {
            if (!oldJob || Date.now() - Number(oldJob.createdAt || 0) > 24 * 60 * 60 * 1000) imageJobs.delete(oldId);
          }
          imageJobs.set(jobId, { hordeId: String(submitData.id), owner, createdAt: Date.now() });
          while (imageJobs.size > 1000) imageJobs.delete(imageJobs.keys().next().value);
          return res.json({
            status: 'pending',
            jobId,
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

    // ===== 2) Hugging Face =====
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
          const buffer = Buffer.from(await response.arrayBuffer());
          if (buffer.length < 500) {
            errors.push('HF ' + model + ': empty');
            continue;
          }
          const b64 = buffer.toString('base64');
          const mime = ctype.includes('jpeg') ? 'image/jpeg' : 'image/png';
          return res.json({ url: 'data:' + mime + ';base64,' + b64, provider: 'hf:' + model });
        } catch (e) {
          errors.push('HF ' + model + ': ' + (e.message || e));
        }
      }
    }

    // ===== 3) Gemini image (فقط مدل‌های معتبرتر) =====
    if (geminiKey) {
      const geminiModels = ['gemini-2.5-flash-image', 'gemini-2.0-flash-exp'];
      for (const model of geminiModels) {
        try {
          const gRes = await fetch(
            'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + geminiKey,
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
              return res.json({ url: 'data:' + mime + ';base64,' + b64, provider: 'gemini:' + model });
            }
          }
          errors.push('gemini:' + model + ': no image');
        } catch (e) {
          errors.push('gemini:' + model + ': ' + (e.message || e));
        }
      }
    }

    refundUserQuota(quotaReservation);
    return res.status(500).json({
      error: 'ساخت تصویر ناموفق بود',
      details: errors.slice(0, 8).join(' | ')
    });
  } catch (err) {
    refundUserQuota(quotaReservation);
    console.error('image api', err);
    return res.status(500).json({ error: err.message || 'Image generation failed' });
  }
});

app.post('/api/image/edit', requireAuthOrGuest, async (req, res) => {
  let quotaReservation = null;
  try {
    const apiKey = process.env.GEMINI_API_KEY || '';
    if (!apiKey) return res.status(503).json({ ok: false, error: 'ویرایش تصویر به GEMINI_API_KEY نیاز دارد' });
    const body = req.body || {};
    const prompt = String(body.prompt || '').trim().slice(0, 1500);
    if (!prompt) return res.status(400).json({ ok: false, error: 'توضیح ویرایش تصویر را وارد کنید' });
    const raw = String(body.imageData || '');
    const mimeType = String(body.mimeType || '').toLowerCase().split(';')[0].trim();
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) return res.status(415).json({ ok: false, error: 'فرمت مجاز تصویر: PNG، JPEG یا WebP' });
    const encoded = raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw;
    if (!encoded || encoded.length > 11.5 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return res.status(413).json({ ok: false, error: 'تصویر خالی، نامعتبر یا بیش از حد بزرگ است' });
    const imageBytes = Buffer.from(encoded, 'base64');
    if (!imageBytes.length || imageBytes.length > 8 * 1024 * 1024) return res.status(413).json({ ok: false, error: 'حداکثر حجم تصویر ۸ مگابایت است' });
    const signatureOk = mimeType === 'image/png'
      ? imageBytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
      : mimeType === 'image/jpeg'
        ? imageBytes[0] === 0xFF && imageBytes[1] === 0xD8 && imageBytes[2] === 0xFF
        : imageBytes.toString('ascii', 0, 4) === 'RIFF' && imageBytes.toString('ascii', 8, 12) === 'WEBP';
    if (!signatureOk) return res.status(415).json({ ok: false, error: 'محتوای فایل با فرمت تصویر اعلام‌شده مطابقت ندارد' });

    const imageUser = String(req.auth.username || req.auth.sub);
    const imageIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    if (!allowOtpAttempt(imageUserLimiter, imageUser, 8, 10 * 60 * 1000) || !allowOtpAttempt(imageIpLimiter, imageIp, 20, 10 * 60 * 1000)) {
      return res.status(429).json({ ok: false, error: 'تعداد درخواست‌های ویرایش تصویر بیش از حد مجاز است' });
    }
    quotaReservation = consumeUserQuota(req.auth, 'image');
    if (!quotaReservation.allowed) return res.status(429).json({ ok: false, error: 'سهمیه روزانه تصویرسازی شما تکمیل شده است.', quota: { used: quotaReservation.used, limit: quotaReservation.limit } });

    const model = String(process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-image');
    if (!/^[a-zA-Z0-9._-]{3,80}$/.test(model)) {
      refundUserQuota(quotaReservation);
      return res.status(500).json({ ok: false, error: 'مدل ویرایش تصویر روی سرور معتبر نیست' });
    }
    const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(apiKey);
    const providerResponse = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }, { inlineData: { mimeType, data: encoded } }] }],
        generationConfig: { responseModalities: ['IMAGE'], imageConfig: { imageSize: '1K' } }
      })
    });
    const providerData = await providerResponse.json().catch(() => ({}));
    if (!providerResponse.ok) {
      refundUserQuota(quotaReservation);
      const detail = providerData.error && providerData.error.message ? providerData.error.message : 'Gemini image editing failed';
      return res.status(502).json({ ok: false, error: detail.slice(0, 500) });
    }
    const parts = providerData.candidates && providerData.candidates[0] && providerData.candidates[0].content && providerData.candidates[0].content.parts || [];
    const imagePart = parts.find(part => part && (part.inlineData || part.inline_data));
    const image = imagePart && (imagePart.inlineData || imagePart.inline_data);
    if (!image || !image.data) {
      refundUserQuota(quotaReservation);
      return res.status(502).json({ ok: false, error: 'مدل تصویر ویرایش‌شده‌ای برنگرداند؛ دوباره با توضیح ساده‌تر تلاش کنید' });
    }
    const outputMime = ['image/png','image/jpeg','image/webp'].includes(String(image.mimeType || image.mime_type || '').toLowerCase())
      ? String(image.mimeType || image.mime_type).toLowerCase() : 'image/png';
    return res.json({ ok: true, imageData: 'data:' + outputMime + ';base64,' + image.data, mimeType: outputMime, model });
  } catch (error) {
    refundUserQuota(quotaReservation);
    console.error('image edit failed:', error.message);
    return res.status(502).json({ ok: false, error: 'ویرایش تصویر ناموفق بود؛ تنظیمات مدل و کلید Gemini را بررسی کنید' });
  }
});

app.get('/api/image/job/:id', requireAuthOrGuest, async (req, res) => {
  try {
    const id = String(req.params.id || '');
    const hordeKey = process.env.AI_HORDE_API_KEY || process.env.HORDE_API_KEY || '';
    const withTimeout = (ms) =>
      (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(ms) : undefined;

    // Jobs are private: only the authenticated owner can poll their own job.
    const job = imageJobs.get(id);
    const requester = String(req.auth.username || req.auth.sub);
    const hordeId = job && job.owner === requester ? job.hordeId : null;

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
    const st = await stRes.json().catch(() => ({}));

    if (st.done) {
      const st2 = await fetch('https://stablehorde.net/api/v2/generate/status/' + encodeURIComponent(hordeId), {
        headers: { apikey: hordeKey, 'Client-Agent': 'KavoshAI3:1.0:kavosh-ai-3.ir' },
        signal: withTimeout(15000)
      });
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


app.post('/api/eitaa', requireAuth, async (req, res) => {
  try {
    const { token, chatId, text } = req.body;
    if (!token || !chatId || !text) {
      return res.status(400).json({ error: 'token, chatId and text are required' });
    }

    const response = await fetch('https://eitaayar.ir/api/app/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, chat_id: chatId, text })
    });

    res.json(await response.json());
  } catch (err) {
    res.status(500).json({ error: err.message });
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

app.post('/api/settings', requireAdmin, (req, res) => {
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

app.get('/api/receipts-sync', requireAdmin, (req, res) => {
  try {
    res.json({ receipts: readReceiptsFile() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/receipts-sync', requireAuth, (req, res) => {
  try {
    const body = req.body || {};
    const adminIds = String(process.env.ADMIN_EITAA_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
    const isAdmin = !!(req.auth.eitaaId && adminIds.includes(String(req.auth.eitaaId)));
    // Bulk synchronization is reserved for verified administrators.
    if (Array.isArray(body.receipts)) {
      if (!isAdmin) return res.status(403).json({ ok: false, error: 'دسترسی مدیر لازم است' });
      // ادغام بر اساس id
      let list = readReceiptsFile();
      const map = new Map(list.map(r => [r.id, r]));
      body.receipts.forEach(r => {
        if (r && r.id) map.set(r.id, { ...(map.get(r.id) || {}), ...r });
      });
      list = Array.from(map.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 500);
      writeReceiptsFile(list);
      return res.json({ ok: true, count: list.length });
    }
    const rec = body.receipt;
    if (!rec || !rec.id) return res.status(400).json({ error: 'receipt required' });
    let list = readReceiptsFile();
    const idx = list.findIndex(r => r.id === rec.id);
    // تصویر خیلی بزرگ را نگه ندار اگر بیش از حد است
    const copy = { ...rec };
    const owner = String(req.auth.username || req.auth.sub);
    if (idx >= 0 && !isAdmin && String(list[idx].username || '') !== owner) {
      return res.status(403).json({ ok: false, error: 'این رسید متعلق به حساب شما نیست' });
    }
    copy.username = isAdmin ? String(copy.username || owner) : owner;
    if (!isAdmin) copy.status = 'pending';
    if (copy.image && String(copy.image).length > 900000) {
      copy.imageTooLarge = true;
      // نگه داشتن نسخه کوتاه‌شده برای پیش‌نمایش؟ خیر — فقط فلگ
      // اگر از قبل image داشت نگه دار
      if (idx >= 0 && list[idx].image) copy.image = list[idx].image;
      else delete copy.image;
    }
    if (idx >= 0) list[idx] = { ...list[idx], ...copy };
    else list.unshift(copy);
    list = list.slice(0, 500);
    writeReceiptsFile(list);
    console.log('[receipts] saved', copy.id, 'pending=', list.filter(r => r.status === 'pending').length);
    res.json({ ok: true, id: copy.id, pending: list.filter(r => r.status === 'pending').length });
  } catch (e) {
    console.error('[receipts] error', e);
    res.status(500).json({ error: e.message });
  }
});


app.get('/api/users-sync', requireAdmin, (req, res) => {
  const users = readUsersFile().map(user => {
    const safe = { ...user };
    delete safe.password;
    delete safe.passwordHash;
    return safe;
  });
  res.json({ users });
});

app.post('/api/users-sync', async (req, res) => {
  try {
    const incoming = req.body && req.body.user;
    if (!incoming || !incoming.username) return res.status(400).json({ ok: false, error: 'user required' });
    const username = String(incoming.username).trim().slice(0, 64);
    if (!/^[\p{L}\p{N}_-]{2,64}$/u.test(username)) return res.status(400).json({ ok: false, error: 'نام کاربری نامعتبر است' });
    if (['__proto__', 'prototype', 'constructor'].includes(username.toLowerCase())) return res.status(400).json({ ok: false, error: 'این نام کاربری مجاز نیست' });
    let users = readUsersFile();
    let idx = users.findIndex(u => String(u.username).toLowerCase() === username.toLowerCase());
    if (incoming.deleted) {
      const cookies = parseCookieHeader(req.headers.cookie);
      const h = String(req.headers.authorization || '');
      const session = verifySessionToken(cookies.kavosh_session || (h.startsWith('Bearer ') ? h.slice(7) : ''));
      if (!session || (String(session.username || '') !== username && String(session.sub || '') !== username)) {
        return res.status(401).json({ ok: false, error: 'برای حذف حساب باید وارد همان حساب شوید' });
      }
      if (idx < 0) return res.json({ ok: true, deleted: true });
      if (users[idx].eitaaId && String(process.env.ADMIN_EITAA_IDS || '').split(',').map(x => x.trim()).includes(String(users[idx].eitaaId))) {
        return res.status(403).json({ ok: false, error: 'حساب مدیر قابل حذف نیست' });
      }
      users.splice(idx, 1);
      writeUsersFile(users);

      // Remove account-owned data across all modules and durable snapshots.
      const activationMap = readActivations();
      delete activationMap[username];
      delete activationMap[username.toLowerCase()];
      writeActivations(activationMap);
      if (typeof memoryStore !== 'undefined') memoryStore.delete(username);
      if (typeof knowledgeStore !== 'undefined') {
        for (let i = knowledgeStore.length - 1; i >= 0; i--) if (knowledgeStore[i] && knowledgeStore[i].userKey === username) knowledgeStore.splice(i, 1);
      }
      if (typeof pendingPayments !== 'undefined') {
        for (const [paymentId, payment] of pendingPayments.entries()) if (payment && String(payment.username).toLowerCase() === username.toLowerCase()) pendingPayments.delete(paymentId);
      }
      if (pgPool && dbReady) await pgPool.query('DELETE FROM kavosh_media WHERE owner = $1', [username]).catch(error => console.error('media cleanup failed:', error.message));
      try {
        const chatFile = path.join(CHATS_DIR, username + '.json');
        if (fs.existsSync(chatFile)) fs.unlinkSync(chatFile);
      } catch (_) {}
      try {
        const receipts = readReceiptsFile().filter(item => String(item.username || '').toLowerCase() !== username.toLowerCase());
        writeReceiptsFile(receipts);
      } catch (_) {}
      if (typeof v2db !== 'undefined') {
        const owned = key => String(key || '').toLowerCase() === username.toLowerCase();
        v2db.grades = v2db.grades.filter(x => !owned(x.user));
        v2db.tickets = v2db.tickets.filter(x => !owned(x.user));
        v2db.purchases = v2db.purchases.filter(x => !owned(x.user));
        v2db.notifications = v2db.notifications.filter(x => !owned(x.user));
        v2db.follows = v2db.follows.filter(x => !owned(x.follower) && !owned(x.following));
        v2db.directMessages = v2db.directMessages.filter(x => !owned(x.from) && !owned(x.to));
        if (v2db.profiles) delete v2db.profiles[username];
        v2db.messages = v2db.messages.filter(x => !owned(x.user));
        v2db.videos = v2db.videos.filter(x => !owned(x.owner));
        for (const [jobId, job] of imageJobs.entries()) if (job && owned(job.owner)) imageJobs.delete(jobId);
        v2db.files = v2db.files.filter(x => !owned(x.owner));
        v2db.teacherChat = v2db.teacherChat.filter(x => !owned(x.user));
        if (v2db.bourseAccounts) delete v2db.bourseAccounts[username];
        v2db.classes = v2db.classes.filter(x => !owned(x.teacher));
        const retainedClassIds = new Set(v2db.classes.map(x => x.id));
        v2db.classBooks = v2db.classBooks.filter(x => retainedClassIds.has(x.classId));
        v2db.classes.forEach(cls => { cls.members = (cls.members || []).filter(member => !owned(member)); });
        v2db.contests.forEach(contest => { contest.entries = (contest.entries || []).filter(member => !owned(member)); });
        for (const room of Object.values(v2db.rooms || {})) {
          if (room && room.users) delete room.users[username];
          if (room && Array.isArray(room.chat)) room.chat = room.chat.filter(item => !owned(item.user));
        }
      }
      return res.json({ ok: true, deleted: true });
    }

    // First registration: store a server-side password hash and ignore all client-supplied roles/plans.
    if (idx < 0) {
      const registrationIp = String(req.ip || req.socket.remoteAddress || 'unknown');
      if (!allowOtpAttempt(registrationIpLimiter, registrationIp, 8, 60 * 60 * 1000)) return res.status(429).json({ ok: false, error: 'تعداد ثبت‌نام از این اتصال بیش از حد مجاز است' });
      const authenticated = (() => {
        const cookies = parseCookieHeader(req.headers.cookie);
        const h = String(req.headers.authorization || '');
        const session = verifySessionToken(cookies.kavosh_session || (h.startsWith('Bearer ') ? h.slice(7) : ''));
        return session && (String(session.username || '') === username || String(session.sub || '') === username);
      })();
      const password = String(incoming.password || '');
      if (!authenticated && (password.length < 8 || password.length > 128)) {
        return res.status(400).json({ ok: false, error: 'رمز عبور معتبر لازم است' });
      }
      const verifiedPhone = normalizePhone(incoming.phone);
      const phoneVerifiedUntil = verifiedOtpStore.get(verifiedPhone) || 0;
      if (!authenticated && (!isValidPhone(verifiedPhone) || phoneVerifiedUntil < Date.now())) {
        return res.status(403).json({ ok: false, error: 'برای ثبت‌نام ابتدا شماره تلفن را با کد پیامک تأیید کنید' });
      }
      const phoneOwner = verifiedPhone ? users.find(u => u && normalizePhone(u.phone) === verifiedPhone && String(u.username).toLowerCase() !== username.toLowerCase()) : null;
      if (phoneOwner) return res.status(409).json({ ok: false, error: 'این شماره تلفن قبلاً به حساب دیگری متصل شده است' });
      const user = {
        username,
        uid: String(incoming.uid || '').slice(0, 80),
        phone: String(incoming.phone || '').replace(/\D/g, '').slice(0, 20),
        tier: 'رایگان',
        plan: 'رایگان',
        planExpires: 0,
        isAdmin: false,
        isVice: false,
        createdAt: Date.now()
      };
      if (!authenticated) user.passwordHash = hashUserPassword(password);
      users.push(user);
      writeUsersFile(users);
      if (!authenticated) verifiedOtpStore.delete(verifiedPhone);
      if (!sessionSecret()) return res.status(503).json({ ok: false, error: 'SESSION_SECRET is not configured on the server' });
      const token = signSession({
        sub: username, username,
        exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60
      });
      res.cookie('kavosh_session', token, {
        httpOnly: true, secure: process.env.NODE_ENV !== 'development',
        sameSite: 'lax', path: '/', maxAge: 7 * 24 * 60 * 60 * 1000
      });
      return res.json({ ok: true, username, created: true, authenticated: true });
    }

    // Existing accounts may only update their own basic profile when authenticated.
    const cookies = parseCookieHeader(req.headers.cookie);
    const h = String(req.headers.authorization || '');
    const session = verifySessionToken(cookies.kavosh_session || (h.startsWith('Bearer ') ? h.slice(7) : ''));
    if (!session || (String(session.username || '') !== username && String(session.sub || '') !== username)) {
      return res.status(401).json({ ok: false, error: 'برای تغییر حساب باید وارد همان حساب شوید' });
    }
    const current = users[idx];
    if (incoming.phone) current.phone = String(incoming.phone).replace(/\D/g, '').slice(0, 20);
    if (incoming.displayName) current.displayName = String(incoming.displayName).slice(0, 80);
    if (incoming.uid) {
      const nextUid = String(incoming.uid).trim().slice(0, 80);
      if (!/^[A-Za-z0-9_-]{4,80}$/.test(nextUid)) return res.status(400).json({ ok: false, error: 'شناسه حساب نامعتبر است' });
      const duplicateUid = users.find(u => u !== current && String(u.uid || '').toLowerCase() === nextUid.toLowerCase());
      if (duplicateUid) return res.status(409).json({ ok: false, error: 'این شناسه قبلاً استفاده شده است' });
      current.uid = nextUid;
    }
    writeUsersFile(users);
    return res.json({ ok: true, username, updated: true });
  } catch (e) {
    console.error('users-sync failed:', e.message);
    res.status(500).json({ ok: false, error: 'ذخیره حساب ناموفق بود' });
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

app.post('/api/activate-subscription', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const username = String(body.username || '').trim();
    const planName = String(body.planName || body.tier || '').trim();
    const months = Math.max(1, parseInt(body.months || body.duration || '1', 10) || 1);
    const receiptId = body.receiptId || null;
    if (!username || !planName) {
      return res.status(400).json({ error: 'username and planName required' });
    }
    const expires = Date.now() + months * 30 * 24 * 60 * 60 * 1000;
    const act = {
      username,
      tier: planName,
      plan: planName,
      planExpires: expires,
      months,
      receiptId,
      activatedAt: Date.now()
    };
    // 1) activations map
    const acts = readActivations();
    acts[username] = act;
    // also by lowercase
    acts[username.toLowerCase()] = act;
    writeActivations(acts);

    // 2) update users file
    let users = readUsersFile();
    let idx = users.findIndex(u => u && u.username === username);
    if (idx < 0) idx = users.findIndex(u => u && String(u.username).toLowerCase() === username.toLowerCase());
    if (idx >= 0) {
      users[idx].tier = planName;
      users[idx].plan = planName;
      users[idx].planExpires = expires;
    } else {
      users.push({
        username,
        tier: planName,
        plan: planName,
        planExpires: expires,
        createdAt: Date.now()
      });
    }
    writeUsersFile(users);

    // 3) mark receipt approved if id given
    if (receiptId) {
      try {
        let list = readReceiptsFile();
        const ri = list.findIndex(r => r && r.id === receiptId);
        if (ri >= 0) {
          list[ri].status = 'approved';
          list[ri].updatedAt = Date.now();
          list[ri].activatedPlan = planName;
          list[ri].activatedExpires = expires;
          writeReceiptsFile(list);
        }
      } catch (e) {}
    }

    console.log('[activate] user=', username, 'plan=', planName, 'expires=', new Date(expires).toISOString());
    res.json({ ok: true, activation: act });
  } catch (e) {
    console.error('[activate]', e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/quota', requireAuth, (req, res) => {
  const username = String(req.auth.username || req.auth.sub).slice(0, 64);
  if (isAdminSession(req.auth)) return res.json({ ok: true, unlimited: true, messages: { unlimited: true }, images: { unlimited: true } });
  const day = new Date().toISOString().slice(0, 10);
  const row = quotaUsage.get(username + ':' + day) || { messages: 0, images: 0 };
  const limits = getUserQuotaLimits(username);
  const nextReset = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1)).getTime();
  res.json({
    ok: true, day, resetAt: nextReset,
    messages: { used: row.messages, limit: limits.messages, remaining: Math.max(0, limits.messages - row.messages) },
    images: { used: row.images, limit: limits.images, remaining: Math.max(0, limits.images - row.images) }
  });
});

app.get('/api/user-plan', requireSelfOrAdmin, (req, res) => {
  try {
    const requested = String(req.query.username || '').trim();
    const username = req.auth.eitaaId && String(process.env.ADMIN_EITAA_IDS || '').split(',').map(x => x.trim()).includes(String(req.auth.eitaaId)) && requested ? requested : String(req.auth.username || req.auth.sub);
    if (!username) return res.status(400).json({ error: 'username required' });
    const acts = readActivations();
    let act = acts[username] || acts[username.toLowerCase()] || null;
    // fallback users file
    if (!act) {
      const users = readUsersFile();
      const u = users.find(x => x && (x.username === username || String(x.username).toLowerCase() === username.toLowerCase()));
      if (u && (u.tier || u.planExpires)) {
        act = {
          username: u.username,
          tier: u.tier || u.plan || 'رایگان',
          plan: u.plan || u.tier || 'رایگان',
          planExpires: u.planExpires || 0
        };
      }
    }
    if (!act) return res.json({ ok: true, plan: null });
    // expired?
    if (act.planExpires && Date.now() > Number(act.planExpires)) {
      return res.json({ ok: true, plan: { ...act, expired: true, active: false } });
    }
    res.json({ ok: true, plan: { ...act, expired: false, active: true } });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


app.get('/api/user-chats', requireSelfOrAdmin, (req, res) => {
  try {
    const requested = String(req.query.username || '').replace(/[^a-zA-Z0-9_\-\u0600-\u06FF]/g, '');
    const isAdmin = !!(req.auth.eitaaId && String(process.env.ADMIN_EITAA_IDS || '').split(',').map(x => x.trim()).includes(String(req.auth.eitaaId)));
    const username = isAdmin && requested ? requested : String(req.auth.username || req.auth.sub).replace(/[^a-zA-Z0-9_\-\u0600-\u06FF]/g, '');
    if (!username) return res.status(400).json({ error: 'username required' });
    const file = path.join(CHATS_DIR, username + '.json');
    if (!fs.existsSync(file)) return res.json({ chats: [] });
    const chats = JSON.parse(fs.readFileSync(file, 'utf8'));
    res.json({ chats: Array.isArray(chats) ? chats : [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/user-chats', requireSelfOrAdmin, (req, res) => {
  try {
    const requested = String((req.body && req.body.username) || '').replace(/[^a-zA-Z0-9_\-\u0600-\u06FF]/g, '');
    const isAdmin = !!(req.auth.eitaaId && String(process.env.ADMIN_EITAA_IDS || '').split(',').map(x => x.trim()).includes(String(req.auth.eitaaId)));
    const username = isAdmin && requested ? requested : String(req.auth.username || req.auth.sub).replace(/[^a-zA-Z0-9_\-\u0600-\u06FF]/g, '');
    const chats = (req.body && req.body.chats) || [];
    if (!username) return res.status(400).json({ error: 'username required' });
    if (!fs.existsSync(CHATS_DIR)) fs.mkdirSync(CHATS_DIR, { recursive: true });
    const file = path.join(CHATS_DIR, username + '.json');
    fs.writeFileSync(file, JSON.stringify(chats, null, 2), 'utf8');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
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
  if (!initData) return { ok: false, error: 'missing data' };
  if (!botToken) return { ok: false, error: 'EITAA_BOT_TOKEN missing' };
  const parsed = parseEitaaInitData(initData);
  if (!parsed.user || !parsed.user.id) return { ok: false, error: 'user missing' };
  if (!parsed.hash || !/^[a-f0-9]{64}$/i.test(parsed.hash)) return { ok: false, error: 'invalid hash format' };

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expectedHash = crypto.createHmac('sha256', secretKey).update(parsed.dataCheckString).digest();
  const supplied = Buffer.from(parsed.hash, 'hex');
  const valid = supplied.length === expectedHash.length && crypto.timingSafeEqual(expectedHash, supplied);
  if (!valid) return { ok: false, error: 'invalid hash' };

  const now = Math.floor(Date.now() / 1000);
  if (!parsed.authDate || parsed.authDate > now + 60 || now - parsed.authDate > 86400) {
    return { ok: false, error: 'auth_date expired or invalid' };
  }
  return { ok: true, user: parsed.user, authDate: parsed.authDate, deviceId: parsed.deviceId };
}


function parseCookieHeader(header) {
  const out = {};
  String(header || '').split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i > 0) {
      const key = part.slice(0, i).trim();
      try { out[key] = decodeURIComponent(part.slice(i + 1).trim()); } catch (_) {}
    }
  });
  return out;
}

function sessionSecret() {
  const secret = String(process.env.SESSION_SECRET || '');
  return secret.length >= 32 ? secret : '';
}

function signSession(payload) {
  const secret = sessionSecret();
  if (!secret) throw new Error('SESSION_SECRET must contain at least 32 characters');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return body + '.' + sig;
}

function verifySessionToken(token) {
  const secret = sessionSecret();
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac('sha256', secret).update(parts[0]).digest();
  let actual;
  try { actual = Buffer.from(parts[1], 'base64url'); } catch (_) { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!payload.sub || !payload.exp || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (_) { return null; }
}

function requireAuth(req, res, next) {
  const cookies = parseCookieHeader(req.headers.cookie);
  const authHeader = String(req.headers.authorization || '');
  const token = cookies.kavosh_session || (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '');
  const session = verifySessionToken(token);
  if (!session) return res.status(401).json({ ok: false, error: 'احراز هویت معتبر لازم است' });
  req.auth = session;
  next();
}

function requireAuthOrGuest(req, res, next) {
  const cookies = parseCookieHeader(req.headers.cookie);
  const authHeader = String(req.headers.authorization || '');
  const token = cookies.kavosh_session || (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '');
  if (token) {
    const session = verifySessionToken(token);
    if (!session) return res.status(401).json({ ok: false, error: 'نشست ورود معتبر نیست' });
    req.auth = session;
  } else {
    const guestId = 'guest:' + String(req.ip || req.socket.remoteAddress || 'unknown').slice(0, 100);
    req.auth = { sub: guestId, username: guestId, isGuest: true };
  }
  next();
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    const allow = String(process.env.ADMIN_EITAA_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
    if (!allow.length || !allow.includes(String(req.auth.eitaaId || req.auth.sub))) {
      return res.status(403).json({ ok: false, error: 'دسترسی مدیر تأیید نشد' });
    }
    req.auth.isAdmin = true;
    next();
  });
}

function requireSelfOrAdmin(req, res, next) {
  requireAuth(req, res, () => {
    const requested = String(req.query.username || req.query.user || req.query.uid || (req.body && (req.body.username || req.body.user || req.body.uid)) || '');
    const allow = String(process.env.ADMIN_EITAA_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
    const isAdmin = !!(req.auth.eitaaId && allow.includes(String(req.auth.eitaaId)));
    if (requested && requested !== String(req.auth.username || '') && requested !== String(req.auth.sub) && !isAdmin) {
      return res.status(403).json({ ok: false, error: 'دسترسی به اطلاعات کاربر دیگر مجاز نیست' });
    }
    next();
  });
}

function buildEitaaUserPayload(u, deviceId) {
  const eitaaId = String(u.id || '');
  let username = '';
  if (u.username) username = String(u.username).trim().replace(/\s+/g, '_').slice(0, 32);
  if (!username && u.first_name) {
    username = String(u.first_name).trim().replace(/[^\u0600-\u06FFa-zA-Z0-9_]/g, '').slice(0, 24);
  }
  if (!username) username = 'eitaa' + eitaaId.replace(/\D/g, '').slice(-6);
  if (['__proto__', 'prototype', 'constructor'].includes(username.toLowerCase())) username = 'eitaa' + eitaaId.replace(/\D/g, '').slice(-6);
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


const loginLimiter = new Map();
const loginIpLimiter = new Map();
const registrationIpLimiter = new Map();
const aiUserLimiter = new Map();
const aiIpLimiter = new Map();
const imageUserLimiter = new Map();
const imageIpLimiter = new Map();
const webSearchUserLimiter = new Map();
const socialFollowLimiter = new Map();
const socialDmLimiter = new Map();
const videoUploadLimiter = new Map();
const videoUploadIpLimiter = new Map();
const fileUploadLimiter = new Map();
const fileUploadIpLimiter = new Map();
const quotaUsage = new Map();
function hashUserPassword(password, salt) {
  const actualSalt = salt || crypto.randomBytes(16).toString('base64url');
  const digest = crypto.scryptSync(String(password), actualSalt, 64).toString('base64url');
  return { salt: actualSalt, hash: digest };
}
function verifyUserPassword(password, stored) {
  if (!stored || !stored.salt || !stored.hash) return false;
  const digest = crypto.scryptSync(String(password), stored.salt, 64);
  let expected;
  try { expected = Buffer.from(stored.hash, 'base64url'); } catch (_) { return false; }
  return expected.length === digest.length && crypto.timingSafeEqual(expected, digest);
}

app.post('/api/auth/login', (req, res) => {
  try {
    const username = String((req.body && req.body.username) || '').trim();
    const password = String((req.body && req.body.password) || '');
    const uidValue = String((req.body && req.body.uid) || '').trim();
    if (!username || !password || username.length > 64 || password.length > 128) {
      return res.status(400).json({ ok: false, error: 'نام کاربری یا رمز عبور نامعتبر است' });
    }
    const loginIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    if (!allowOtpAttempt(loginIpLimiter, loginIp, 30, 15 * 60 * 1000)) return res.status(429).json({ ok: false, error: 'تلاش‌های ورود از این اتصال بیش از حد مجاز است' });
    if (!allowOtpAttempt(loginLimiter, username.toLowerCase(), 10, 15 * 60 * 1000)) {
      return res.status(429).json({ ok: false, error: 'تعداد تلاش ورود بیش از حد مجاز است' });
    }
    const users = readUsersFile();
    const user = users.find(u => u && String(u.username).toLowerCase() === username.toLowerCase());
    if (!user) return res.status(401).json({ ok: false, error: 'نام کاربری یا رمز عبور اشتباه است' });
    let valid = false;
    if (user.passwordHash) valid = verifyUserPassword(password, user.passwordHash);
    else if (typeof user.password === 'string') valid = user.password === password;
    if (!valid) return res.status(401).json({ ok: false, error: 'نام کاربری یا رمز عبور اشتباه است' });
    if (user.uid && String(user.uid).toUpperCase() !== uidValue.toUpperCase()) {
      return res.status(401).json({ ok: false, error: 'شناسه حساب نادرست است' });
    }
    if (user.password && !user.passwordHash) {
      user.passwordHash = hashUserPassword(user.password);
      delete user.password;
      writeUsersFile(users);
    }
    const token = signSession({
      sub: String(user.username),
      username: String(user.username),
      exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60
    });
    res.cookie('kavosh_session', token, {
      httpOnly: true, secure: process.env.NODE_ENV !== 'development',
      sameSite: 'lax', path: '/', maxAge: 7 * 24 * 60 * 60 * 1000
    });
    const safeUser = { ...user };
    delete safeUser.password;
    delete safeUser.passwordHash;
    safeUser.isAdmin = false;
    safeUser.isVice = false;
    return res.json({ ok: true, user: safeUser });
  } catch (e) {
    console.error('auth/login failed:', e.message);
    return res.status(500).json({ ok: false, error: 'خطا در ورود؛ دوباره تلاش کنید' });
  }
});


app.post('/api/password/reset', (req, res) => {
  try {
    const requestIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    if (!allowOtpAttempt(passwordResetIpLimiter, requestIp, 5, 15 * 60 * 1000)) {
      return res.status(429).json({ ok: false, error: 'تعداد تلاش بازیابی رمز بیش از حد مجاز است' });
    }
    const phone = normalizePhone(req.body && req.body.phone);
    const newPassword = String((req.body && req.body.newPassword) || '');
    if (!isValidPhone(phone) || newPassword.length < 8 || newPassword.length > 128) {
      return res.status(400).json({ ok: false, error: 'شماره یا رمز عبور جدید نامعتبر است' });
    }
    const verifiedUntil = verifiedOtpStore.get(phone) || 0;
    if (verifiedUntil < Date.now()) {
      verifiedOtpStore.delete(phone);
      return res.status(401).json({ ok: false, error: 'ابتدا شماره تلفن را با کد پیامک تأیید کنید' });
    }
    const users = readUsersFile();
    const user = users.find(u => normalizePhone(u.phone) === phone);
    if (!user) return res.status(404).json({ ok: false, error: 'حسابی با این شماره تلفن پیدا نشد' });
    user.passwordHash = hashUserPassword(newPassword);
    delete user.password;
    writeUsersFile(users);
    verifiedOtpStore.delete(phone);
    const token = signSession({
      sub: String(user.username),
      username: String(user.username),
      exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60
    });
    res.cookie('kavosh_session', token, {
      httpOnly: true, secure: process.env.NODE_ENV !== 'development',
      sameSite: 'lax', path: '/', maxAge: 7 * 24 * 60 * 60 * 1000
    });
    const safeUser = { ...user };
    delete safeUser.password;
    delete safeUser.passwordHash;
    safeUser.isAdmin = false;
    safeUser.isVice = false;
    return res.json({ ok: true, user: safeUser });
  } catch (e) {
    console.error('password reset failed:', e.message);
    return res.status(500).json({ ok: false, error: 'بازیابی رمز عبور انجام نشد' });
  }
});


app.get('/api/auth/session', requireAuth, (req, res) => {
  const isAdmin = !!(req.auth.eitaaId && String(process.env.ADMIN_EITAA_IDS || '').split(',').map(x => x.trim()).includes(String(req.auth.eitaaId)));
  res.json({ ok: true, user: { username: req.auth.username, eitaaId: req.auth.eitaaId || null, isAdmin } });
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('kavosh_session', { httpOnly: true, secure: process.env.NODE_ENV !== 'development', sameSite: 'lax', path: '/' });
  res.json({ ok: true });
});

app.post('/api/eitaa-auth', (req, res) => {
  try {
    const initData = req.body && (req.body.initData || req.body.init_data);
    const botToken = process.env.EITAA_BOT_TOKEN || process.env.EITAA_TOKEN || '';
    if (!initData) {
      return res.status(400).json({ error: 'initData required', ok: false });
    }
    const result = validateEitaaInitData(String(initData), botToken);
    if (!result.ok || !result.user || !result.user.id) {
      return res.status(401).json({ ok: false, verified: false, error: result.error || 'Eitaa authentication failed' });
    }
    const user = buildEitaaUserPayload(result.user, result.deviceId);
    const adminIds = String(process.env.ADMIN_EITAA_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
    user.isAdmin = adminIds.includes(String(result.user.id));
    if (!sessionSecret()) {
      return res.status(503).json({ ok: false, verified: false, error: 'SESSION_SECRET is not configured on the server' });
    }
    const token = signSession({
      sub: String(result.user.id),
      eitaaId: String(result.user.id),
      username: user.username,
      displayName: user.displayName,
      exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60
    });
    res.cookie('kavosh_session', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV !== 'development',
      sameSite: 'lax',
      path: '/',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });
    return res.json({ ok: true, verified: true, user });
  } catch (e) {
    console.error('eitaa-auth', e);
    res.status(500).json({ ok: false, error: e.message });
  }
});



// ===== قابلیت‌های هم‌سطح کاوش ۲ (فاز ۱ — پیاده‌سازی اصل) =====
const memoryStore = new Map(); // userKey -> [{role, content, ts}]
function extractMemoryText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content.slice(0, 4000);
  if (Array.isArray(message.content)) return message.content.map(part => typeof part === 'string' ? part : String(part && part.text || '')).join(' ').slice(0, 4000);
  return '';
}
function getLongTermMemoryContext(userKey) {
  const items = memoryStore.get(String(userKey || '').slice(0, 64)) || [];
  return items.slice(-10).map(item => (item.role === 'assistant' ? 'دستیار' : 'کاربر') + ': ' + String(item.content || '').slice(0, 1200)).join('\\n').slice(-6000);
}
function saveLongTermMemoryTurn(userKey, messages, answer) {
  const lastUser = [...messages].reverse().find(item => item && item.role === 'user');
  const userText = extractMemoryText(lastUser);
  const assistantText = String(answer || '').slice(0, 4000);
  if (!userText.trim() || !assistantText.trim()) return;
  const key = String(userKey || '').slice(0, 64);
  const list = memoryStore.get(key) || [];
  list.push({ role: 'user', content: userText, ts: Date.now() });
  list.push({ role: 'assistant', content: assistantText, ts: Date.now() });
  while (list.length > 100) list.shift();
  memoryStore.set(key, list);
}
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

app.get('/api/memory', requireSelfOrAdmin, (req, res) => {
  const key = String(req.auth.username || req.auth.sub).slice(0, 64);
  const list = memoryStore.get(key) || [];
  res.json({ ok: true, items: list.slice(-50) });
});

app.post('/api/memory', requireSelfOrAdmin, (req, res) => {
  try {
    const key = String(req.auth.username || req.auth.sub).slice(0, 64);
    const role = String((req.body && req.body.role) || 'user').slice(0, 20);
    const content = String((req.body && req.body.content) || '').slice(0, 4000);
    if (!content.trim()) return res.status(400).json({ ok: false, error: 'content required' });
    const list = memoryStore.get(key) || [];
    list.push({ role, content, ts: Date.now() });
    while (list.length > 100) list.shift();
    memoryStore.set(key, list);
    res.json({ ok: true, count: list.length });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.delete('/api/memory', requireSelfOrAdmin, (req, res) => {
  const key = String(req.auth.username || req.auth.sub).slice(0, 64);
  memoryStore.delete(key);
  res.json({ ok: true });
});

app.post('/api/knowledge/ingest', requireSelfOrAdmin, (req, res) => {
  try {
    const title = String((req.body && req.body.title) || 'بدون عنوان').slice(0, 200);
    const text = String((req.body && req.body.text) || '').slice(0, 20000);
    const userKey = String(req.auth.username || req.auth.sub).slice(0, 64);
    if (!text.trim()) return res.status(400).json({ ok: false, error: 'text required' });
    const item = { id: 'k_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7), title, text, userKey, ts: Date.now() };
    knowledgeStore.push(item);
    while (knowledgeStore.length > 500) knowledgeStore.shift();
    res.json({ ok: true, id: item.id });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/knowledge/search', requireSelfOrAdmin, (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const userKey = String(req.auth.username || req.auth.sub).slice(0, 64);
  if (!q) return res.json({ ok: true, items: [] });
  const hits = knowledgeStore.filter(function (it) {
    if (userKey && it.userKey !== userKey && it.userKey !== 'guest') return false;
    return (it.title + ' ' + it.text).toLowerCase().indexOf(q) !== -1;
  }).slice(0, 20).map(function (it) {
    return { id: it.id, title: it.title, snippet: it.text.slice(0, 280), ts: it.ts };
  });
  res.json({ ok: true, items: hits });
});

app.get('/api/news', async (req, res) => {
  try {
    const now = Date.now();
    if (newsCache.items.length && (now - newsCache.at) < 10 * 60 * 1000) {
      return res.json({ ok: true, items: newsCache.items, cached: true });
    }
    // منبع عمومی RSS (بدون کپی متن طولانی مقالات)
    let items = [];
    try {
      const r = await fetch('https://www.farsnews.ir/rss', { signal: AbortSignal.timeout(8000) });
      const xml = await r.text();
      const blocks = xml.split('<item>').slice(1, 12);
      items = blocks.map(function (b) {
        const title = (b.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/) || b.match(/<title>(.*?)<\/title>/) || [])[1] || '';
        const link = (b.match(/<link>(.*?)<\/link>/) || [])[1] || '';
        return { title: String(title).replace(/<[^>]+>/g, '').trim(), link: String(link).trim(), source: 'news' };
      }).filter(function (x) { return x.title; });
    } catch (e) {
      items = [
        { title: 'دریافت خبر موقتاً در دسترس نیست', link: '', source: 'system' }
      ];
    }
    newsCache.items = items;
    newsCache.at = now;
    res.json({ ok: true, items, cached: false });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/web-search', requireAuth, async (req, res) => {
  try {
    const searchUser = String(req.auth.username || req.auth.sub);
    if (!allowOtpAttempt(webSearchUserLimiter, searchUser, 30, 60 * 1000)) return res.status(429).json({ ok: false, error: 'تعداد جستجوها بیش از حد مجاز است' });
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

app.post('/api/files/create', requireAuth, (req, res) => {
  try {
    const name = String((req.body && req.body.name) || ('file-' + Date.now() + '.txt')).replace(/[^\w\u0600-\u06FF.\-]+/g, '_').slice(0, 80);
    const content = String((req.body && req.body.content) || '');
    const b64 = Buffer.from(content, 'utf8').toString('base64');
    res.json({
      ok: true,
      name,
      size: Buffer.byteLength(content, 'utf8'),
      dataUrl: 'data:text/plain;charset=utf-8;base64,' + b64
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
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
  bourseAccounts: {},
  market: [{ id: 'm1', name: 'سهام نمونه', price: 1200 }],
  shop: [{ id: 's1', name: 'پکیج پیام اضافه', price: 50000 }],
  purchases: [],
  plans: [
    { id: 'free', name: 'رایگان', price: 0 },
    { id: 'premium', name: 'پریمیوم', price: 25000 },
    { id: 'pro', name: 'پرو', price: 50000 }
  ],
  notifications: [],
  follows: [],
  directMessages: [],
  profiles: {},
  messages: [],
  rooms: {},
  videos: [],
  teacherName: 'معلم کاوش',
  teacherChat: [],
  ktba: { status: 'idle', hp: 100 },
  files: []
};

function getBourseAccount(username) {
  const key = String(username || '').slice(0, 64);
  if (!key) throw new Error('Authenticated user is required');
  if (!v2db.bourseAccounts || typeof v2db.bourseAccounts !== 'object') v2db.bourseAccounts = {};
  if (!Object.prototype.hasOwnProperty.call(v2db.bourseAccounts, key) || !v2db.bourseAccounts[key] || typeof v2db.bourseAccounts[key] !== 'object' || Array.isArray(v2db.bourseAccounts[key])) v2db.bourseAccounts[key] = { cash: 1000000, holdings: {} };
  const account = v2db.bourseAccounts[key];
  if (!Number.isFinite(Number(account.cash))) account.cash = 1000000;
  if (!account.holdings || typeof account.holdings !== 'object') account.holdings = {};
  return account;
}

function normalizeRoomName(value) {
  const room = String(value || 'lobby').trim().replace(/[^a-zA-Z0-9_\-]/g, '').slice(0, 64) || 'lobby';
  if (['__proto__', 'prototype', 'constructor'].includes(room.toLowerCase())) return 'lobby';
  return room;
}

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

app.get('/api/me', requireAuth, (req, res) => {
  const user = String(req.auth.username || req.auth.sub);
  const activations = readActivations();
  const activation = activations[user] || activations[user.toLowerCase()] || null;
  const storedUser = readUsersFile().find(x => x && String(x.username).toLowerCase() === user.toLowerCase()) || {};
  const planExpires = Number((activation && activation.planExpires) || storedUser.planExpires || 0);
  const expired = !!(planExpires && Date.now() > planExpires);
  const tier = expired ? 'رایگان' : ((activation && (activation.tier || activation.plan)) || storedUser.tier || storedUser.plan || 'رایگان');
  res.json({
    ok: true,
    user: {
      id: user,
      username: user,
      tier,
      plan: tier,
      planExpires,
      cash: getBourseAccount(user).cash,
      notifications: (v2db.notifications || []).filter(n => !n.user || n.user === user).slice(-20)
    }
  });
});

app.get('/api/plans', (req, res) => {
  res.json({ ok: true, plans: v2db.plans });
});

app.get('/api/purchases', requireSelfOrAdmin, (req, res) => {
  const adminIds = String(process.env.ADMIN_EITAA_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
  const isAdmin = !!(req.auth.eitaaId && adminIds.includes(String(req.auth.eitaaId)));
  const user = isAdmin ? String(req.query.user || '') : String(req.auth.username || req.auth.sub);
  const list = user ? v2db.purchases.filter(p => p.user === user) : (isAdmin ? v2db.purchases : []);
  res.json({ ok: true, items: list });
});

app.post('/api/purchases', requireAuth, (req, res) => {
  const user = String(req.auth.username || req.auth.sub);
  const planId = String((req.body && req.body.planId) || '');
  const plan = v2db.plans.find(p => p.id === planId) || { id: planId, name: planId, price: 0 };
  const item = { id: uid('pur'), user, planId: plan.id, name: plan.name, price: plan.price, status: 'pending', ts: Date.now() };
  v2db.purchases.push(item);
  res.json({ ok: true, item });
});

app.post('/api/purchases/update', requireAdmin, (req, res) => {
  const id = String((req.body && req.body.id) || '');
  const status = String((req.body && req.body.status) || 'pending');
  const item = v2db.purchases.find(p => p.id === id);
  if (!item) return res.status(404).json({ ok: false, error: 'not found' });
  item.status = status;
  res.json({ ok: true, item });
});

app.get('/api/classes', (req, res) => {
  res.json({ ok: true, items: v2db.classes });
});

app.post('/api/classes', requireAuth, (req, res) => {
  const name = String((req.body && req.body.name) || 'کلاس جدید').slice(0, 80);
  const teacher = String(req.auth.username || req.auth.sub).slice(0, 40);
  const item = { id: uid('cls'), name, teacher, members: [], ts: Date.now() };
  v2db.classes.push(item);
  res.json({ ok: true, item });
});

app.post('/api/classes/join', requireAuth, (req, res) => {
  const id = String((req.body && req.body.id) || '');
  const user = String(req.auth.username || req.auth.sub);
  const cls = v2db.classes.find(c => c.id === id);
  if (!cls) return res.status(404).json({ ok: false, error: 'class not found' });
  if (!cls.members.includes(user)) cls.members.push(user);
  res.json({ ok: true, item: cls });
});

app.post('/api/classes/delete', requireAdmin, (req, res) => {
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

app.post('/api/class-books', requireAuth, (req, res) => {
  const classId = String((req.body && req.body.classId) || '').slice(0, 80);
  const title = String((req.body && req.body.title) || 'کتاب').slice(0, 120);
  const cls = v2db.classes.find(c => c.id === classId);
  if (!cls) return res.status(404).json({ ok: false, error: 'کلاس پیدا نشد' });
  const actor = String(req.auth.username || req.auth.sub);
  const isAdmin = !!(req.auth.eitaaId && String(process.env.ADMIN_EITAA_IDS || '').split(',').map(x => x.trim()).includes(String(req.auth.eitaaId)));
  if (!isAdmin && String(cls.teacher) !== actor) return res.status(403).json({ ok: false, error: 'فقط سازنده کلاس یا مدیر می‌تواند کتاب اضافه کند' });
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

app.get('/api/grades', requireSelfOrAdmin, (req, res) => {
  const user = String(req.auth.username || req.auth.sub);
  const items = user ? v2db.grades.filter(g => g.user === user) : v2db.grades;
  res.json({ ok: true, items });
});

app.post('/api/grades', requireAdmin, (req, res) => {
  const user = String(req.auth.username || req.auth.sub);
  const subject = String((req.body && req.body.subject) || 'عمومی').slice(0, 60);
  const score = Number((req.body && req.body.score) || 0);
  const item = { id: uid('gr'), user, subject, score, ts: Date.now() };
  v2db.grades.push(item);
  res.json({ ok: true, item });
});

app.get('/api/contests', (req, res) => {
  res.json({ ok: true, items: v2db.contests });
});

app.post('/api/contests', requireAdmin, (req, res) => {
  const title = String((req.body && req.body.title) || 'مسابقه').slice(0, 100);
  const item = { id: uid('ct'), title, entries: [], ts: Date.now() };
  v2db.contests.push(item);
  res.json({ ok: true, item });
});

app.post('/api/contests/join', requireAuth, (req, res) => {
  const id = String((req.body && req.body.id) || '');
  const user = String(req.auth.username || req.auth.sub);
  const c = v2db.contests.find(x => x.id === id);
  if (!c) return res.status(404).json({ ok: false, error: 'not found' });
  if (!c.entries.includes(user)) c.entries.push(user);
  res.json({ ok: true, item: c });
});

app.get('/api/tickets', requireSelfOrAdmin, (req, res) => {
  const user = String(req.auth.username || req.auth.sub);
  const items = user ? v2db.tickets.filter(t => t.user === user) : v2db.tickets;
  res.json({ ok: true, items });
});

app.post('/api/tickets', requireAuth, (req, res) => {
  const user = String(req.auth.username || req.auth.sub);
  const text = String((req.body && req.body.text) || '').slice(0, 2000);
  if (!text.trim()) return res.status(400).json({ ok: false, error: 'text required' });
  const item = { id: uid('tk'), user, text, status: 'open', replies: [], ts: Date.now() };
  v2db.tickets.push(item);
  res.json({ ok: true, item });
});

app.post('/api/tickets/reply', requireAdmin, (req, res) => {
  const id = String((req.body && req.body.id) || '');
  const from = String((req.body && req.body.from) || 'user');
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

app.get('/api/bourse', requireAuth, (req, res) => {
  const account = getBourseAccount(req.auth.username || req.auth.sub);
  res.json({ ok: true, cash: account.cash, holdings: account.holdings, market: v2db.market });
});

app.get('/api/bourse/holdings', requireAuth, (req, res) => {
  const account = getBourseAccount(req.auth.username || req.auth.sub);
  res.json({ ok: true, holdings: account.holdings, cash: account.cash });
});

app.post('/api/bourse/grant', requireAdmin, (req, res) => {
  const amount = Number((req.body && req.body.amount) || 0);
  const target = String((req.body && req.body.user) || req.auth.username || req.auth.sub).slice(0, 64);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000000) return res.status(400).json({ ok: false, error: 'مبلغ نامعتبر است' });
  const account = getBourseAccount(target);
  account.cash += amount;
  res.json({ ok: true, user: target, cash: account.cash });
});

app.post('/api/bourse/teacher-grant', requireAdmin, (req, res) => {
  const amount = Number((req.body && req.body.amount) || 0);
  const user = String((req.body && req.body.user) || '').slice(0, 64);
  if (!user || !Number.isFinite(amount) || amount <= 0 || amount > 1000000000) return res.status(400).json({ ok: false, error: 'کاربر یا مبلغ نامعتبر است' });
  const account = getBourseAccount(user);
  account.cash += amount;
  v2db.notifications.push({ user, text: 'کمک‌هزینه معلم: ' + amount, ts: Date.now() });
  res.json({ ok: true, cash: account.cash });
});

app.post('/api/bourse/transfer', requireAuth, (req, res) => {
  const symbol = String((req.body && req.body.symbol) || 'm1');
  const qty = Number((req.body && req.body.qty) || 0);
  const side = String((req.body && req.body.side) || 'buy');
  const m = v2db.market.find(x => x.id === symbol);
  if (!m || !Number.isFinite(Number(m.price)) || Number(m.price) <= 0 || !Number.isInteger(qty) || qty <= 0 || qty > 1000000 || !['buy', 'sell'].includes(side)) return res.status(400).json({ ok: false, error: 'درخواست معامله نامعتبر است' });
  const account = getBourseAccount(req.auth.username || req.auth.sub);
  const cost = Number(m.price) * qty;
  if (!Number.isFinite(cost) || cost > 1000000000000) return res.status(400).json({ ok: false, error: 'مبلغ معامله نامعتبر است' });
  if (side === 'buy') {
    if (account.cash < cost) return res.status(400).json({ ok: false, error: 'موجودی کافی نیست' });
    account.cash -= cost;
    account.holdings[m.id] = (account.holdings[m.id] || 0) + qty;
  } else {
    const have = account.holdings[m.id] || 0;
    if (have < qty) return res.status(400).json({ ok: false, error: 'سهام کافی نیست' });
    account.holdings[m.id] = have - qty;
    account.cash += cost;
  }
  res.json({ ok: true, cash: account.cash, holdings: account.holdings });
});

app.get('/api/shop', (req, res) => {
  res.json({ ok: true, items: v2db.shop });
});

app.post('/api/shop/buy', requireAuth, (req, res) => {
  const id = String((req.body && req.body.id) || '');
  const user = String(req.auth.username || req.auth.sub);
  const item = v2db.shop.find(s => s.id === id);
  if (!item) return res.status(404).json({ ok: false, error: 'not found' });
  const account = getBourseAccount(user);
  if (!Number.isFinite(Number(item.price)) || Number(item.price) < 0 || account.cash < Number(item.price)) return res.status(400).json({ ok: false, error: 'موجودی کافی نیست' });
  account.cash -= Number(item.price);
  v2db.purchases.push({ id: uid('pur'), user, planId: item.id, name: item.name, price: item.price, status: 'paid', ts: Date.now() });
  res.json({ ok: true, cash: account.cash });
});

app.get('/api/notifications', requireAuth, (req, res) => {
  const user = String(req.auth.username || req.auth.sub);
  const items = v2db.notifications.filter(n => !n.user || n.user === user);
  res.json({ ok: true, items: items.slice(-50) });
});

app.post('/api/notifications', requireAuth, (req, res) => {
  const user = String(req.auth.username || req.auth.sub);
  const text = String((req.body && req.body.text) || '').slice(0, 500);
  const item = { id: uid('nt'), user, text, ts: Date.now() };
  v2db.notifications.push(item);
  res.json({ ok: true, item });
});

function socialUserExists(username) {
  const key = String(username || '').toLowerCase();
  return !!(key && (readUsersFile().some(u => u && String(u.username).toLowerCase() === key) ||
    (v2db.profiles && Object.keys(v2db.profiles).some(name => name.toLowerCase() === key))));
}

app.get('/api/social/profile/:username', (req, res) => {
  const username = String(req.params.username || '').trim().slice(0, 64);
  const stored = (v2db.profiles && v2db.profiles[username]) || {};
  const user = readUsersFile().find(u => u && String(u.username).toLowerCase() === username.toLowerCase()) || {};
  res.json({
    ok: true,
    profile: {
      username,
      displayName: String(stored.displayName || user.displayName || username).slice(0, 80),
      bio: String(stored.bio || '').slice(0, 280),
      avatarUrl: String(stored.avatarUrl || '').slice(0, 500),
      followers: v2db.follows.filter(x => x.following === username).length,
      following: v2db.follows.filter(x => x.follower === username).length
    }
  });
});

app.post('/api/social/profile', requireAuth, (req, res) => {
  const username = String(req.auth.username || req.auth.sub).slice(0, 64);
  const body = req.body || {};
  const current = (v2db.profiles[username] && typeof v2db.profiles[username] === 'object') ? v2db.profiles[username] : {};
  if (typeof body.displayName === 'string') current.displayName = body.displayName.trim().slice(0, 80);
  if (typeof body.bio === 'string') current.bio = body.bio.trim().slice(0, 280);
  if (typeof body.avatarUrl === 'string') {
    const avatar = body.avatarUrl.trim().slice(0, 500);
    if (avatar) {
      try { const parsed = new URL(avatar); if (!['https:', 'http:'].includes(parsed.protocol)) return res.status(400).json({ ok: false, error: 'آدرس تصویر پروفایل معتبر نیست' }); }
      catch (_) { return res.status(400).json({ ok: false, error: 'آدرس تصویر پروفایل معتبر نیست' }); }
    }
    current.avatarUrl = avatar;
  }
  current.updatedAt = Date.now();
  v2db.profiles[username] = current;
  res.json({ ok: true, profile: { username, ...current } });
});

app.post('/api/social/follow', requireAuth, (req, res) => {
  const follower = String(req.auth.username || req.auth.sub).slice(0, 64);
  if (!allowOtpAttempt(socialFollowLimiter, follower, 30, 60 * 1000)) return res.status(429).json({ ok: false, error: 'تعداد درخواست‌های دنبال‌کردن بیش از حد مجاز است' });
  const following = String((req.body && req.body.username) || '').trim().slice(0, 64);
  if (!following || !/^[\p{L}\p{N}_-]{2,64}$/u.test(following) || following.toLowerCase() === follower.toLowerCase()) return res.status(400).json({ ok: false, error: 'نام کاربری مقصد معتبر نیست' });
  if (!socialUserExists(following)) return res.status(404).json({ ok: false, error: 'کاربر پیدا نشد' });
  const index = v2db.follows.findIndex(x => x.follower === follower && x.following.toLowerCase() === following.toLowerCase());
  let isFollowing = true;
  if (index >= 0) { v2db.follows.splice(index, 1); isFollowing = false; }
  else v2db.follows.push({ follower, following, ts: Date.now() });
  res.json({ ok: true, following: isFollowing });
});

app.get('/api/social/followers/:username', (req, res) => {
  const username = String(req.params.username || '').slice(0, 64);
  res.json({ ok: true, users: v2db.follows.filter(x => x.following.toLowerCase() === username.toLowerCase()).map(x => x.follower).slice(-500) });
});

app.get('/api/social/following/:username', (req, res) => {
  const username = String(req.params.username || '').slice(0, 64);
  res.json({ ok: true, users: v2db.follows.filter(x => x.follower.toLowerCase() === username.toLowerCase()).map(x => x.following).slice(-500) });
});

app.post('/api/social/messages', requireAuth, (req, res) => {
  const from = String(req.auth.username || req.auth.sub).slice(0, 64);
  if (!allowOtpAttempt(socialDmLimiter, from, 20, 60 * 1000)) return res.status(429).json({ ok: false, error: 'تعداد پیام‌های خصوصی بیش از حد مجاز است' });
  const to = String((req.body && req.body.to) || '').trim().slice(0, 64);
  const message = String((req.body && req.body.text) || '').trim().slice(0, 2000);
  if (!to || to.toLowerCase() === from.toLowerCase() || !socialUserExists(to)) return res.status(404).json({ ok: false, error: 'گیرنده معتبر پیدا نشد' });
  if (!message) return res.status(400).json({ ok: false, error: 'متن پیام خالی است' });
  const item = { id: uid('dm'), from, to, text: message, ts: Date.now(), read: false };
  v2db.directMessages.push(item);
  v2db.directMessages = v2db.directMessages.slice(-5000);
  v2db.notifications.push({ id: uid('nt'), user: to, text: 'پیام خصوصی جدید از ' + from, ts: Date.now() });
  res.json({ ok: true, item: { id: item.id, from, to, text: item.text, ts: item.ts } });
});

app.get('/api/social/messages/:username', requireAuth, (req, res) => {
  const user = String(req.auth.username || req.auth.sub).slice(0, 64);
  const other = String(req.params.username || '').slice(0, 64);
  if (!socialUserExists(other)) return res.status(404).json({ ok: false, error: 'کاربر پیدا نشد' });
  const items = v2db.directMessages.filter(x =>
    (x.from === user && x.to.toLowerCase() === other.toLowerCase()) ||
    (x.to === user && x.from.toLowerCase() === other.toLowerCase())
  ).slice(-100);
  res.json({ ok: true, items });
});

app.get('/api/messages', (req, res) => {
  const room = normalizeRoomName(req.query.room || 'global');
  const items = v2db.messages.filter(m => m.room === room).slice(-100);
  res.json({ ok: true, items });
});

app.post('/api/messages', requireAuth, (req, res) => {
  const room = normalizeRoomName(req.body && req.body.room || 'global');
  const user = String(req.auth.username || req.auth.sub);
  const text = String((req.body && req.body.text) || '').slice(0, 1000);
  if (!text.trim()) return res.status(400).json({ ok: false, error: 'text required' });
  const item = { id: uid('msg'), room, user, text, ts: Date.now() };
  v2db.messages.push(item);
  v2db.messages = v2db.messages.slice(-1000);
  res.json({ ok: true, item });
});

app.post('/api/room/join', requireAuth, (req, res) => {
  const room = normalizeRoomName(req.body && req.body.room);
  const user = String(req.auth.username || req.auth.sub);
  if (!v2db.rooms[room]) v2db.rooms[room] = { users: {}, board: '', chat: [] };
  v2db.rooms[room].users[user] = Date.now();
  res.json({ ok: true, room, users: Object.keys(v2db.rooms[room].users) });
});

app.post('/api/room/heartbeat', requireAuth, (req, res) => {
  const room = normalizeRoomName(req.body && req.body.room);
  const user = String(req.auth.username || req.auth.sub);
  if (!v2db.rooms[room]) v2db.rooms[room] = { users: {}, board: '', chat: [] };
  v2db.rooms[room].users[user] = Date.now();
  const now = Date.now();
  Object.keys(v2db.rooms[room].users).forEach(u => {
    if (now - v2db.rooms[room].users[u] > 60000) delete v2db.rooms[room].users[u];
  });
  res.json({ ok: true, users: Object.keys(v2db.rooms[room].users) });
});

app.get('/api/room/board', requireAuth, (req, res) => {
  const room = normalizeRoomName(req.query.room);
  const user = String(req.auth.username || req.auth.sub);
  const r = v2db.rooms[room];
  if (!r || !r.users || !r.users[user]) return res.status(403).json({ ok: false, error: 'ابتدا باید عضو اتاق شوید' });
  res.json({ ok: true, board: r.board || '' });
});

app.post('/api/room/board', requireAuth, (req, res) => {
  const room = normalizeRoomName(req.body && req.body.room);
  const board = String((req.body && req.body.board) || '').slice(0, 20000);
  const user = String(req.auth.username || req.auth.sub);
  if (!v2db.rooms[room] || !v2db.rooms[room].users || !v2db.rooms[room].users[user]) return res.status(403).json({ ok: false, error: 'ابتدا باید عضو اتاق شوید' });
  v2db.rooms[room].board = board;
  res.json({ ok: true });
});

app.get('/api/room/chat', requireAuth, (req, res) => {
  const room = normalizeRoomName(req.query.room);
  const user = String(req.auth.username || req.auth.sub);
  const r = v2db.rooms[room];
  if (!r || !r.users || !r.users[user]) return res.status(403).json({ ok: false, error: 'ابتدا باید عضو اتاق شوید' });
  res.json({ ok: true, items: (r.chat || []).slice(-100) });
});

app.post('/api/room/chat', requireAuth, (req, res) => {
  const room = normalizeRoomName(req.body && req.body.room);
  const user = String(req.auth.username || req.auth.sub);
  const text = String((req.body && req.body.text) || '').slice(0, 1000);
  if (!text.trim()) return res.status(400).json({ ok: false, error: 'متن پیام خالی است' });
  if (!v2db.rooms[room] || !v2db.rooms[room].users || !v2db.rooms[room].users[user]) return res.status(403).json({ ok: false, error: 'ابتدا باید عضو اتاق شوید' });
  const item = { user, text, ts: Date.now() };
  v2db.rooms[room].chat.push(item);
  v2db.rooms[room].chat = v2db.rooms[room].chat.slice(-500);
  res.json({ ok: true, item });
});

app.get('/api/room/rtc', (req, res) => {
  // سیگنالینگ ساده (نه WebRTC کامل سرور)
  res.json({ ok: true, mode: 'mesh', iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], note: 'کلاینت باید WebRTC را مدیریت کند' });
});

app.get('/api/videos', (req, res) => {
  res.json({ ok: true, items: v2db.videos.filter(v => v && v.status !== 'pending-upload') });
});

app.post('/api/videos', requireAuth, (req, res) => {
  const title = String((req.body && req.body.title) || 'ویدیو').trim().slice(0, 120);
  const rawUrl = String((req.body && req.body.url) || '').trim().slice(0, 500);
  let url = '';
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (!['https:', 'http:'].includes(parsed.protocol)) return res.status(400).json({ ok: false, error: 'فقط لینک HTTP یا HTTPS مجاز است' });
      url = parsed.toString();
    } catch (_) {
      return res.status(400).json({ ok: false, error: 'لینک ویدئو معتبر نیست' });
    }
  }
  const owner = String(req.auth.username || req.auth.sub);
  const item = { id: uid('vid'), title, url, owner, status: 'published', ts: Date.now() };
  v2db.videos.push(item);
  v2db.videos = v2db.videos.slice(-500);
  res.json({ ok: true, item });
});

app.post('/api/videos/upload', requireAuth, async (req, res) => {
  try {
    if (!dbReady || !pgPool) return res.status(503).json({ ok: false, error: 'ذخیره‌سازی رسانه هنوز آماده نیست' });
    const body = req.body || {};
    const title = String(body.title || 'ویدئو').trim().slice(0, 120);
    const filename = path.basename(String(body.filename || 'video').replace(/[\\\\/\\\\]/g, '/')).split('').filter(ch => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127).join('').slice(0, 160) || 'video';
    const mimeType = String(body.mimeType || '').toLowerCase().split(';')[0].trim();
    if (!['video/mp4', 'video/webm', 'video/ogg'].includes(mimeType)) return res.status(415).json({ ok: false, error: 'فرمت مجاز: MP4، WebM یا OGG' });
    const owner = String(req.auth.username || req.auth.sub);
    const uploadIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    if (!allowOtpAttempt(videoUploadLimiter, owner, 10, 60 * 60 * 1000) || !allowOtpAttempt(videoUploadIpLimiter, uploadIp, 20, 60 * 60 * 1000)) return res.status(429).json({ ok: false, error: 'تعداد آپلود ویدئو بیش از حد مجاز است' });
    let encoded = String(body.dataBase64 || '');
    if (encoded.startsWith('data:')) encoded = encoded.slice(encoded.indexOf(',') + 1);
    if (!encoded || encoded.length > 14 * 1024 * 1024) return res.status(413).json({ ok: false, error: 'حجم فایل ویدئو بیش از حد مجاز است' });
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return res.status(400).json({ ok: false, error: 'داده فایل معتبر نیست' });
    const content = Buffer.from(encoded, 'base64');
    if (!content.length || content.length > 10 * 1024 * 1024) return res.status(413).json({ ok: false, error: 'حداکثر حجم ویدئو ۱۰ مگابایت است' });
    const validSignature = mimeType === 'video/mp4' ? content.length > 8 && content.toString('ascii', 4, 8) === 'ftyp' : mimeType === 'video/webm' ? content.subarray(0, 4).equals(Buffer.from([0x1A,0x45,0xDF,0xA3])) : content.toString('ascii', 0, 4) === 'OggS';
    if (!validSignature) return res.status(415).json({ ok: false, error: 'محتوای فایل با فرمت اعلام‌شده مطابقت ندارد' });
    const mediaId = uid('media');
    await pgPool.query(
      'INSERT INTO kavosh_media (id, owner, filename, mime_type, content, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
      [mediaId, owner, filename, mimeType, content, Date.now()]
    );
    const item = { id: uid('vid'), mediaId, title, url: '/api/videos/' + encodeURIComponent(mediaId) + '/stream', owner, status: 'published', ts: Date.now() };
    v2db.videos.push(item);
    v2db.videos = v2db.videos.slice(-500);
    res.json({ ok: true, item });
  } catch (error) {
    console.error('video upload failed:', error.message);
    res.status(500).json({ ok: false, error: 'ذخیره ویدئو ناموفق بود' });
  }
});

app.get('/api/videos/:id/stream', async (req, res) => {
  try {
    const id = String(req.params.id || '').slice(0, 100);
    const item = v2db.videos.find(v => v && v.mediaId === id && v.status === 'published');
    if (!item || !pgPool || !dbReady) return res.status(404).json({ ok: false, error: 'ویدئو پیدا نشد' });
    const result = await pgPool.query('SELECT filename, mime_type, content FROM kavosh_media WHERE id = $1', [id]);
    if (!result.rows.length) return res.status(404).json({ ok: false, error: 'فایل ویدئو پیدا نشد' });
    const media = result.rows[0];
    res.setHeader('Content-Type', media.mime_type);
    res.setHeader('Content-Length', media.content.length);
    res.setHeader('Content-Disposition', 'inline; filename="' + String(media.filename).replace(/["\\\\]/g, '') + '"');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(media.content);
  } catch (error) {
    console.error('video stream failed:', error.message);
    res.status(500).json({ ok: false, error: 'دریافت ویدئو ناموفق بود' });
  }
});

app.delete('/api/videos/:id', requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id || '').slice(0, 100);
    const item = v2db.videos.find(v => v && v.id === id);
    if (!item) return res.status(404).json({ ok: false, error: 'ویدئو پیدا نشد' });
    const owner = String(req.auth.username || req.auth.sub);
    const allow = String(process.env.ADMIN_EITAA_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
    const isAdmin = !!(req.auth.eitaaId && allow.includes(String(req.auth.eitaaId)));
    if (String(item.owner || '') !== owner && !isAdmin) return res.status(403).json({ ok: false, error: 'حذف این ویدئو مجاز نیست' });
    if (item.mediaId && pgPool && dbReady) await pgPool.query('DELETE FROM kavosh_media WHERE id = $1', [item.mediaId]);
    v2db.videos = v2db.videos.filter(v => v && v.id !== id);
    res.json({ ok: true, deleted: true });
  } catch (error) {
    console.error('video delete failed:', error.message);
    res.status(500).json({ ok: false, error: 'حذف ویدئو ناموفق بود' });
  }
});

app.get('/api/video', (req, res) => {
  const id = String(req.query.id || '');
  const item = v2db.videos.find(v => v.id === id);
  if (!item) return res.status(404).json({ ok: false, error: 'not found' });
  res.json({ ok: true, item });
});

app.get('/api/teacher/name', (req, res) => {
  res.json({ ok: true, name: v2db.teacherName });
});

app.post('/api/teacher/name', requireAdmin, (req, res) => {
  v2db.teacherName = String((req.body && req.body.name) || v2db.teacherName).slice(0, 60);
  res.json({ ok: true, name: v2db.teacherName });
});

app.get('/api/teacher-chat', requireAuth, (req, res) => {
  const username = String(req.auth.username || req.auth.sub);
  const items = isAdminSession(req.auth)
    ? v2db.teacherChat
    : v2db.teacherChat.filter(item => item && String(item.user) === username);
  res.json({ ok: true, items: items.slice(-100) });
});

app.post('/api/teacher-chat', requireAuth, (req, res) => {
  const user = String(req.auth.username || req.auth.sub);
  const text = String((req.body && req.body.text) || '').slice(0, 2000);
  if (!text.trim()) return res.status(400).json({ ok: false, error: 'text required' });
  const item = { id: uid('tc'), user, text, reply: 'یادداشت شد. معلم به‌زودی بررسی می‌کند.', ts: Date.now() };
  v2db.teacherChat.push(item);
  res.json({ ok: true, item });
});

app.get('/api/ktba/status', (req, res) => {
  res.json({ ok: true, ...v2db.ktba });
});

app.post('/api/ktba/attack', requireAdmin, (req, res) => {
  v2db.ktba.status = 'under_attack';
  v2db.ktba.hp = Math.max(0, (v2db.ktba.hp || 100) - 10);
  res.json({ ok: true, ...v2db.ktba });
});

app.post('/api/ktba/repair', requireAdmin, (req, res) => {
  v2db.ktba.status = 'idle';
  v2db.ktba.hp = 100;
  res.json({ ok: true, ...v2db.ktba });
});

app.post('/api/files/upload', requireAuth, async (req, res) => {
  try {
    if (!dbReady || !pgPool) return res.status(503).json({ ok: false, error: 'ذخیره‌سازی فایل هنوز آماده نیست' });
    const body = req.body || {};
    const name = path.basename(String(body.name || 'document.pdf').replace(/[\\\\/\\\\]/g, '/')).replace(/[\\x00-\\x1f\\x7f]/g, '').slice(0, 120) || 'document.pdf';
    const mimeType = String(body.mimeType || 'application/pdf').toLowerCase().split(';')[0].trim();
    if (mimeType !== 'application/pdf' || !name.toLowerCase().endsWith('.pdf')) return res.status(415).json({ ok: false, error: 'فقط فایل PDF مجاز است' });
    const owner = String(req.auth.username || req.auth.sub).slice(0, 64);
    const uploadIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    if (!allowOtpAttempt(fileUploadLimiter, owner, 15, 60 * 60 * 1000) || !allowOtpAttempt(fileUploadIpLimiter, uploadIp, 30, 60 * 60 * 1000)) return res.status(429).json({ ok: false, error: 'تعداد آپلود فایل بیش از حد مجاز است' });
    let encoded = String(body.dataBase64 || '');
    if (encoded.startsWith('data:')) encoded = encoded.slice(encoded.indexOf(',') + 1);
    if (!encoded || encoded.length > 8.5 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return res.status(413).json({ ok: false, error: 'فایل خالی، نامعتبر یا بزرگ‌تر از ۶ مگابایت است' });
    const content = Buffer.from(encoded, 'base64');
    if (!content.length || content.length > 6 * 1024 * 1024 || content.subarray(0, 5).toString('ascii') !== '%PDF-') return res.status(415).json({ ok: false, error: 'محتوای فایل PDF معتبر نیست یا حجم آن بیش از ۶ مگابایت است' });
    const id = uid('file');
    const mediaId = uid('media');
    await pgPool.query('INSERT INTO kavosh_media (id, owner, filename, mime_type, content, created_at) VALUES ($1,$2,$3,$4,$5,$6)', [mediaId, owner, name, mimeType, content, Date.now()]);
    const item = { id, mediaId, name, size: content.length, owner, ts: Date.now(), type: 'application/pdf' };
    v2db.files.push(item);
    res.json({ ok: true, item, downloadUrl: '/api/files/' + encodeURIComponent(id) + '/download' });
  } catch (error) {
    console.error('PDF upload failed:', error.message);
    res.status(500).json({ ok: false, error: 'ذخیره فایل PDF ناموفق بود' });
  }
});

app.delete('/api/files/:id', requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id || '').slice(0, 100);
    const item = v2db.files.find(file => file && file.id === id);
    if (!item) return res.status(404).json({ ok: false, error: 'فایل پیدا نشد' });
    const owner = String(req.auth.username || req.auth.sub);
    if (item.owner !== owner && !isAdminSession(req.auth)) return res.status(403).json({ ok: false, error: 'حذف این فایل مجاز نیست' });
    if (item.mediaId && pgPool && dbReady) await pgPool.query('DELETE FROM kavosh_media WHERE id = $1 AND owner = $2', [item.mediaId, item.owner]);
    v2db.files = v2db.files.filter(file => file && file.id !== id);
    res.json({ ok: true, deleted: true });
  } catch (error) {
    console.error('PDF delete failed:', error.message);
    res.status(500).json({ ok: false, error: 'حذف فایل ناموفق بود' });
  }
});

app.get('/api/files/:id/download', requireAuth, async (req, res) => {
  try {
    const item = v2db.files.find(f => f && f.id === String(req.params.id || '').slice(0, 100));
    if (!item || !item.mediaId) return res.status(404).json({ ok: false, error: 'فایل پیدا نشد' });
    const owner = String(req.auth.username || req.auth.sub);
    if (item.owner !== owner && !isAdminSession(req.auth)) return res.status(403).json({ ok: false, error: 'دسترسی به این فایل مجاز نیست' });
    const result = await pgPool.query('SELECT filename, mime_type, content FROM kavosh_media WHERE id = $1 AND owner = $2', [item.mediaId, item.owner]);
    if (!result.rows.length) return res.status(404).json({ ok: false, error: 'محتوای فایل پیدا نشد' });
    const media = result.rows[0];
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', media.content.length);
    res.setHeader('Content-Disposition', 'attachment; filename="document.pdf"');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(media.content);
  } catch (error) {
    console.error('PDF download failed:', error.message);
    res.status(500).json({ ok: false, error: 'دریافت فایل ناموفق بود' });
  }
});

app.get('/api/owner/requests/today', requireAdmin, (req, res) => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const items = v2db.purchases.filter(p => p.ts >= start.getTime());
  res.json({ ok: true, count: items.length, items });
});

app.get('/api/admin/summary', requireAdmin, (req, res) => {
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

app.get('/api/admin/providers', requireAdmin, (req, res) => {
  res.json({
    ok: true,
    providers: [
      { id: 'gemini', name: 'Google Gemini', configured: !!process.env.GEMINI_API_KEY },
      { id: 'groq', name: 'Groq', configured: !!process.env.GROQ_API_KEY },
      { id: 'horde', name: 'AI Horde', configured: !!process.env.AI_HORDE_API_KEY }
    ]
  });
});

app.get('/api/admin/llm-config', requireAdmin, (req, res) => {
  res.json({
    ok: true,
    defaultModel: process.env.DEFAULT_CHAT_MODEL || 'gemini-2.0-flash',
    imageProvider: 'horde-first'
  });
});

app.post('/api/admin/test-connection', requireAdmin, async (req, res) => {
  const provider = String((req.body && req.body.provider) || 'gemini').toLowerCase();
  const checks = {
    gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/models?key=' + encodeURIComponent(process.env.GEMINI_API_KEY || ''), headers: {} , configured: !!process.env.GEMINI_API_KEY },
    groq: { url: 'https://api.groq.com/openai/v1/models', headers: { Authorization: 'Bearer ' + (process.env.GROQ_API_KEY || '') }, configured: !!process.env.GROQ_API_KEY },
    horde: { url: 'https://aihorde.net/api/v2/status', headers: { apikey: process.env.AI_HORDE_API_KEY || process.env.HORDE_API_KEY || '0000000000' }, configured: !!(process.env.AI_HORDE_API_KEY || process.env.HORDE_API_KEY) },
    hf: { url: 'https://huggingface.co/api/whoami-v2', headers: { Authorization: 'Bearer ' + (process.env.HF_TOKEN || process.env.HF_API_TOKEN || '') }, configured: !!(process.env.HF_TOKEN || process.env.HF_API_TOKEN) }
  };
  const check = checks[provider];
  if (!check) return res.status(400).json({ ok: false, provider, status: 'unsupported_provider' });
  if (!check.configured) return res.status(503).json({ ok: false, provider, configured: false, status: 'not_configured' });
  try {
    const response = await fetch(check.url, { method: 'GET', headers: check.headers, signal: AbortSignal.timeout(12000) });
    return res.status(response.ok ? 200 : 502).json({
      ok: response.ok, provider, configured: true,
      status: response.ok ? 'reachable' : 'provider_rejected_request',
      providerStatus: response.status, ts: Date.now()
    });
  } catch (error) {
    return res.status(502).json({ ok: false, provider, configured: true, status: 'unreachable', error: error.name === 'TimeoutError' ? 'timeout' : 'connection_failed', ts: Date.now() });
  }
});

app.get('/api/admin/csrf', requireAdmin, (req, res) => {
  res.json({ ok: true, token: uid('csrf') });
});




// PostgreSQL-backed durable state for prototype modules, memory and knowledge.
async function persistAppState() {
  if (!pgPool || !dbReady) return;
  const snapshot = {
    v2db,
    memory: Array.from(memoryStore.entries()),
    knowledge: knowledgeStore,
    users: readUsersFile(),
    receipts: readReceiptsFile(),
    activations: readActivations(),
    settings: readSettings(),
    pendingPayments: Array.from(pendingPayments.entries()),
    imageJobs: Array.from(imageJobs.entries()),
    quotaUsage: Array.from(quotaUsage.entries()),
    chats: (() => {
      const out = {};
      try {
        if (fs.existsSync(CHATS_DIR)) {
          for (const name of fs.readdirSync(CHATS_DIR)) {
            if (name.endsWith('.json')) {
              try { out[name] = JSON.parse(fs.readFileSync(path.join(CHATS_DIR, name), 'utf8')); } catch (_) {}
            }
          }
        }
      } catch (_) {}
      return out;
    })()
  };
  await pgPool.query(
    `INSERT INTO kavosh_app_state (state_key, state_value, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (state_key) DO UPDATE SET state_value = EXCLUDED.state_value, updated_at = NOW()`,
    ['main', JSON.stringify(snapshot)]
  );
}

async function initializePostgres() {
  if (!pgPool) {
    console.warn('DATABASE_URL is not configured; PostgreSQL persistence is disabled.');
    return;
  }
  await pgPool.query(`CREATE TABLE IF NOT EXISTS kavosh_app_state (
    state_key TEXT PRIMARY KEY,
    state_value JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pgPool.query(`CREATE TABLE IF NOT EXISTS kavosh_media (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    content BYTEA NOT NULL,
    created_at BIGINT NOT NULL
  )`);
  await pgPool.query('CREATE INDEX IF NOT EXISTS kavosh_media_owner_idx ON kavosh_media(owner)');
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
    if (Array.isArray(saved.users)) writeUsersFile(saved.users);
    if (Array.isArray(saved.receipts)) writeReceiptsFile(saved.receipts);
    if (saved.activations && typeof saved.activations === 'object') writeActivations(saved.activations);
    if (saved.settings && typeof saved.settings === 'object') writeSettings(saved.settings);
    if (Array.isArray(saved.pendingPayments)) {
      pendingPayments.clear();
      for (const entry of saved.pendingPayments) if (Array.isArray(entry) && entry.length === 2) pendingPayments.set(entry[0], entry[1]);
    }
    if (Array.isArray(saved.imageJobs)) {
      imageJobs.clear();
      for (const entry of saved.imageJobs) if (Array.isArray(entry) && entry.length === 2 && entry[1] && entry[1].owner && entry[1].hordeId) imageJobs.set(entry[0], entry[1]);
    }
    if (Array.isArray(saved.quotaUsage)) {
      quotaUsage.clear();
      for (const entry of saved.quotaUsage) if (Array.isArray(entry) && entry.length === 2 && entry[1] && typeof entry[1] === 'object') quotaUsage.set(entry[0], entry[1]);
    }
    if (saved.chats && typeof saved.chats === 'object') {
      if (!fs.existsSync(CHATS_DIR)) fs.mkdirSync(CHATS_DIR, { recursive: true });
      for (const [name, chats] of Object.entries(saved.chats)) {
        if (/^[a-zA-Z0-9_\-\u0600-\u06FF]+\.json$/.test(name) && Array.isArray(chats)) {
          fs.writeFileSync(path.join(CHATS_DIR, name), JSON.stringify(chats), 'utf8');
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

// Readiness is distinct from liveness: Render should only route production traffic
// after required session signing and durable storage are available.
app.get('/api/ready', async (req, res) => {
  const checks = {
    sessionSecret: !!sessionSecret(),
    databaseConfigured: !!pgPool,
    databaseConnected: false,
    persistenceReady: !!dbReady
  };
  if (pgPool) {
    try {
      await pgPool.query('SELECT 1');
      checks.databaseConnected = true;
    } catch (_) {}
  }
  const ready = checks.sessionSecret && checks.databaseConfigured &&
    checks.databaseConnected && checks.persistenceReady;
  res.status(ready ? 200 : 503).json({
    ok: ready,
    status: ready ? 'ready' : 'not_ready',
    checks
  });
});

app.get('/api/db-status', async (req, res) => {
  if (!pgPool) return res.status(503).json({ ok: false, configured: false, connected: false });
  try {
    await pgPool.query('SELECT 1');
    return res.json({ ok: true, configured: true, connected: true, persistence: dbReady });
  } catch (e) {
    return res.status(503).json({ ok: false, configured: true, connected: false, error: 'database connection failed' });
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

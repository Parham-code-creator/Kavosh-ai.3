require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch (e) { console.warn('nodemailer not installed — email OTP disabled until npm install'); }
const app = express();

app.use(cors());
app.use(express.json({ limit: '25mb' }));

// ذخیره موقت کدهای OTP در حافظه سرور (کلید = ایمیل)
const otpStore = new Map(); // email -> { code, expires }
const imageJobs = new Map(); // jobId -> { status, url, error, hordeId, createdAt }

function generateOtp() {
  return String(Math.floor(100000 + Math.random() * 900000));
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
  try {
    const rawPhone = req.body.phone || '';
    const rawEmail = req.body.email || '';
    const asPhone = isValidPhone(rawPhone) ? normalizePhone(rawPhone) : (isValidPhone(rawEmail) ? normalizePhone(rawEmail) : '');
    const asEmail = isValidEmail(rawEmail) ? normalizeEmail(rawEmail) : (isValidEmail(rawPhone) ? normalizeEmail(rawPhone) : '');

    if (!asPhone && !asEmail) {
      return res.status(400).json({ error: 'شماره موبایل یا ایمیل نامعتبر است' });
    }

    const key = asPhone || asEmail;
    const code = generateOtp();
    otpStore.set(key, { code, expires: Date.now() + 3 * 60 * 1000 });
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
    if (expose) console.log(`[OTP DEV LOG ONLY] ${key} => ${code}`);

    return res.json({
      ok: true,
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
    if (Date.now() > row.expires) {
      otpStore.delete(key);
      return res.status(400).json({ error: 'کد منقضی شده است (اعتبار ۳ دقیقه). دوباره ارسال کنید' });
    }
    if (row.code !== code) {
      return res.status(400).json({ error: 'کد تأیید نادرست است' });
    }

    otpStore.delete(key);
    return res.json({ ok: true, verified: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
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
    gemini: !!(process.env.GEMINI_API_KEY && String(process.env.GEMINI_API_KEY).length > 10),
    horde: !!(process.env.AI_HORDE_API_KEY && String(process.env.AI_HORDE_API_KEY).length > 5 && process.env.AI_HORDE_API_KEY !== '0000000000'),
    hf: !!(process.env.HF_TOKEN && String(process.env.HF_TOKEN).length > 5)
  });
});

app.post('/api/groq', async (req, res) => {
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: { message: 'GEMINI_API_KEY is not set on the server' } });
    }

    const messages = req.body.messages || [];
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

    return res.status(503).json({
      error: { message: lastError?.message || 'All Gemini models unavailable' }
    });
  } catch (error) {
    res.status(500).json({ error: { message: error.message || 'Proxy error' } });
  }
});


// ==================== درگاه SEP (پرداخت الکترونیک سامان) ====================
const SEP_TOKEN_URL = process.env.SEP_TOKEN_URL || 'https://sep.shaparak.ir/onlinepg/onlinepg';
const SEP_PAYMENT_URL = process.env.SEP_PAYMENT_URL || 'https://sep.shaparak.ir/OnlinePG/OnlinePG';
const SEP_VERIFY_URL = process.env.SEP_VERIFY_URL || 'https://sep.shaparak.ir/verifyTxnRandomSessionkey/ipg/VerifyTransaction';
const pendingPayments = new Map(); // resNum -> payment meta

function getPublicBaseUrl(req) {
  const envBase = process.env.PUBLIC_BASE_URL || process.env.SITE_URL;
  if (envBase) return envBase.replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').toString().split(',')[0];
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

app.post('/api/payment/sep/create', async (req, res) => {
  try {
    const terminalId = process.env.SEP_TERMINAL_ID || process.env.SEP_TERMINAL || '';
    if (!terminalId) {
      return res.status(500).json({ error: 'SEP_TERMINAL_ID در سرور تنظیم نشده است' });
    }

    const { amountToman, planName, username, months, cellNumber } = req.body || {};
    const amount = Math.round(Number(amountToman) || 0);
    if (!amount || amount < 1000) {
      return res.status(400).json({ error: 'مبلغ نامعتبر است (حداقل ۱۰۰۰ تومان)' });
    }
    if (!username || !planName) {
      return res.status(400).json({ error: 'username و planName الزامی است' });
    }

    // مبلغ درگاه سپ معمولاً به ریال است
    const amountRial = amount * 10;
    const resNum = 'KAV' + Date.now() + Math.floor(Math.random() * 900 + 100);
    const redirectUrl = getPublicBaseUrl(req) + '/api/payment/sep/callback';

    const tokenBody = {
      action: 'Token',
      TerminalId: terminalId,
      Amount: amountRial,
      ResNum: resNum,
      RedirectUrl: redirectUrl,
      CellNumber: (cellNumber || '').replace(/^0/, '') || undefined
    };

    const tokenRes = await fetch(SEP_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(tokenBody)
    });
    const tokenData = await tokenRes.json().catch(() => ({}));
    // پاسخ موفق معمولاً status=1 و token
    const token = tokenData.token || tokenData.Token;
    const status = tokenData.status != null ? Number(tokenData.status) : Number(tokenData.Status);
    if (!token || (status !== 1 && status !== 0 && !tokenData.token)) {
      // بعضی نسخه‌ها فقط token برمی‌گردانند
      if (!token) {
        return res.status(502).json({
          error: 'دریافت توکن سپ ناموفق',
          detail: tokenData.errorDesc || tokenData.errorCode || tokenData
        });
      }
    }

    pendingPayments.set(resNum, {
      username,
      planName,
      months: Number(months) || 1,
      amountToman: amount,
      amountRial,
      createdAt: Date.now(),
      status: 'pending'
    });

    // فرم HTML برای هدایت کاربر (POST با فیلد Token)
    return res.json({
      ok: true,
      token,
      resNum,
      paymentUrl: SEP_PAYMENT_URL,
      amountToman: amount
    });
  } catch (e) {
    console.error('SEP create error', e);
    res.status(500).json({ error: e.message });
  }
});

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
    const refNum = body.RefNum || body.refNum || '';
    const resNum = body.ResNum || body.resNum || '';
    const meta = pendingPayments.get(resNum) || null;

    const okState = state === 'ok' || status === '0' || status === '00' || String(body.State) === 'OK';
    let verified = false;
    let verifyData = null;

    if (okState && refNum) {
      try {
        verifyData = await sepVerify(refNum);
        // ResultCode === 0 موفق؛ یا Success true
        const rc = verifyData.ResultCode != null ? Number(verifyData.ResultCode) : null;
        if (rc === 0 || verifyData.Success === true || verifyData.success === true) {
          verified = true;
        }
        // بعضی پاسخ‌ها مبلغ را برمی‌گردانند (مثبت = موفق در SOAP قدیمی)
        if (!verified && typeof verifyData === 'number' && verifyData > 0) verified = true;
        if (!verified && verifyData.TransactionDetail && Number(verifyData.TransactionDetail.OrginalAmount || verifyData.TransactionDetail.OriginalAmount) > 0) {
          verified = true;
        }
      } catch (e) {
        console.error('SEP verify error', e);
      }
    }

    if (meta) {
      meta.status = verified ? 'paid' : 'failed';
      meta.refNum = refNum;
      meta.verifyData = verifyData;
      pendingPayments.set(resNum, meta);
    }

    // صفحه نتیجه ساده + هدایت به سایت
    const site = (process.env.PUBLIC_BASE_URL || 'https://kavosh-ai-3.ir').replace(/\/$/, '');
    if (verified && meta) {
      const q = new URLSearchParams({
        pay: 'ok',
        plan: meta.planName,
        months: String(meta.months),
        user: meta.username,
        resNum
      });
      return res.redirect(302, site + '/?payment=success&' + q.toString());
    }
    return res.redirect(302, site + '/?payment=failed&resNum=' + encodeURIComponent(resNum || ''));
  } catch (e) {
    console.error('SEP callback', e);
    res.status(500).send('callback error');
  }
});

app.get('/api/payment/sep/status', (req, res) => {
  const resNum = String(req.query.resNum || '');
  const meta = pendingPayments.get(resNum);
  if (!meta) return res.json({ ok: false, status: 'not_found' });
  res.json({
    ok: true,
    status: meta.status,
    planName: meta.planName,
    months: meta.months,
    username: meta.username,
    amountToman: meta.amountToman
  });
});

app.post('/api/image', async (req, res) => {
  try {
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

    if ((!hordeKey || hordeKey === '0000000000') && !hfToken && !geminiKey) {
      return res.status(500).json({ error: 'هیچ کلید تصویرسازی تنظیم نشده', hint: 'AI_HORDE_API_KEY یا HF_TOKEN' });
    }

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
          // jobId = خود id هورد — بدون حافظه سرور (Render اینستنس عوض می‌کند)
          return res.json({
            status: 'pending',
            jobId: 'horde_' + submitData.id,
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

    return res.status(500).json({
      error: 'ساخت تصویر ناموفق بود',
      details: errors.slice(0, 8).join(' | ')
    });
  } catch (err) {
    console.error('image api', err);
    return res.status(500).json({ error: err.message || 'Image generation failed' });
  }
});

app.get('/api/image/job/:id', async (req, res) => {
  try {
    const id = String(req.params.id || '');
    const hordeKey = process.env.AI_HORDE_API_KEY || process.env.HORDE_API_KEY || '';
    const withTimeout = (ms) =>
      (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(ms) : undefined;

    // فرمت جدید: horde_<id>
    let hordeId = null;
    if (id.startsWith('horde_')) {
      hordeId = id.slice(6);
    } else if (global.__imageJobs && global.__imageJobs.has(id)) {
      // سازگاری با jobهای قدیمی در حافظه
      const job = global.__imageJobs.get(id);
      if (job && job.hordeId) hordeId = job.hordeId;
    }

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


app.post('/api/eitaa', async (req, res) => {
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

app.post('/api/settings', (req, res) => {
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

app.get('/api/receipts-sync', (req, res) => {
  try {
    res.json({ receipts: readReceiptsFile() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/receipts-sync', (req, res) => {
  try {
    const body = req.body || {};
    // جایگزینی کامل لیست یا یک رسید
    if (Array.isArray(body.receipts)) {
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


app.get('/api/users-sync', (req, res) => {
  res.json({ users: readUsersFile() });
});

app.post('/api/users-sync', (req, res) => {
  try {
    const user = req.body && req.body.user;
    if (!user || !user.username) return res.status(400).json({ error: 'user required' });
    let users = readUsersFile();
    let idx = users.findIndex(u => u.username === user.username);
    if (idx < 0 && user.eitaaId) {
      idx = users.findIndex(u => u.eitaaId && String(u.eitaaId) === String(user.eitaaId));
    }
    if (user.deleted) {
      users = users.filter(u => u.username !== user.username);
      writeUsersFile(users);
      return res.json({ ok: true, deleted: true });
    }
    if (idx >= 0) {
      users[idx] = { ...users[idx], ...user };
      // حفظ اشتراک اگر در پatch نیامده
      if (user.tier) users[idx].tier = user.tier;
      if (user.plan) users[idx].plan = user.plan;
      if (user.planExpires) users[idx].planExpires = user.planExpires;
    } else {
      users.push(user);
    }
    writeUsersFile(users);
    console.log('[users-sync] saved', user.username, 'tier=', user.tier, 'expires=', user.planExpires);
    res.json({ ok: true, username: user.username, tier: user.tier || null, planExpires: user.planExpires || null });
  } catch (e) {
    res.status(500).json({ error: e.message });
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

app.post('/api/activate-subscription', (req, res) => {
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

app.get('/api/user-plan', (req, res) => {
  try {
    const username = String(req.query.username || '').trim();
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


app.get('/api/user-chats', (req, res) => {
  try {
    const username = String(req.query.username || '').replace(/[^a-zA-Z0-9_\-\u0600-\u06FF]/g, '');
    if (!username) return res.status(400).json({ error: 'username required' });
    const file = path.join(CHATS_DIR, username + '.json');
    if (!fs.existsSync(file)) return res.json({ chats: [] });
    const chats = JSON.parse(fs.readFileSync(file, 'utf8'));
    res.json({ chats: Array.isArray(chats) ? chats : [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/user-chats', (req, res) => {
  try {
    const username = String((req.body && req.body.username) || '').replace(/[^a-zA-Z0-9_\-\u0600-\u06FF]/g, '');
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

  if (calc1 !== parsed.hash && calc2 !== parsed.hash) {
    return { ok: false, error: 'invalid hash', user: parsed.user, soft: true, authDate: parsed.authDate, deviceId: parsed.deviceId };
  }
  if (parsed.authDate && (Date.now() / 1000 - parsed.authDate) > 86400 * 7) {
    return { ok: false, error: 'auth_date expired', user: parsed.user, soft: true, authDate: parsed.authDate, deviceId: parsed.deviceId };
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

app.post('/api/eitaa-auth', (req, res) => {
  try {
    const initData = req.body && (req.body.initData || req.body.init_data);
    const botToken = process.env.EITAA_BOT_TOKEN || process.env.EITAA_TOKEN || '';
    if (!initData) {
      return res.status(400).json({ error: 'initData required', ok: false });
    }
    const result = validateEitaaInitData(String(initData), botToken);
    const u = result.user || {};
    if (!u.id) {
      return res.status(401).json({ ok: false, error: result.error || 'user id missing' });
    }
    // حتی اگر hash کامل تأیید نشد، برای ورود یکپارچه کاربر پذیرفته می‌شود
    return res.json({
      ok: true,
      verified: !!result.ok,
      warning: result.ok ? null : (result.error || null),
      user: buildEitaaUserPayload(u, result.deviceId)
    });
  } catch (e) {
    console.error('eitaa-auth', e);
    res.status(500).json({ ok: false, error: e.message });
  }
});


const ROOT = __dirname;
const INDEX_HTML = path.join(ROOT, 'index.html');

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
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
  console.log('ROOT:', ROOT);
  console.log('index.html exists:', fs.existsSync(INDEX_HTML));
});

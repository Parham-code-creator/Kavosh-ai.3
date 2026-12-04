require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const app = express();

app.use(cors());
app.use(express.json({ limit: '10mb' }));

// ذخیره موقت کدهای OTP در حافظه سرور
const otpStore = new Map(); // phone -> { code, expires }

function generateOtp() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

// ==================== ارسال کد تأیید پیامکی ====================
app.post('/api/send-otp', async (req, res) => {
  try {
    const phone = String(req.body.phone || '').trim();
    if (!/^09[0-9]{9}$/.test(phone)) {
      return res.status(400).json({ error: 'شماره موبایل نامعتبر است' });
    }

    const code = generateOtp();
    otpStore.set(phone, { code, expires: Date.now() + 5 * 60 * 1000 });

    // sms.ir — پارامتر قالب معمولاً code است (نه CODE)
    const apiKey = process.env.SMSIR_API_KEY || process.env.SMS_API_KEY;
    const templateId = Number(process.env.SMSIR_TEMPLATE_ID || process.env.SMS_TEMPLATE_ID || 0);
    const paramName = process.env.SMSIR_PARAM_NAME || 'code';
    const expose = process.env.OTP_EXPOSE_CODE === 'true';

    let smsOk = false;
    let smsError = null;

    if (apiKey && templateId) {
      try {
        const smsRes = await fetch('https://api.sms.ir/v1/send/verify', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'x-api-key': apiKey
          },
          body: JSON.stringify({
            mobile: phone,
            templateId: templateId,
            parameters: [
              { name: paramName, value: String(code) }
            ]
          })
        });
        const smsData = await smsRes.json().catch(() => ({}));
        console.log('sms.ir response:', JSON.stringify(smsData));
        if (smsData.status === 1) {
          smsOk = true;
        } else {
          smsError = (smsData.message || smsData.Message || JSON.stringify(smsData)).toString();
          console.error('SMS.ir error:', smsError);
        }
      } catch (e) {
        smsError = e.message || String(e);
        console.error('SMS send failed:', smsError);
      }
    } else {
      smsError = 'SMSIR_API_KEY یا SMSIR_TEMPLATE_ID تنظیم نشده';
      console.log(`[OTP DEV] ${phone} => ${code} (${smsError})`);
    }

    // حتی اگر SMS خطا داد، کد در حافظه هست (برای تست با OTP_EXPOSE_CODE)
    return res.json({
      ok: true,
      message: smsOk ? 'کد تأیید ارسال شد' : ('ارسال پیامک ناموفق: ' + (smsError || 'unknown')),
      smsOk,
      ...(expose || !smsOk ? { devCode: code } : {})
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== بررسی کد تأیید ====================
app.post('/api/verify-otp', async (req, res) => {
  try {
    const phone = String(req.body.phone || '').trim();
    const code = String(req.body.code || '').trim();
    const row = otpStore.get(phone);

    if (!row) {
      return res.status(400).json({ error: 'کدی برای این شماره درخواست نشده است' });
    }
    if (Date.now() > row.expires) {
      otpStore.delete(phone);
      return res.status(400).json({ error: 'کد منقضی شده است. دوباره ارسال کنید' });
    }
    if (row.code !== code) {
      return res.status(400).json({ error: 'کد تأیید نادرست است' });
    }

    otpStore.delete(phone);
    return res.json({ ok: true, verified: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen',
  'gemini-flash-latest',
  'gemini-3.8-flash',
  'gemini-3.6-flash'
];

app.post('/api/groq', async (req, res) => {
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: { message: 'GEMINI_API_KEY is not set on the server' } });
    }

    const messages = req.body.messages || [];
    const contents = [];
    let systemText = '';

    for (const m of messages) {
      if (m.role === 'system') systemText += (m.content || '') + '\n';
      else if (m.role === 'user') contents.push({ role: 'user', parts: [{ text: m.content }] });
      else if (m.role === 'assistant') contents.push({ role: 'model', parts: [{ text: m.content }] });
    }

    if (systemText && contents.length && contents[0].role === 'user') {
      contents[0].parts[0].text = systemText.trim() + '\n\n' + contents[0].parts[0].text;
    }

    const body = {
      contents: contents.length ? contents : [{ role: 'user', parts: [{ text: 'سلام' }] }],
      generationConfig: {
        temperature: req.body.temperature || 0.7,
        maxOutputTokens: req.body.max_tokens || 2048
      }
    };

    // اگر کلاینت مدل خاصی فرستاد، اول همان را امتحان کن
    const requested = (req.body.model || '').trim();
    const modelsToTry = [];
    if (requested && requested !== 'auto') modelsToTry.push(requested);
    for (const m of GEMINI_MODELS) {
      if (!modelsToTry.includes(m)) modelsToTry.push(m);
    }

    let lastError = null;
    for (const model of modelsToTry) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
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

app.post('/api/image', async (req, res) => {
  try {
    const { prompt, width, height } = req.body || {};
    if (!prompt) return res.status(400).json({ error: 'prompt is required' });

    let cleanPrompt = String(prompt).replace(/\s+/g, ' ').trim().slice(0, 600);
    if (!cleanPrompt) return res.status(400).json({ error: 'empty prompt' });

    const errors = [];
    const w = 512;
    const h = 512;

    // ========== 1) AI Horde — رایگان (بدون کارت) ==========
    // https://stablehorde.net — کلید ناشناس 0000000000 یا کلید ثبت‌نام رایگان
    try {
      const hordeKey = process.env.AI_HORDE_API_KEY || '0000000000';
      const submitRes = await fetch('https://stablehorde.net/api/v2/generate/async', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: hordeKey,
          'Client-Agent': 'KavoshAI3:1.0:kavosh-ai-3.ir'
        },
        body: JSON.stringify({
          prompt: cleanPrompt,
          params: {
            width: w,
            height: h,
            steps: 25,
            cfg_scale: 7,
            n: 1,
            sampler_name: 'k_euler'
          },
          nsfw: false,
          censor_nsfw: true,
          models: ['stable_diffusion'],
          r2: true
        })
      });
      const submitData = await submitRes.json().catch(() => ({}));
      if (!submitRes.ok || !submitData.id) {
        errors.push('AIHorde submit: ' + JSON.stringify(submitData).slice(0, 180));
      } else {
        const id = submitData.id;
        let imageUrl = null;
        // حداکثر ~90 ثانیه polling
        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, 3000));
          const stRes = await fetch(`https://stablehorde.net/api/v2/generate/check/${id}`, {
            headers: { apikey: hordeKey, 'Client-Agent': 'KavoshAI3:1.0:kavosh-ai-3.ir' }
          });
          const st = await stRes.json().catch(() => ({}));
          if (st.done === 1 || st.done === true) {
            const st2 = await fetch(`https://stablehorde.net/api/v2/generate/status/${id}`, {
              headers: { apikey: hordeKey, 'Client-Agent': 'KavoshAI3:1.0:kavosh-ai-3.ir' }
            });
            const final = await st2.json().catch(() => ({}));
            const gen = (final.generations && final.generations[0]) || null;
            if (gen && gen.img) {
              // R2 = لینک مستقیم؛ در غیر این صورت base64
              if (String(gen.img).startsWith('http')) {
                imageUrl = gen.img;
              } else {
                imageUrl = `data:image/webp;base64,${gen.img}`;
              }
            }
            break;
          }
          if (st.faulted) {
            errors.push('AIHorde faulted');
            break;
          }
        }
        if (imageUrl) {
          return res.json({ url: imageUrl, provider: 'ai-horde', prompt: cleanPrompt });
        }
        if (!errors.find(e => String(e).includes('AIHorde'))) {
          errors.push('AIHorde: timeout or empty result');
        }
      }
    } catch (e) {
      errors.push('AIHorde: ' + (e.message || e));
    }

    // ========== 2) Gemini (سقف رایگان Google AI Studio) ==========
    const geminiKey = process.env.GEMINI_API_KEY;
    if (geminiKey) {
      const imageModels = [
        'gemini-2.5-flash-image',
        'gemini-2.0-flash-preview-image-generation'
      ];
      for (const model of imageModels) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: `Generate a high-quality image: ${cleanPrompt}` }] }],
              generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
            })
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) {
            errors.push(`${model}: ${(data.error && data.error.message) || response.status}`);
            continue;
          }
          const parts = data.candidates?.[0]?.content?.parts || [];
          for (const part of parts) {
            const inline = part.inlineData || part.inline_data;
            if (inline && inline.data) {
              const mime = inline.mimeType || inline.mime_type || 'image/png';
              return res.json({
                url: `data:${mime};base64,${inline.data}`,
                provider: model,
                prompt: cleanPrompt
              });
            }
          }
          errors.push(`${model}: no image`);
        } catch (e) {
          errors.push(`${model}: ${e.message || e}`);
        }
      }
    }

    // ========== 3) Hugging Face (توکن رایگان) ==========
    const hfToken = process.env.HF_TOKEN;
    if (hfToken) {
      try {
        const response = await fetch('https://api-inference.huggingface.co/models/black-forest-labs/FLUX.1-schnell', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${hfToken}`,
            'Content-Type': 'application/json',
            Accept: 'image/png'
          },
          body: JSON.stringify({ inputs: cleanPrompt })
        });
        if (response.ok) {
          const ct = (response.headers.get('content-type') || '').toLowerCase();
          if (!ct.includes('application/json')) {
            const buffer = Buffer.from(await response.arrayBuffer());
            if (buffer.byteLength > 2000) {
              return res.json({
                url: `data:image/png;base64,${buffer.toString('base64')}`,
                provider: 'hf:FLUX.1-schnell',
                prompt: cleanPrompt
              });
            }
          } else {
            errors.push('HF: ' + (await response.text()).slice(0, 120));
          }
        } else {
          errors.push('HF: ' + (await response.text()).slice(0, 120));
        }
      } catch (e) {
        errors.push('HF: ' + (e.message || e));
      }
    }

    return res.status(500).json({
      error: 'Image provider unreachable: ' + errors.join(' | '),
      hint: 'سرویس رایگان AI Horde شلوغ است؛ چند دقیقه بعد دوباره تلاش کنید یا GEMINI_API_KEY بگذارید.'
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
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
const CHATS_DIR = path.join(__dirname, 'kavosh-chats');
try { if (!fs.existsSync(CHATS_DIR)) fs.mkdirSync(CHATS_DIR, { recursive: true }); } catch(e) {}

function readUsersFile() {
  try {
    if (fs.existsSync(USERS_PATH)) return JSON.parse(fs.readFileSync(USERS_PATH, 'utf8'));
  } catch (e) {}
  return [];
}
function writeUsersFile(users) {
  fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2), 'utf8');
}

app.get('/api/users-sync', (req, res) => {
  res.json({ users: readUsersFile() });
});

app.post('/api/users-sync', (req, res) => {
  try {
    const user = req.body && req.body.user;
    if (!user || !user.username) return res.status(400).json({ error: 'user required' });
    let users = readUsersFile();
    const idx = users.findIndex(u => u.username === user.username);
    if (idx >= 0) users[idx] = { ...users[idx], ...user };
    else users.push(user);
    writeUsersFile(users);
    res.json({ ok: true });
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
function validateEitaaInitData(initData, botToken) {
  if (!initData || !botToken) return { ok: false, error: 'missing data' };
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return { ok: false, error: 'hash missing' };

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k === 'hash') continue;
    pairs.push(`${k}=${v}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calculated = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  if (calculated !== hash) {
    return { ok: false, error: 'invalid hash' };
  }

  const authDate = Number(params.get('auth_date') || 0);
  // حداکثر ۲۴ ساعت اعتبار
  if (authDate && (Date.now() / 1000 - authDate) > 86400) {
    return { ok: false, error: 'auth_date expired' };
  }

  let user = null;
  try {
    const rawUser = params.get('user');
    if (rawUser) user = JSON.parse(rawUser);
  } catch (e) {}

  return { ok: true, user, authDate, deviceId: params.get('device_id') || null };
}

app.post('/api/eitaa-auth', (req, res) => {
  try {
    const initData = req.body && (req.body.initData || req.body.init_data);
    const botToken = process.env.EITAA_BOT_TOKEN || process.env.EITAA_TOKEN || '';
    if (!botToken) {
      return res.status(500).json({ error: 'EITAA_BOT_TOKEN در سرور تنظیم نشده است' });
    }
    if (!initData) {
      return res.status(400).json({ error: 'initData required' });
    }
    const result = validateEitaaInitData(String(initData), botToken);
    if (!result.ok) {
      return res.status(401).json({ error: result.error || 'unauthorized' });
    }
    const u = result.user || {};
    const eitaaId = String(u.id || '');
    const username = (u.username ? String(u.username) : ('eitaa_' + eitaaId)).replace(/\s+/g, '_');
    const displayName = [u.first_name, u.last_name].filter(Boolean).join(' ') || username;
    return res.json({
      ok: true,
      user: {
        username,
        eitaaId,
        displayName,
        language_code: u.language_code || 'fa',
        fromEitaa: true,
        tier: 'رایگان',
        deviceId: result.deviceId
      }
    });
  } catch (e) {
    console.error('eitaa-auth', e);
    res.status(500).json({ error: e.message });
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

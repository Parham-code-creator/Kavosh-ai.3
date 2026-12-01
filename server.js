require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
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

    // sms.ir
    const apiKey = process.env.SMSIR_API_KEY || process.env.SMS_API_KEY;
    const templateId = Number(process.env.SMSIR_TEMPLATE_ID || process.env.SMS_TEMPLATE_ID || 0);
    // نام پارامتر داخل قالب sms.ir (مثلاً CODE)
    const paramName = process.env.SMSIR_PARAM_NAME || 'CODE';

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
              { name: paramName, value: code }
            ]
          })
        });
        const smsData = await smsRes.json().catch(() => ({}));
        console.log('sms.ir response:', JSON.stringify(smsData));
        // status === 1 یعنی موفق
        if (!(smsData.status === 1 || smsRes.ok)) {
          console.error('SMS.ir error:', smsData);
          console.log(`[OTP DEV] ${phone} => ${code}`);
        }
      } catch (e) {
        console.error('SMS send failed:', e.message);
        console.log(`[OTP DEV] ${phone} => ${code}`);
      }
    } else {
      // بدون کلید/قالب: فقط لاگ برای تست
      console.log(`[OTP DEV - set SMSIR_API_KEY and SMSIR_TEMPLATE_ID] ${phone} => ${code}`);
    }

    // برای دیباگ روی Render می‌توانی موقتاً true کنی؛ در تولید false بماند
    const expose = process.env.OTP_EXPOSE_CODE === 'true';
    return res.json({
      ok: true,
      message: 'کد تأیید ارسال شد',
      ...(expose ? { devCode: code } : {})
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
    const { prompt } = req.body;
    if (!prompt) return res.status(400).json({ error: 'prompt is required' });

    const errors = [];
    const hfToken = process.env.HF_TOKEN;

    // مدل‌های به‌روزتر برای Inference API
    const hfModels = [
      'black-forest-labs/FLUX.1-dev',
      'stabilityai/stable-diffusion-xl-base-1.0',
      'runwayml/stable-diffusion-v1-5'
    ];

    if (hfToken) {
      for (const model of hfModels) {
        const urls = [
          `https://api-inference.huggingface.co/models/${model}`,
          `https://router.huggingface.co/hf-inference/models/${model}`
        ];
        for (const url of urls) {
          try {
            const response = await fetch(url, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${hfToken}`,
                'Content-Type': 'application/json',
                Accept: 'image/png'
              },
              body: JSON.stringify({
                inputs: prompt,
                parameters: { width: 1024, height: 1024 }
              })
            });

            if (!response.ok) {
              const t = await response.text();
              errors.push(`${model}: ${t.slice(0, 180)}`);
              // مدل در حال لود
              if (t.includes('loading') || response.status === 503) {
                await new Promise(r => setTimeout(r, 2500));
              }
              continue;
            }

            const contentType = response.headers.get('content-type') || '';
            if (contentType.includes('application/json')) {
              errors.push(`${model} json: ` + JSON.stringify(await response.json()).slice(0, 180));
              continue;
            }

            const buffer = await response.arrayBuffer();
            if (!buffer || buffer.byteLength < 500) {
              errors.push(`${model}: empty image`);
              continue;
            }
            const base64 = Buffer.from(buffer).toString('base64');
            const mime = contentType.startsWith('image/') ? contentType.split(';')[0] : 'image/png';
            return res.json({ url: `data:${mime};base64,${base64}`, provider: model });
          } catch (e) {
            errors.push(`${model} fetch: ${e.message || e}`);
          }
        }
      }
    } else {
      errors.push('HF_TOKEN not set');
    }

    // Fallback: Pollinations (URL مستقیم تصویر)
    try {
      const q = encodeURIComponent(String(prompt).slice(0, 300));
      const candidates = [
        `https://image.pollinations.ai/prompt/${q}?width=1024&height=1024&nologo=true&model=flux&seed=${Date.now()}`,
        `https://gen.pollinations.ai/image/${q}?width=1024&height=1024`
      ];
      for (const pollUrl of candidates) {
        try {
          const response = await fetch(pollUrl, {
            method: 'GET',
            headers: { Accept: 'image/*' },
            redirect: 'follow'
          });
          if (response.ok) {
            const contentType = response.headers.get('content-type') || '';
            if (contentType.startsWith('image/')) {
              const buffer = await response.arrayBuffer();
              const base64 = Buffer.from(buffer).toString('base64');
              const mime = contentType.split(';')[0] || 'image/jpeg';
              return res.json({ url: `data:${mime};base64,${base64}`, provider: 'pollinations' });
            }
          } else {
            errors.push('Pollinations HTTP ' + response.status + ' ' + pollUrl.slice(0, 60));
          }
        } catch (e) {
          errors.push('Pollinations: ' + (e.message || e));
        }
        // اگر fetch از سرور بسته بود، حداقل URL بده تا فرانت نشان دهد
        return res.json({ url: candidates[0], provider: 'pollinations-url' });
      }
    } catch (e) {
      errors.push('Pollinations outer: ' + (e.message || e));
    }

    return res.status(500).json({
      error: 'Image provider unreachable: ' + errors.join(' | ')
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

app.use(express.static(path.join(__dirname)));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});

const express = require('express');
const cors = require('cors');
const path = require('path');
const app = express();

app.use(cors());
app.use(express.json({ limit: '10mb' }));

// ==================== چت Gemini ====================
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
      return res.status(500).json({
        error: { message: 'GEMINI_API_KEY is not set on the server' }
      });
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

    let lastError = null;

    for (const model of GEMINI_MODELS) {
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

// ==================== ساخت تصویر (Flux روی Hugging Face) ====================
app.post('/api/image', async (req, res) => {
  try {
    const { prompt } = req.body;
    if (!prompt) {
      return res.status(400).json({ error: 'prompt is required' });
    }

    const token = process.env.HF_TOKEN;
    if (!token) {
      return res.status(500).json({
        error: 'HF_TOKEN is not set. Add Hugging Face token in server environment.'
      });
    }

    const response = await fetch(
      'https://api-inference.huggingface.co/models/black-forest-labs/FLUX.1-schnell',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          inputs: prompt,
          parameters: { width: 1024, height: 1024 }
        })
      }
    );

    if (!response.ok) {
      const err = await response.text();
      console.error('HF Error:', err);
      return res.status(500).json({ error: err || 'Image generation failed' });
    }

    const buffer = await response.arrayBuffer();
    const base64 = Buffer.from(buffer).toString('base64');
    res.json({ url: `data:image/jpeg;base64,${base64}` });
  } catch (err) {
    console.error('Image Error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ==================== ایتا ====================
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

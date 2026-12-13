const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === 'production';

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use(cors({
  origin: true,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-RapidAPI-Proxy-Secret'],
  maxAge: 86400
}));
app.use(express.json({ limit: '16kb', strict: true }));

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function validateTikTokUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && !url.username && !url.password &&
      (host === 'tiktok.com' || host.endsWith('.tiktok.com'));
  } catch { return false; }
}

function safeHttpsUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value, 'https://www.tikwm.com');
    return url.protocol === 'https:' ? url.toString() : null;
  } catch { return null; }
}

app.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }));
app.get('/', (_req, res) => res.status(200).json({
  status: 'online',
  message: 'Video Downloader API is running.',
  endpoint: '/api/download'
}));

app.post('/api/download', async (req, res) => {
  if (!req.is('application/json')) {
    return res.status(415).json({ success: false, error: 'Content-Type must be application/json.' });
  }

  const expectedSecret = process.env.RAPIDAPI_PROXY_SECRET;
  const suppliedSecret = req.get('x-rapidapi-proxy-secret');

  if (isProduction && !expectedSecret) {
    return res.status(503).json({ success: false, error: 'API authentication is not configured.' });
  }
  if (isProduction && !safeEqual(suppliedSecret, expectedSecret)) {
    return res.status(401).json({ success: false, error: 'Unauthorized access.' });
  }

  const { videoUrl } = req.body || {};
  if (!validateTikTokUrl(videoUrl)) {
    return res.status(400).json({
      success: false,
      error: 'Invalid videoUrl.',
      details: 'Provide a valid HTTPS TikTok video URL.'
    });
  }

  const apiUrl = process.env.TIKWM_PROXY === 'true'
    ? 'https://www.tikwm.com/api/'
    : 'https://tikwm.com/api/';

  try {
    const upstream = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ url: videoUrl }),
      signal: AbortSignal.timeout(12000)
    });

    if (!upstream.ok) {
      return res.status(502).json({ success: false, error: 'Video provider unavailable.' });
    }

    let payload;
    try { payload = await upstream.json(); }
    catch {
      return res.status(502).json({ success: false, error: 'Video provider returned an invalid response.' });
    }

    if (payload.code !== 0 || !payload.data) {
      return res.status(422).json({
        success: false,
        error: 'TikTok extraction failed.',
        details: typeof payload.msg === 'string' ? payload.msg : 'Please check the TikTok URL.'
      });
    }

    return res.status(200).json({
      success: true,
      method: 'POST',
      title: payload.data.title || 'No Title',
      thumbnail: safeHttpsUrl(payload.data.cover),
      duration: Number.isFinite(payload.data.duration) ? `${payload.data.duration}s` : 'N/A',
      downloadUrl: safeHttpsUrl(payload.data.play),
      wmDownloadUrl: safeHttpsUrl(payload.data.wmplay),
      author: payload.data.author?.unique_id || 'Unknown',
      platform: 'TikTok',
      engine: 'TikWM'
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return res.status(timedOut ? 504 : 502).json({
      success: false,
      error: timedOut ? 'Video provider timed out.' : 'Video provider request failed.'
    });
  }
});

app.use((_req, res) => res.status(404).json({ success: false, error: 'Not found.' }));
app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ success: false, error: 'Request body too large.' });
  }
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({ success: false, error: 'Invalid JSON body.' });
  }
  return res.status(500).json({ success: false, error: 'Internal server error.' });
});

module.exports = app;
if (!isProduction) {
  app.listen(PORT, () => console.log(`API listening on http://localhost:${PORT}`));
}

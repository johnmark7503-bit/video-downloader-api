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

function parseTikTokUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;

  try {
    const url = new URL(value.trim());
    const host = url.hostname.toLowerCase();
    const isTikTokHost = host === 'tiktok.com' || host.endsWith('.tiktok.com');

    if (
      url.protocol !== 'https:' ||
      !isTikTokHost ||
      url.username ||
      url.password ||
      url.port
    ) return null;

    // Standard post URLs: /@creator/video/123456789...
    const isVideoUrl = /^\/@[a-zA-Z0-9._-]+\/video\/\d+\/?$/.test(url.pathname);

    // TikTok share URLs commonly use /t/<code>/ or a short code path.
    const isShortUrl =
      /^\/(?:t|v)\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname) ||
      /^\/[A-Za-z0-9_-]{6,}\/?$/.test(url.pathname);

    if (!isVideoUrl && !isShortUrl) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function getTikTokUrl(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;

  // Keep compatibility with older clients while accepting RapidAPI Studio's "url".
  for (const key of ['videoUrl', 'url', 'link']) {
    if (typeof body[key] === 'string' && body[key].trim()) {
      return body[key].trim();
    }
  }
  return null;
}

function safeHttpsUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

app.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }));
app.get('/', (_req, res) => res.status(200).json({
  status: 'online',
  message: 'Video Downloader API is running.',
  endpoint: '/api/download'
}));

app.post('/api/download', async (req, res) => {
  if (!req.is('application/json')) {
    return res.status(415).json({
      success: false,
      error: 'Content-Type must be application/json.'
    });
  }

  const expectedSecret = process.env.RAPIDAPI_PROXY_SECRET;
  const suppliedSecret = req.get('x-rapidapi-proxy-secret');

  if (isProduction && !expectedSecret) {
    return res.status(503).json({
      success: false,
      error: 'API authentication is not configured.'
    });
  }
  if (isProduction && !safeEqual(suppliedSecret, expectedSecret)) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized access.'
    });
  }

  const submittedUrl = getTikTokUrl(req.body);
  const videoUrl = parseTikTokUrl(submittedUrl);

  if (!submittedUrl) {
    return res.status(400).json({
      success: false,
      error: 'TikTok video URL is required.',
      details: 'Send the URL in the "url", "videoUrl", or "link" JSON field.'
    });
  }

  if (!videoUrl) {
    return res.status(400).json({
      success: false,
      error: 'Invalid TikTok video URL.',
      details: 'Provide an HTTPS TikTok post URL (/@handle/video/<id>) or a TikTok share URL.'
    });
  }

  const apiUrl = process.env.TIKWM_PROXY === 'true'
    ? 'https://www.tikwm.com/api/'
    : 'https://tikwm.com/api/';

  try {
    const upstream = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 (compatible; InfiTikDownloader/2.0)'
      },
      body: new URLSearchParams({
        url: videoUrl,
        hd: '1',
        web: '1'
      }),
      signal: AbortSignal.timeout(20000)
    });

    if (upstream.status === 429) {
      return res.status(503).json({
        success: false,
        error: 'Video provider is rate-limiting requests.',
        details: 'Please wait a little and try again.'
      });
    }

    if (!upstream.ok) {
      return res.status(502).json({
        success: false,
        error: 'Video provider unavailable.',
        details: `TikWM returned HTTP ${upstream.status}.`
      });
    }

    let payload;
    try {
      payload = await upstream.json();
    } catch {
      return res.status(502).json({
        success: false,
        error: 'Video provider returned an invalid response.'
      });
    }

    if (!payload || Number(payload.code) !== 0 || !payload.data) {
      const providerMessage = typeof payload?.msg === 'string'
        ? payload.msg.slice(0, 300)
        : 'TikWM could not extract this video.';

      return res.status(422).json({
        success: false,
        error: 'TikTok extraction failed.',
        details: providerMessage
      });
    }

    const data = payload.data;
    const downloadUrl = safeHttpsUrl(data.hdplay) || safeHttpsUrl(data.play);
    const wmDownloadUrl = safeHttpsUrl(data.wmplay);
    const thumbnail = safeHttpsUrl(data.cover);

    if (!downloadUrl) {
      return res.status(502).json({
        success: false,
        error: 'Video provider returned no usable download link.',
        details: 'TikWM did not include a valid HTTPS video URL.'
      });
    }

    return res.status(200).json({
      success: true,
      method: 'POST',
      title: data.title || 'No Title',
      thumbnail,
      duration: Number.isFinite(Number(data.duration)) ? `${Number(data.duration)}s` : 'N/A',
      downloadUrl,
      wmDownloadUrl,
      author: data.author?.unique_id || data.author?.nickname || 'Unknown',
      videoId: data.id || null,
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

app.use((_req, res) => res.status(404).json({
  success: false,
  error: 'Not found.'
}));

app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({
      success: false,
      error: 'Request body too large.'
    });
  }
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({
      success: false,
      error: 'Invalid JSON body.'
    });
  }
  return res.status(500).json({
    success: false,
    error: 'Internal server error.'
  });
});

module.exports = app;
if (!isProduction) {
  app.listen(PORT, () => console.log(`API listening on http://localhost:${PORT}`));
}

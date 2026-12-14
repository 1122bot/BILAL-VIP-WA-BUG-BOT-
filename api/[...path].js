/**
 * =====================================================================
 *  BILAL VIP BOT — Transparent API Proxy  (api/[...path].js)
 * =====================================================================
 *  Ye aap ke existing frontend ke SAARE /api/* calls (public-config,
 *  auth/guest, auth/login, auth/admin-login, sessions, admin/*) ko
 *  current active panel par forward karta hai.
 *
 *  Isliye Vercel domain permanent rehta hai: frontend same-origin calls
 *  karta hai, aur ye function unhe panel tak pahuncha deta hai.
 *
 *  User ka Authorization header as-is forward hota hai, is liye guest /
 *  access-key / admin login sab pehle ki tarah kaam karte hain.
 *
 *  SMART SCHEME FALLBACK: config.json mein scheme ghalat ho (https vs
 *  http) to ye function khud doosri scheme par retry kar leta hai.
 * =====================================================================
 */

const GITHUB_OWNER = process.env.GITHUB_OWNER || '1122bot';
const GITHUB_REPO = process.env.GITHUB_REPO || 'BILAL-VIP-WA-BUG-BOT-';
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || 'main';
const CONFIG_PATH = process.env.CONFIG_PATH || 'config.json';

const CONFIG_URL =
  process.env.CONFIG_URL ||
  `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${GITHUB_BRANCH}/${CONFIG_PATH}`;

const HOP_BY_HOP = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
  'content-length',
  'accept-encoding',
  // origin/referer strip: panel ka CORS same-origin check fail na ho
  'origin',
  'referer',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'x-vercel-id',
  'x-vercel-forwarded-for',
]);

function altScheme(url) {
  if (url.startsWith('https://')) return 'http://' + url.slice('https://'.length);
  if (url.startsWith('http://')) return 'https://' + url.slice('http://'.length);
  return null;
}

async function loadConfig() {
  const response = await fetch(`${CONFIG_URL}?t=${Date.now()}`, {
    headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(`config.json fetch failed (HTTP ${response.status})`);
  const config = JSON.parse(await response.text());
  if (!config || !config.panel_backend_url) {
    throw new Error('config.json mein panel_backend_url missing hai');
  }
  return config;
}

async function readRawBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === 'string') return req.body;
    return JSON.stringify(req.body);
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

/* ---------------- working-base memory (per warm lambda) ---------------- */
let WORKING = null; // { configured, base, at }
const WORKING_TTL = 5 * 60 * 1000;

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');

  // Health check (rewrite na ho to bhi kaam kare)
  if (String(req.url).split('?')[0] === '/api/health') {
    res.status(200);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(
      JSON.stringify({
        status: true,
        service: 'BILAL VIP BOT API Proxy',
        config_url: CONFIG_URL,
        time: new Date().toISOString(),
      })
    );
  }

  let config;
  try {
    config = await loadConfig();
  } catch (err) {
    res.status(502);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(
      JSON.stringify({
        status: false,
        error: 'CONFIG_FETCH_FAILED',
        message: 'GitHub se config.json nahi mila. Repo / branch / path check karein.',
        detail: err.message,
      })
    );
  }

  const configured = String(config.panel_backend_url).replace(/\/+$/, '');

  /* ---------------- rebuild the real upstream path ----------------
   * vercel.json humein /api/[...path]?__p=auth/guest par rewrite karta hai.
   * Yahan se asli path (/api/auth/guest) + asli query string wapas banate
   * hain, taake panel ko bilkul wohi request jaye jo user ne bheji thi.
   */
  let upstreamPath = '/api';
  let upstreamQuery = '';

  const rawUrl = String(req.url || '');
  const qIndex = rawUrl.indexOf('?');
  const urlPath = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
  const urlQuery = qIndex === -1 ? '' : rawUrl.slice(qIndex + 1);

  const captured = (req.query && (req.query.__p || req.query.path)) || null;

  if (captured) {
    const tail = Array.isArray(captured) ? captured.join('/') : String(captured);
    upstreamPath = `/api/${tail}`;
    // query string: __p hata kar baqi params rakho
    const params = new URLSearchParams(urlQuery);
    params.delete('__p');
    params.delete('path');
    upstreamQuery = params.toString();
  } else if (urlPath.startsWith('/api')) {
    upstreamPath = urlPath;
    upstreamQuery = urlQuery;
  }

  const upstreamUrl = upstreamQuery ? `${upstreamPath}?${upstreamQuery}` : upstreamPath;

  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    headers[key] = Array.isArray(value) ? value.join(', ') : value;
  }
  // Panel-side service identification (future use / logging)
  if (config.api_secret) headers['x-api-secret'] = config.api_secret;

  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readRawBody(req);

  // Try order: pehle jo pehle chal chuka hai, phir config wala, phir doosri scheme
  const order = [];
  if (WORKING && WORKING.configured === configured && Date.now() - WORKING.at < WORKING_TTL) {
    order.push(WORKING.base);
  }
  if (!order.includes(configured)) order.push(configured);
  const alt = altScheme(configured);
  if (alt && !order.includes(alt)) order.push(alt);

  let lastError = null;

  for (const backend of order) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);

    try {
      const upstream = await fetch(`${backend}${upstreamUrl}`, {
        method: req.method,
        headers,
        body,
        redirect: 'manual',
        signal: controller.signal,
      });

      const buffer = Buffer.from(await upstream.arrayBuffer());
      const contentType = upstream.headers.get('content-type') || '';

      WORKING = { configured, base: backend, at: Date.now() };

      // Panel par hamari script deploy nahi hai (ya galat app chal rahi hai):
      // Express ka HTML 404 aata hai. Usay saaf JSON error mein badal dete hain.
      if (upstream.status === 404 && /text\/html/i.test(contentType)) {
        res.status(503);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('X-Panel-Backend', backend);
        return res.end(
          JSON.stringify({
            status: false,
            error: 'PANEL_NOT_READY',
            message:
              'Is panel par BILAL VIP BOT script abhi deploy nahi hai (ya koi doosri app chal rahi hai). Panel par script start karein.',
            panel: backend,
          })
        );
      }

      res.status(upstream.status);
      if (contentType) res.setHeader('Content-Type', contentType);
      res.setHeader('X-Panel-Backend', backend);
      return res.end(buffer);
    } catch (err) {
      lastError = err;
      // Timeout: doosri scheme par retry karne ka faida nahi
      if (err.name === 'AbortError') break;
      // Network error (DNS / TLS / refused) -> agli scheme try karo
    } finally {
      clearTimeout(timer);
    }
  }

  const err = lastError || new Error('Panel unreachable');
  const isTimeout = err.name === 'AbortError';
  res.status(502);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Panel-Backend', configured);
  res.end(
    JSON.stringify({
      status: false,
      error: isTimeout ? 'PANEL_TIMEOUT' : 'PANEL_UNREACHABLE',
      message: isTimeout
        ? 'Panel ne time par jawab nahi diya.'
        : 'Panel se connection nahi bana. Panel online hai? config.json ka panel_backend_url check karein (http:// ya https://).',
      detail: err.message,
      panel: configured,
    })
  );
};

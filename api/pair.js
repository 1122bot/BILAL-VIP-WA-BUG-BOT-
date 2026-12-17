/**
 * =====================================================================
 *  BILAL VIP BOT — Vercel Pairing Proxy  (api/pair.js)
 * =====================================================================
 *  Har request par GitHub ki raw config.json (no-cache) fetch karta hai,
 *  current active panel ka URL nikalta hai, aur us panel ke existing
 *  /api/pair endpoint se 8-character pairing code wapas laata hai.
 *
 *  Panel badalna ho? Sirf config.json update karein — Vercel same rahega.
 *
 *  SMART SCHEME FALLBACK:
 *    Agar config.json mein https:// likha ho lekin panel sirf plain HTTP
 *    serve karta ho (Pterodactyl allocations aksar aisa hi hote hain),
 *    to ye function khud hi http:// par retry kar leta hai — aur ulta
 *    bhi. Is liye scheme ghalat hone se site kabhi band nahi hogi.
 *
 *  Flow:
 *    1. GitHub raw config.json  ->  panel_backend_url + api_secret
 *    2. POST <panel>/api/auth/guest   (free mode ON ho to guest token)
 *    3. POST <panel>/api/pair         (Bearer guest token + phoneNumber)
 *    4. { status: true, code: "ABCD1EFG" }  wapas
 * =====================================================================
 */

/* ------------------------- config source ------------------------- */
const GITHUB_OWNER = process.env.GITHUB_OWNER || '1122bot';
const GITHUB_REPO = process.env.GITHUB_REPO || 'BILAL-VIP-WA-BUG-BOT-';
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || 'main';
const CONFIG_PATH = process.env.CONFIG_PATH || 'config.json';

// CONFIG_URL env se poora URL override ho sakta hai (fork / testing ke liye)
const CONFIG_URL =
  process.env.CONFIG_URL ||
  `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${GITHUB_BRANCH}/${CONFIG_PATH}`;

/* --------------------------- helpers ----------------------------- */
function setNoCache(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
}

function json(res, status, payload) {
  setNoCache(res);
  res.status(status);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.end(JSON.stringify(payload));
}

function normalizePhone(input) {
  if (!input) return null;
  const digits = String(input).replace(/[^\d]/g, '');
  if (digits.length < 8 || digits.length > 15) return null;
  return digits;
}

function readCookie(req, name) {
  const header = req.headers && req.headers.cookie;
  if (!header) return null;
  const item = String(header).split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`));
  return item ? decodeURIComponent(item.slice(name.length + 1)) : null;
}

function rememberGuest(res, token) {
  res.setHeader(
    'Set-Cookie',
    `bilal_guest_token=${encodeURIComponent(token)}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax; Secure`
  );
}

/** https://x  <->  http://x */
function altScheme(url) {
  if (url.startsWith('https://')) return 'http://' + url.slice('https://'.length);
  if (url.startsWith('http://')) return 'https://' + url.slice('http://'.length);
  return null;
}

async function loadConfig() {
  const response = await fetch(`${CONFIG_URL}?t=${Date.now()}`, {
    headers: {
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
      'User-Agent': 'BILAL-VIP-BOT-Pairing/1.0',
    },
    cache: 'no-store',
  });

  if (!response.ok) {
    throw new Error(`config.json fetch failed (HTTP ${response.status})`);
  }

  const text = await response.text();
  let config;
  try {
    config = JSON.parse(text);
  } catch (_) {
    throw new Error('config.json valid JSON nahi hai');
  }

  if (!config || typeof config !== 'object') throw new Error('config.json empty hai');
  if (!config.panel_backend_url) throw new Error('config.json mein panel_backend_url missing hai');

  return config;
}

async function panelRequest(url, options = {}, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- working-base memory (per warm lambda) ---------------- */
// Ek hi warm instance mein dobara probe na ho, is liye yaad rakhte hain.
let WORKING = null; // { configured, base, at }
const WORKING_TTL = 5 * 60 * 1000;

/**
 * Panel ko call karo. Network-level failure (DNS / TLS / refused) par
 * doosri scheme se khud retry ho jata hai.
 * Return: { response, base }
 */
async function panelCall(configuredBase, pathname, options, timeoutMs = 25000) {
  const order = [];

  if (WORKING && WORKING.configured === configuredBase && Date.now() - WORKING.at < WORKING_TTL) {
    order.push(WORKING.base);
  }
  if (!order.includes(configuredBase)) order.push(configuredBase);
  const alt = altScheme(configuredBase);
  if (alt && !order.includes(alt)) order.push(alt);

  let lastError = null;

  for (const base of order) {
    try {
      const response = await panelRequest(`${base}${pathname}`, options, timeoutMs);
      WORKING = { configured: configuredBase, base, at: Date.now() };
      return { response, base };
    } catch (err) {
      lastError = err;
      // Timeout par scheme badalne ka faida nahi (double wait ho jayega)
      if (err.name === 'AbortError') throw err;
      // Network error -> agli scheme try karo
    }
  }

  throw lastError || new Error('Panel unreachable');
}

/* --------------------------- handler ----------------------------- */
module.exports = async function handler(req, res) {
  setNoCache(res);

  if (req.method === 'OPTIONS') return res.status(204).end();

  /* ---------------------- health / diagnostics ---------------------- */
  // /api/health  ya  /api/pair?health=1
  // Ye sirf "main zinda hoon" nahi batata — panel tak pohanch bhi test karta hai.
  if (req.query.health || String(req.url).includes('/api/health')) {
    const report = {
      status: true,
      service: 'BILAL VIP BOT Pairing Proxy',
      config_url: CONFIG_URL,
      time: new Date().toISOString(),
    };

    try {
      const config = await loadConfig();
      const configured = String(config.panel_backend_url).replace(/\/+$/, '');
      report.panel_configured = configured;

      try {
        const { response, base } = await panelCall(configured, '/api/public-config', { method: 'GET' }, 8000);
        report.panel_reachable = true;
        report.panel_base_used = base;
        report.panel_http_status = response.status;
        if (base !== configured) {
          report.warning = `config.json mein ${configured} likha hai lekin panel ${base} par jawab de raha hai. config.json update kar lein.`;
        }
        const data = await response.json().catch(() => null);
        if (data) report.panel_free_mode = data.freeMode === true;
      } catch (err) {
        report.panel_reachable = false;
        report.panel_error = err.message;
      }
    } catch (err) {
      report.config_error = err.message;
    }

    return json(res, 200, report);
  }

  if (req.method !== 'POST' && req.method !== 'GET') {
    return json(res, 405, {
      status: false,
      error: 'METHOD_NOT_ALLOWED',
      message: 'Sirf GET ya POST allowed hai.',
    });
  }

  // Release mode: /api/pair/release  ->  /api/pair?action=release
  const isRelease =
    req.query.action === 'release' || String(req.url).includes('/pair/release');

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const rawPhone = body.phone || body.phoneNumber || req.query.phone;
  const phone = normalizePhone(rawPhone);

  if (!phone) {
    return json(res, 400, {
      status: false,
      error: 'INVALID_PHONE',
      message: 'Sahi phone number dein, country code ke sath (8-15 digits).',
    });
  }

  /* ---------------- 1) fresh config from GitHub ---------------- */
  let config;
  try {
    config = await loadConfig();
  } catch (err) {
    return json(res, 502, {
      status: false,
      error: 'CONFIG_FETCH_FAILED',
      message: 'GitHub se config.json nahi mila. Repo / branch / path check karein.',
      detail: err.message,
    });
  }

  const backend = String(config.panel_backend_url).replace(/\/+$/, '');

  /* =================== RELEASE (purana pairing delete) =================== */
  if (isRelease) {
    try {
      const savedToken = readCookie(req, 'bilal_guest_token');
      let guest;
      let usedBase;

      if (savedToken) {
        const probe = await panelCall(backend, '/api/public-config', { method: 'GET' }, 8000);
        usedBase = probe.base;
        guest = { token: savedToken };
      } else {
        const { response: guestResponse, base } = await panelCall(
          backend,
          '/api/auth/guest',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'BILAL-VIP-BOT-Pairing/1.0',
            },
            body: '{}',
          }
        );
        usedBase = base;
        guest = await guestResponse.json().catch(() => ({}));

        if (guestResponse.status === 404) {
          return json(res, 503, {
            status: false,
            error: 'PANEL_NOT_READY',
            message:
              'Is panel par BILAL VIP BOT script abhi deploy nahi hai. Panel par script start karein.',
            panel: usedBase,
          });
        }

        if (!guestResponse.ok || !guest.token) {
          return json(res, 502, {
            status: false,
            error: 'PANEL_ERROR',
            message: guest.error || 'Panel se guest token nahi mila.',
          });
        }
      }

      // The panel exposes public session removal at /api/sessions/remove.
      // Guest auth is accepted when free mode is enabled.
      const releaseResponse = await panelRequest(`${usedBase}/api/sessions/remove`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${guest.token}`,
          'User-Agent': 'BILAL-VIP-BOT-Pairing/1.0',
        },
        body: JSON.stringify({ number: phone }),
      });

      const data = await releaseResponse.json().catch(() => ({}));

      if (!releaseResponse.ok) {
        return json(res, releaseResponse.status, {
          status: false,
          error: data.code || data.error || 'RELEASE_FAILED',
          message: data.error || 'Purana pairing delete nahi ho saka.',
        });
      }

      return json(res, 200, {
        status: true,
        released: true,
        phone: data.number || phone,
        message: 'Purana pairing delete ho gaya. Ab dobara pair kar sakte hain.',
      });
    } catch (err) {
      const isTimeout = err.name === 'AbortError';
      return json(res, 502, {
        status: false,
        error: isTimeout ? 'PANEL_TIMEOUT' : 'PANEL_UNREACHABLE',
        message: isTimeout
          ? 'Panel ne time par jawab nahi diya.'
          : 'Panel se connection nahi bana. Panel online hai?',
        detail: err.message,
        panel: backend,
      });
    }
  }

  try {
    /* ---------------- 2) guest session (free mode gate) ---------------- */
    const { response: guestResponse, base: usedBase } = await panelCall(
      backend,
      '/api/auth/guest',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'BILAL-VIP-BOT-Pairing/1.0',
        },
        body: '{}',
      }
    );

    const guest = await guestResponse.json().catch(() => ({}));

    // Panel par hamari script nahi chal rahi (Express HTML 404) — saaf message
    if (guestResponse.status === 404) {
      return json(res, 503, {
        status: false,
        error: 'PANEL_NOT_READY',
        message:
          'Is panel par BILAL VIP BOT script abhi deploy nahi hai (ya koi doosri app chal rahi hai). Panel par script start karein.',
        panel: usedBase,
      });
    }

    if (!guestResponse.ok) {
      return json(res, guestResponse.status, {
        status: false,
        error: guestResponse.status === 403 ? 'FREE_MODE_OFF' : 'PANEL_ERROR',
        message:
          guest.error ||
          (guestResponse.status === 403
            ? 'Free mode filhal band hai. Admin se premium access lein.'
            : 'Panel ne request reject kar di.'),
      });
    }

    if (!guest.token) {
      return json(res, 502, {
        status: false,
        error: 'PANEL_ERROR',
        message: 'Panel se guest token nahi mila.',
      });
    }

    rememberGuest(res, guest.token);

    /* ---------------- 3) pairing code ---------------- */
    const pairResponse = await panelRequest(`${usedBase}/api/pair`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guest.token}`,
        'User-Agent': 'BILAL-VIP-BOT-Pairing/1.0',
      },
      body: JSON.stringify({ phoneNumber: phone }),
    });

    const data = await pairResponse.json().catch(() => ({}));

    if (!pairResponse.ok || !data.pairingCode) {
      return json(res, pairResponse.status >= 400 ? pairResponse.status : 502, {
        status: false,
        error: data.error || 'PAIRING_FAILED',
        code: data.code || null,
        message: data.error || 'Pairing code generate nahi ho saka. Dobara try karein.',
      });
    }

    return json(res, 200, {
      status: true,
      phone: data.number || phone,
      code: data.pairingCode,
      pairingCode: data.pairingCode,
      brand: config.brand_name || 'BILAL VIP BOT',
      panel: usedBase,
    });
  } catch (err) {
    const isTimeout = err.name === 'AbortError';
    return json(res, 502, {
      status: false,
      error: isTimeout ? 'PANEL_TIMEOUT' : 'PANEL_UNREACHABLE',
      message: isTimeout
        ? 'Panel ne time par jawab nahi diya. Panel running hai ya nahi check karein.'
        : 'Panel se connection nahi bana. Panel online hai? config.json ka panel_backend_url check karein (http:// ya https://).',
      detail: err.message,
      panel: backend,
    });
  }
};

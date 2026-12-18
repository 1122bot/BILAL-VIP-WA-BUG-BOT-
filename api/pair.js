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
 *  GUEST SESSION REUSE (delete-pairing fix):
 *    Pehle har "Get Pairing Code" par naya guest account banta tha aur
 *    cookie overwrite ho jati thi. Is se number purane guest ke paas
 *    phans jata tha aur "Delete old pairing" naye token ke sath
 *    "This number is not assigned to your account" deta tha.
 *    Ab: agar browser ke paas guest token pehle se hai to wohi reuse
 *    hota hai (sirf invalid/expired hone par naya banta hai). Is se
 *    jo guest number pair karta hai wohi usay delete bhi kar sakta hai.
 *
 *  RELEASE FALLBACK:
 *    1) cookie wale guest token se /api/sessions/remove
 *    2) agar woh "not assigned / not owner" de to bina token ke
 *       (orphan/stale cleanup) dobara try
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

const UA = 'BILAL-VIP-BOT-Pairing/1.0';
const GUEST_COOKIE = 'bilal_guest_token';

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
  const item = String(header)
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  return item ? decodeURIComponent(item.slice(name.length + 1)) : null;
}

function rememberGuest(res, token) {
  res.setHeader(
    'Set-Cookie',
    `${GUEST_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax; Secure`
  );
}

function clearGuest(res) {
  res.setHeader(
    'Set-Cookie',
    `${GUEST_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`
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
      'User-Agent': UA,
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

  // Agar do schemes try karni hain to waqt baant do, warna Vercel ka
  // 30s budget khatam ho jayega. Is se timeout par bhi doosri scheme
  // try ho jati hai (pehle timeout par loop toot jata tha).
  const perAttempt =
    order.length > 1 ? Math.max(6000, Math.floor(timeoutMs / order.length)) : timeoutMs;

  for (const base of order) {
    try {
      const response = await panelRequest(`${base}${pathname}`, options, perAttempt);
      WORKING = { configured: configuredBase, base, at: Date.now() };
      return { response, base };
    } catch (err) {
      lastError = err;
      // Timeout ya network error -> agli scheme try karo
    }
  }

  throw lastError || new Error('Panel unreachable');
}

/**
 * panelCall + JSON parse + base. Har panel call isi se hoti hai.
 */
async function callPanel(backend, pathname, options, timeoutMs = 25000) {
  const { response, base } = await panelCall(backend, pathname, options, timeoutMs);
  const contentType = response.headers.get('content-type') || '';
  let data = null;
  let text = '';
  try {
    text = await response.text();
    data = text ? JSON.parse(text) : null;
  } catch (_) {
    data = null;
  }
  return { response, base, data, text, contentType };
}

function isHtmlResponse(result) {
  return /text\/html/i.test(result.contentType || '') || /^\s*<!doctype html/i.test(result.text || '');
}

/** Number kisi aur guest ke paas hai? (pair ya release dono ka error) */
function isOwnershipError(result) {
  if (!result) return false;
  const data = result.data || {};
  const code = String(data.code || '').toUpperCase();
  const msg = String(data.error || data.message || '');
  return (
    code === 'NUMBER_TAKEN' ||
    code === 'NUMBER_CONNECTED' ||
    code === 'NOT_OWNER' ||
    code === 'NOT_ASSIGNED' ||
    /already assigned|already connected|already linked|not assigned to your account|not your account|another account/i.test(
      msg
    )
  );
}

/** Guest token invalid / expired / missing? (naya mint karna chahiye) */
function isTokenProblem(result) {
  if (!result) return false;
  const data = result.data || {};
  const code = String(data.code || data.error || '').toUpperCase();
  const msg = String(data.error || data.message || '');
  return (
    result.response.status === 401 ||
    code === 'UNAUTHORIZED' ||
    code === 'INVALID_TOKEN' ||
    code === 'TOKEN_EXPIRED' ||
    code === 'NO_TOKEN' ||
    /invalid token|token expired|unauthor|login required|guest token/i.test(msg)
  );
}

function panelNotReady(res, base) {
  return json(res, 503, {
    status: false,
    error: 'PANEL_NOT_READY',
    message:
      'Is panel par BILAL VIP BOT script abhi deploy nahi hai (ya koi doosri app chal rahi hai). Panel par script start karein.',
    panel: base,
  });
}

function pairSuccess(res, data, phone, base, config) {
  return json(res, 200, {
    status: true,
    phone: data.number || phone,
    code: data.pairingCode,
    pairingCode: data.pairingCode,
    brand: config.brand_name || 'BILAL VIP BOT',
    panel: base,
  });
}

function pairFailure(res, result) {
  const data = (result && result.data) || {};
  const status = result ? result.response.status : 502;
  return json(res, status >= 400 ? status : 502, {
    status: false,
    error: data.error || data.code || 'PAIRING_FAILED',
    code: data.code || null,
    message: data.error || data.message || 'Pairing code generate nahi ho saka. Dobara try karein.',
  });
}

/* --------------------------- handler ----------------------------- */
module.exports = async function handler(req, res) {
  setNoCache(res);

  if (req.method === 'OPTIONS') return res.status(204).end();

  /* ---------------------- health / diagnostics ---------------------- */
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
        const probe = await callPanel(configured, '/api/public-config', { method: 'GET' }, 8000);
        report.panel_reachable = true;
        report.panel_base_used = probe.base;
        report.panel_http_status = probe.response.status;
        if (probe.base !== configured) {
          report.warning = `config.json mein ${configured} likha hai lekin panel ${probe.base} par jawab de raha hai. config.json update kar lein.`;
        }
        if (probe.data) report.panel_free_mode = probe.data.freeMode === true;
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
  const reqUrl = String(req.url || '');
  const urlQueryIndex = reqUrl.indexOf('?');
  const urlQuery = urlQueryIndex === -1 ? '' : reqUrl.slice(urlQueryIndex + 1);
  const isRelease =
    (req.query && req.query.action === 'release') ||
    new URLSearchParams(urlQuery).get('action') === 'release' ||
    reqUrl.includes('/pair/release');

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
  const savedToken = readCookie(req, GUEST_COOKIE);

  /* =================== RELEASE (purana pairing delete) =================== */
  if (isRelease) {
    try {
      // Attempt order:
      //   1) cookie wale guest token se (agar hai) -> owner apni session delete kare
      //   2) bina token ke -> orphaned / stale record cleanup
      const attempts = [];
      if (savedToken) attempts.push({ kind: 'owner', token: savedToken });
      attempts.push({ kind: 'orphan', token: null });

      let last = null;
      let bestError = null;

      for (const attempt of attempts) {
        const headers = {
          'Content-Type': 'application/json',
          'User-Agent': UA,
        };
        if (attempt.token) headers.Authorization = `Bearer ${attempt.token}`;

        const result = await callPanel(
          backend,
          '/api/sessions/remove',
          {
            method: 'POST',
            headers,
            // panel "number" ya "phoneNumber" dono me se koi bhi field maang sakta hai
            body: JSON.stringify({ number: phone, phoneNumber: phone }),
          },
          25000
        );

        last = result;

        // Panel par script hi nahi -> aage retry ka faida nahi
        if (result.response.status === 404 && isHtmlResponse(result)) {
          return panelNotReady(res, result.base);
        }

        const data = result.data || {};
        const ok =
          result.response.ok &&
          data.status !== false &&
          !data.error &&
          !data.code;

        if (ok) {
          // Stale guest cookie ko saaf kar do taake agla pair fresh ho
          if (attempt.kind === 'orphan' && savedToken) clearGuest(res);
          return json(res, 200, {
            status: true,
            released: true,
            phone: data.number || phone,
            message: 'Purana pairing delete ho gaya. Ab dobara pair kar sakte hain.',
          });
        }

        // Rate limit -> turant report karo, doosri auth se bhi wahi milega
        if (result.response.status === 429) {
          return json(res, 429, {
            status: false,
            error: data.code || data.error || 'RATE_LIMITED',
            message: data.error || data.message || 'Bohat zyada requests. 1 minute baad try karein.',
          });
        }

        // Owner attempt fail hua -> orphan attempt se pehle error yaad rakho
        // (agar orphan bhi fail ho to zyada informative error return karein)
        if (!bestError || (bestError.response.status === 401 && result.response.status !== 401)) {
          bestError = result;
        }
      }

      const failure = bestError || last;
      const data = (failure && failure.data) || {};
      const status = failure ? failure.response.status : 502;

      if (isOwnershipError(failure)) {
        return json(res, status >= 400 ? status : 403, {
          status: false,
          error: data.code || data.error || 'NOT_OWNER',
          message:
            data.error ||
            data.message ||
            'Ye number kisi aur active session se connected hai. Admin panel → Connected Devices se disconnect karein.',
        });
      }

      return json(res, status >= 400 ? status : 502, {
        status: false,
        error: data.code || data.error || 'RELEASE_FAILED',
        message: data.error || data.message || 'Purana pairing delete nahi ho saka.',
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

  /* =================== PAIRING CODE =================== */
  try {
    let token = savedToken;
    let usedBase = null;

    /* ---- 1) agar guest token pehle se hai to wohi reuse karo ---- */
    if (token) {
      const attempt = await callPanel(
        backend,
        '/api/pair',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'User-Agent': UA,
          },
          body: JSON.stringify({ phoneNumber: phone }),
        },
        25000
      );
      usedBase = attempt.base;

      if (attempt.response.status === 404 && isHtmlResponse(attempt)) {
        return panelNotReady(res, usedBase);
      }

      if (attempt.response.ok && attempt.data && attempt.data.pairingCode) {
        return pairSuccess(res, attempt.data, phone, usedBase, config);
      }

      // Ownership error (number kisi aur ke paas) -> wohi return karo,
      // frontend "Delete old pairing" ka option dikhayega.
      if (isOwnershipError(attempt)) {
        return pairFailure(res, attempt);
      }

      // Token invalid/expired -> neeche naya guest token banayenge.
      // Baqi errors (rate limit, panel error) -> seedha return.
      if (!isTokenProblem(attempt)) {
        return pairFailure(res, attempt);
      }

      token = null;
    }

    /* ---- 2) guest token mint karo (sirf jab zaroorat ho) ---- */
    const guest = await callPanel(
      backend,
      '/api/auth/guest',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': UA,
        },
        body: '{}',
      },
      20000
    );
    usedBase = guest.base || usedBase;

    if (guest.response.status === 404 && isHtmlResponse(guest)) {
      return panelNotReady(res, usedBase);
    }

    if (!guest.response.ok) {
      const gdata = guest.data || {};
      return json(res, guest.response.status, {
        status: false,
        error: guest.response.status === 403 ? 'FREE_MODE_OFF' : 'PANEL_ERROR',
        message:
          gdata.error ||
          gdata.message ||
          (guest.response.status === 403
            ? 'Free mode filhal band hai. Admin se premium access lein.'
            : 'Panel ne request reject kar di.'),
      });
    }

    if (!guest.data || !guest.data.token) {
      return json(res, 502, {
        status: false,
        error: 'PANEL_ERROR',
        message: 'Panel se guest token nahi mila.',
      });
    }

    token = guest.data.token;
    rememberGuest(res, token);

    /* ---- 3) pairing code ---- */
    const pair = await callPanel(
      backend,
      '/api/pair',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'User-Agent': UA,
        },
        body: JSON.stringify({ phoneNumber: phone }),
      },
      25000
    );

    if (pair.response.status === 404 && isHtmlResponse(pair)) {
      return panelNotReady(res, pair.base || usedBase);
    }

    if (pair.response.ok && pair.data && pair.data.pairingCode) {
      return pairSuccess(res, pair.data, phone, pair.base || usedBase, config);
    }

    return pairFailure(res, pair);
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

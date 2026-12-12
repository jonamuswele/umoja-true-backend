/**
 * Security primitives shared by all routes.
 * Uses only the Web Crypto API so it runs identically on Cloudflare Workers and Node 18+.
 */

const enc = new TextEncoder();

// ─────────────────────────────────────────────────────────────
// Encoding helpers
// ─────────────────────────────────────────────────────────────
function toB64Url(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64Url(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ─────────────────────────────────────────────────────────────
// Password hashing (PBKDF2-SHA256, per-user random salt)
// Format: pbkdf2$<iterations>$<saltB64>$<hashB64>
// 100k is the max iteration count supported by Cloudflare Workers.
// ─────────────────────────────────────────────────────────────
const PBKDF2_ITERATIONS = 100000;

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    256
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toB64Url(salt)}$${toB64Url(hash)}`;
}

export function isHashedPassword(stored) {
  return typeof stored === 'string' && stored.startsWith('pbkdf2$');
}

/** Returns true if password matches. Supports legacy plaintext rows (for one-time migration). */
export async function verifyPassword(password, stored) {
  if (!stored || typeof password !== 'string') return false;
  if (!isHashedPassword(stored)) {
    // Legacy plaintext: constant-time compare, caller should re-hash on success.
    return timingSafeEqual(enc.encode(password), enc.encode(stored));
  }
  const [, iterStr, saltB64, hashB64] = stored.split('$');
  const iterations = parseInt(iterStr, 10);
  if (!iterations || !saltB64 || !hashB64) return false;
  const expected = fromB64Url(hashB64);
  const actual = await pbkdf2(password, fromB64Url(saltB64), iterations);
  return timingSafeEqual(actual, expected);
}

/** Returns an error message, or null if the password is acceptable. */
export function validatePassword(password) {
  if (typeof password !== 'string') return 'Password is required';
  if (password.length < 8) return 'Password must be at least 8 characters long';
  if (password.length > 128) return 'Password must be at most 128 characters long';
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    return 'Password must contain at least one letter and one number';
  }
  const common = ['password1', 'password123', '12345678a', 'qwerty123', 'abc12345', 'letmein1', 'welcome1'];
  if (common.includes(password.toLowerCase())) return 'This password is too common, please choose another';
  return null;
}

// ─────────────────────────────────────────────────────────────
// Signed session tokens (HMAC-SHA256)
// ─────────────────────────────────────────────────────────────
const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
let cachedSecret = null;

export async function getAuthSecret(c, db) {
  const envSecret = c?.env?.AUTH_SECRET || (typeof process !== 'undefined' ? process.env?.AUTH_SECRET : undefined);
  if (envSecret) return envSecret;
  if (cachedSecret) return cachedSecret;

  // Fallback: generate once and persist in the database so tokens survive restarts.
  await db.execute('CREATE TABLE IF NOT EXISTS app_secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const row = await db.queryOne('SELECT value FROM app_secrets WHERE key = ?', ['auth_secret']);
  if (row?.value) {
    cachedSecret = row.value;
    return cachedSecret;
  }
  const generated = toB64Url(crypto.getRandomValues(new Uint8Array(48)));
  await db.execute('INSERT OR IGNORE INTO app_secrets (key, value) VALUES (?, ?)', ['auth_secret', generated]);
  const saved = await db.queryOne('SELECT value FROM app_secrets WHERE key = ?', ['auth_secret']);
  cachedSecret = saved.value;
  return cachedSecret;
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

export async function signToken(payload, secret) {
  const now = Math.floor(Date.now() / 1000);
  const body = toB64Url(enc.encode(JSON.stringify({ ...payload, iat: now, exp: now + TOKEN_TTL_SECONDS })));
  const sig = toB64Url(await hmac(secret, body));
  return `${body}.${sig}`;
}

/** Generates a 32-byte random URL-safe verification token and its SHA-256 hex/base64url hash for DB storage. */
export async function generateVerificationToken() {
  const rawBytes = crypto.getRandomValues(new Uint8Array(32));
  const token = toB64Url(rawBytes);
  const tokenHash = await hashOpaqueToken(token);
  return { token, tokenHash };
}

export async function hashOpaqueToken(token) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(String(token || '')));
  return toB64Url(new Uint8Array(digest));
}

export async function verifyToken(token, secret) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  try {
    const expected = await hmac(secret, body);
    if (!timingSafeEqual(expected, fromB64Url(sig))) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromB64Url(body)));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// Email validation (RFC syntax + reserved/disposable block + multi-resolver DNS MX + optional mailbox API)
// ─────────────────────────────────────────────────────────────
const EMAIL_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

const RESERVED_OR_FAKE_DOMAINS = new Set([
  'example.com', 'example.org', 'example.net', 'example.edu',
  'test.com', 'test.org', 'test.net', 'localhost', 'invalid.com',
  'domain.com', 'email.com', 'sample.com', 'fake.com', 'none.com'
]);

const RESERVED_TLDS = new Set([
  'test', 'example', 'invalid', 'localhost', 'local', 'internal', 'lan', 'home', 'arpa', 'onion'
]);

const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'guerrillamail.com', 'guerrillamail.net', 'guerrillamail.org', 'guerrillamailblock.com',
  '10minutemail.com', '10minutemail.net', 'tempmail.com', 'tempmail.net', 'temp-mail.org', 'temp-mail.io',
  'yopmail.com', 'yopmail.fr', 'yopmail.net', 'trashmail.com', 'trashmail.net', 'sharklasers.com',
  'getnada.com', 'dispostable.com', 'maildrop.cc', 'throwawaymail.com', 'fakeinbox.com', 'mintemail.com',
  'mohmal.com', 'emailondeck.com', 'tempail.com', 'burnermail.io', 'mailnesia.com', 'grr.la', 'pokemail.net',
  'spam4.me', 'mytemp.email', 'tempr.email', 'discard.email', 'discardmail.com', 'spambog.com',
  'mailcatch.com', 'inboxbear.com', 'getairmail.com', 'crazymailing.com', 'tmailor.com', 'internxt.com'
]);

export function isValidEmailFormat(email) {
  if (typeof email !== 'string') return false;
  const value = email.trim();
  if (!value || value.length > 254 || value.includes('..')) return false;
  const parts = value.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || local.length > 64 || local.startsWith('.') || local.endsWith('.')) return false;
  if (!domain || domain.length > 253 || domain.startsWith('.') || domain.endsWith('.')) return false;
  const tld = domain.split('.').pop().toLowerCase();
  if (RESERVED_TLDS.has(tld)) return false;
  return EMAIL_RE.test(value);
}

function isPublicRoutableIpv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some(n => n > 255)) return false;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a >= 224) return false;
  return true;
}

async function dohLookup(endpoint, name, type) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch(`${endpoint}?name=${encodeURIComponent(name)}&type=${type}`, {
      headers: { accept: 'application/dns-json' },
      signal: controller.signal
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function dnsQuery(name, type) {
  const primary = await dohLookup('https://cloudflare-dns.com/dns-query', name, type);
  if (primary && typeof primary.Status === 'number') return primary;
  return await dohLookup('https://dns.google/resolve', name, type);
}

async function checkMailboxProviderApi(email, env = {}) {
  const abstractKey = env?.ABSTRACT_EMAIL_API_KEY || (typeof process !== 'undefined' ? process.env?.ABSTRACT_EMAIL_API_KEY : '');
  if (abstractKey) {
    try {
      const res = await fetch(`https://emailvalidation.abstractapi.com/v1/?api_key=${encodeURIComponent(abstractKey)}&email=${encodeURIComponent(email)}`);
      if (res.ok) {
        const data = await res.json();
        if (data?.is_disposable_email?.value === true) {
          return { valid: false, reason: 'Disposable / temporary email addresses are not allowed' };
        }
        if (data?.deliverability === 'UNDELIVERABLE' || data?.is_smtp_valid?.value === false || data?.is_mx_found?.value === false) {
          return { valid: false, reason: 'This email address does not exist or cannot receive messages' };
        }
      }
    } catch {
      // Fall back to DNS MX verification + mandatory link confirmation
    }
  }

  const zbKey = env?.ZEROBOUNCE_API_KEY || (typeof process !== 'undefined' ? process.env?.ZEROBOUNCE_API_KEY : '');
  if (zbKey) {
    try {
      const res = await fetch(`https://api.zerobounce.net/v2/validate?api_key=${encodeURIComponent(zbKey)}&email=${encodeURIComponent(email)}`);
      if (res.ok) {
        const data = await res.json();
        if (['invalid', 'spamtrap', 'abuse', 'do_not_mail'].includes(String(data?.status || '').toLowerCase())) {
          return { valid: false, reason: 'This email address does not exist or cannot receive messages' };
        }
      }
    } catch {
      // Fall back to DNS MX verification + mandatory link confirmation
    }
  }
  return null;
}

/**
 * Strict email verification:
 * 1. RFC format, local/domain bounds, and reserved TLD/domain rejection
 * 2. Disposable / burner inbox rejection
 * 3. Live DNS MX (with Cloudflare + Google DoH fallback) proving the domain exists and accepts mail
 * 4. Optional live SMTP/mailbox API verification (when ABSTRACT_EMAIL_API_KEY or ZEROBOUNCE_API_KEY is set)
 */
export async function validateEmail(email, env = {}) {
  const normalized = (email || '').trim().toLowerCase();
  if (!isValidEmailFormat(normalized)) {
    return { valid: false, reason: 'Please enter a valid email address (e.g. name@domain.com)' };
  }
  const domain = normalized.split('@')[1];
  if (RESERVED_OR_FAKE_DOMAINS.has(domain)) {
    return { valid: false, reason: `"${domain}" is a reserved/placeholder domain. Please use a real email address.` };
  }
  if (DISPOSABLE_DOMAINS.has(domain)) {
    return { valid: false, reason: 'Disposable / temporary email addresses are not allowed' };
  }

  const dnsCheck = env?.EMAIL_DNS_CHECK ?? (typeof process !== 'undefined' ? process.env?.EMAIL_DNS_CHECK : undefined);
  if (dnsCheck === 'off') return { valid: true, normalized };

  const mx = await dnsQuery(domain, 'MX');
  if (!mx) {
    return { valid: false, reason: `Unable to verify email domain "${domain}". Please check the address and your connection.` };
  }
  if (mx.Status === 3) {
    return { valid: false, reason: `The email domain "${domain}" does not exist.` };
  }
  if (mx.Status !== 0) {
    return { valid: false, reason: `The email domain "${domain}" could not be verified as a valid mail domain.` };
  }

  const mxAnswers = (mx.Answer || []).filter(a => a.type === 15 && a.data);
  if (mxAnswers.length > 0) {
    // RFC 7505 "null MX" ("0 .") means the domain explicitly accepts no email.
    const validTargets = mxAnswers.filter(a => {
      const parts = String(a.data).trim().split(/\s+/);
      const target = (parts[1] || '').replace(/\.$/, '');
      return target.length > 0 && target.includes('.');
    });
    if (validTargets.length === 0) {
      return { valid: false, reason: `The domain "${domain}" does not accept incoming email.` };
    }
  } else {
    // No MX record: RFC 5321 only permits fallback if a public routable A record exists.
    const a = await dnsQuery(domain, 'A');
    const routableA = (a?.Answer || []).filter(r => r.type === 1 && isPublicRoutableIpv4(r.data));
    if (routableA.length === 0) {
      return { valid: false, reason: `The domain "${domain}" has no mail server and cannot receive email.` };
    }
  }

  const apiResult = await checkMailboxProviderApi(normalized, env);
  if (apiResult && !apiResult.valid) {
    return apiResult;
  }

  return { valid: true, normalized };
}

// ─────────────────────────────────────────────────────────────
// Rate limiting (per isolate / process, sliding window)
// ─────────────────────────────────────────────────────────────
const buckets = new Map();

export function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  const entry = buckets.get(key);
  if (!entry || now - entry.start > windowMs) {
    buckets.set(key, { start: now, count: 1 });
    return { allowed: true, retryAfter: 0 };
  }
  entry.count += 1;
  if (entry.count > limit) {
    return { allowed: false, retryAfter: Math.ceil((entry.start + windowMs - now) / 1000) };
  }
  return { allowed: true, retryAfter: 0 };
}

export function resetRateLimit(key) {
  buckets.delete(key);
}

export function clientIp(c) {
  return (
    c.req.header('CF-Connecting-IP') ||
    (c.req.header('X-Forwarded-For') || '').split(',')[0].trim() ||
    'local'
  );
}

// ─────────────────────────────────────────────────────────────
// Input sanitising helpers
// ─────────────────────────────────────────────────────────────
export function cleanStr(value, max = 500) {
  if (value === undefined || value === null) return '';
  return String(value).trim().slice(0, max);
}

/** Allows https URLs and inline uploaded images. Returns '' for anything else. */
export function safeImageUrl(value, maxLen = 3_000_000) {
  if (typeof value !== 'string') return '';
  const v = value.trim();
  if (!v || v.length > maxLen) return '';
  if (/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(v)) return v;
  if (/^https:\/\/[^\s"'<>]+$/i.test(v)) return v;
  return '';
}

/** Only http(s) URLs (blocks javascript:, data:text/html, etc. in iframes/videos). */
export function safeHttpUrl(value, maxLen = 2048) {
  if (typeof value !== 'string') return '';
  const v = value.trim();
  if (!v || v.length > maxLen) return '';
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : '';
  } catch {
    return '';
  }
}

export function safeVideoUrl(value) {
  if (typeof value !== 'string') return '';
  const v = value.trim();
  if (/^data:video\/(mp4|webm|ogg|quicktime);base64,[A-Za-z0-9+/=]+$/i.test(v) && v.length < 15_000_000) return v;
  return safeHttpUrl(v);
}

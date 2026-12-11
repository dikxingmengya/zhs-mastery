// Shared guards for the local HTTP service.
// Kept dependency-free so the same rules can be unit-tested with `node --test`.

export const SECRET_MASK = '******';
export const DEFAULT_PORT = 39217;
export const RUN_MODES = Object.freeze(['mastery', 'video', 'both']);
export const MAX_SECRET_LEN = 4096;
export const MAX_TEXT_LEN = 2048;

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Return only recognized config fields, with both secrets masked.
 * Unknown legacy fields stay on disk (callers keep them in the full config)
 * but are never exposed by state/SSE/API responses.
 */
export function redactConfig(config, recognizedKeys = []) {
  const source = config || {};
  const out = {};
  const keys = Array.isArray(recognizedKeys) ? recognizedKeys : [];
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) out[key] = source[key];
  }
  out.pass = source.pass ? SECRET_MASK : '';
  out.apiKey = source.apiKey ? SECRET_MASK : '';
  return out;
}

/** Mask known secret values plus common API-key shapes in a log/error string. */
export function redactText(value, secrets = []) {
  let text = String(value == null ? '' : value);
  const list = [...new Set(
    (Array.isArray(secrets) ? secrets : [])
      .filter((s) => typeof s === 'string' && s.length >= 3)
  )].sort((a, b) => b.length - a.length);
  for (const secret of list) text = text.split(secret).join('***');
  // Belt and braces: never emit a bearer-looking key even if it was not in config.
  text = text.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***');
  return text;
}

export function parsePort(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
  }
  const text = String(value == null ? '' : value).trim();
  if (!/^\d{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

export function normalizeRunMode(value) {
  return RUN_MODES.includes(value) ? value : null;
}

/**
 * Parse the documented CLI. Only these flags are accepted:
 *   --api-only, --data-dir <dir>, --port <1-65535>, --help/-h, --version/-v
 * `--flag=value` is accepted for value flags.
 */
export function parseCliArgs(argv) {
  const out = {
    apiOnly: false,
    dataDir: null,
    port: DEFAULT_PORT,
    help: false,
    version: false,
  };
  const args = Array.isArray(argv) ? argv.slice(2) : [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    if (arg === '--version' || arg === '-v') { out.version = true; continue; }
    if (arg === '--api-only') { out.apiOnly = true; continue; }
    if (arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[++i];
      if (!value || (arg === '--data-dir' && value.startsWith('--'))) {
        return { error: '--data-dir 需要一个目录参数' };
      }
      out.dataDir = value;
      continue;
    }
    if (arg === '--port' || arg.startsWith('--port=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[++i];
      const port = parsePort(value);
      if (port === null) return { error: '--port 需要 1-65535 之间的整数' };
      out.port = port;
      continue;
    }
    return { error: '未知参数: ' + arg };
  }
  return out;
}

/** Exact loopback authorities accepted in the Host header for this bound port. */
export function allowedHosts(port) {
  const hosts = new Set(['127.0.0.1:' + port, 'localhost:' + port]);
  // Browsers omit the default http port from Host and serialized Origin.
  if (Number(port) === 80) {
    hosts.add('127.0.0.1');
    hosts.add('localhost');
  }
  return hosts;
}

export function isAllowedHost(hostHeader, port) {
  if (typeof hostHeader !== 'string' || !hostHeader) return false;
  return allowedHosts(port).has(hostHeader.toLowerCase());
}

/** Origin must be a bare loopback http origin on the same port. */
export function isAllowedOrigin(origin, port) {
  if (typeof origin !== 'string' || !origin) return false;
  let url;
  try { url = new URL(origin); } catch (e) { return false; }
  if (url.protocol !== 'http:') return false;
  if (url.username || url.password) return false;
  if (url.pathname !== '/' || url.search || url.hash) return false;
  return isAllowedHost(url.host, port);
}

export function isLoopbackHttpUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:'
      && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  } catch (e) { return false; }
}

/** Only a live desktop owner (matching pid + loopback URL) may be reactivated. */
export function shouldReactivateDesktop(meta, ping, requestedApiOnly) {
  if (requestedApiOnly) return false;
  if (!meta || meta.apiOnly !== false) return false;
  if (!ping || ping.apiOnly !== false) return false;
  if (!Number.isInteger(meta.pid) || ping.pid !== meta.pid) return false;
  return isLoopbackHttpUrl(ping.url);
}

/**
 * DNS-rebinding + cross-site protection for every local route.
 * Local CLI/tray clients send no Origin and no Sec-Fetch-Site, so they still work.
 */
export function checkRequestTrust(headers, port) {
  const h = headers || {};
  if (!isAllowedHost(h.host, port)) {
    return { ok: false, status: 403, reason: '拒绝访问：Host 不是本机回环地址（可能为 DNS 重绑定）' };
  }
  const site = h['sec-fetch-site'];
  if (site && !['same-origin', 'none'].includes(String(site).toLowerCase())) {
    return { ok: false, status: 403, reason: '拒绝访问：跨站请求被阻止' };
  }
  const origin = h.origin;
  if (origin !== undefined && origin !== '' && !isAllowedOrigin(origin, port)) {
    return { ok: false, status: 403, reason: '拒绝访问：Origin 不是本机同源地址' };
  }
  return { ok: true };
}

/** Single exclusive browser-operation slot (run/login/scan). */
export function createOpGuard() {
  let token = null;
  return {
    begin(name) {
      if (token) {
        const err = new Error('已有操作进行中：' + token.name);
        err.status = 409;
        err.code = 'BUSY';
        throw err;
      }
      token = Object.freeze({ name: String(name || 'operation'), startedAt: Date.now() });
      return token;
    },
    end(candidate) {
      if (candidate && token === candidate) token = null;
    },
    get current() { return token; },
    isBusy() { return !!token; },
  };
}

function coerceText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function coerceNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Validate a /api/config patch against the known defaults.
 * Unknown keys are ignored (legacy tolerance); the mask sentinel preserves secrets.
 */
export function validateConfigPatch(patch, defaults) {
  if (!isPlainObject(patch)) return { ok: false, error: '请求体必须是 JSON 对象' };
  if (!isPlainObject(defaults)) return { ok: false, error: '服务配置不可用' };
  const clean = {};
  for (const key of Object.keys(patch)) {
    if (!Object.prototype.hasOwnProperty.call(defaults, key)) continue;
    const value = patch[key];
    if (key === 'pass' || key === 'apiKey') {
      if (value === SECRET_MASK) continue;
      if (typeof value !== 'string') return { ok: false, error: key + ' 必须是字符串' };
      if (value.length > MAX_SECRET_LEN) return { ok: false, error: key + ' 过长' };
      clean[key] = value;
      continue;
    }
    const fallback = defaults[key];
    if (typeof fallback === 'boolean') {
      if (typeof value !== 'boolean') return { ok: false, error: key + ' 必须是布尔值' };
      clean[key] = value;
      continue;
    }
    if (typeof fallback === 'number') {
      const n = coerceNumber(value);
      if (n === null) return { ok: false, error: key + ' 必须是数字' };
      if (key === 'rate' && (n < 0.5 || n > 4)) return { ok: false, error: 'rate 必须在 0.5-4 之间' };
      if (key === 'workers' && (!Number.isInteger(n) || n < 1 || n > 6)) return { ok: false, error: 'workers 必须是 1-6 的整数' };
      if (key === 'maxAttempts' && (!Number.isInteger(n) || n < 1 || n > 8)) return { ok: false, error: '每个知识点最多可设置 1–8 轮' };
      if (key === 'limit' && (!Number.isInteger(n) || n < 0 || n > 100000)) return { ok: false, error: 'limit 必须是 0-100000 的整数' };
      clean[key] = n;
      continue;
    }
    if (typeof fallback === 'string') {
      const text = coerceText(value);
      if (text === null) return { ok: false, error: key + ' 必须是字符串' };
      if (text.length > MAX_TEXT_LEN) return { ok: false, error: key + ' 过长' };
      if (key === 'mode' && normalizeRunMode(text) === null) {
        return { ok: false, error: 'mode 必须是 mastery / video / both' };
      }
      if (key === 'reasoning' && !['off', 'low', 'high', 'max'].includes(text)) {
        return { ok: false, error: 'reasoning 必须是 off / low / high / max' };
      }
      clean[key] = text;
      continue;
    }
  }
  return { ok: true, patch: clean };
}

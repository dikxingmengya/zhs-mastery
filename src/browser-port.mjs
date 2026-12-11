import path from 'node:path';

export function devToolsActivePortPath(profileDir) {
  return path.join(profileDir, 'DevToolsActivePort');
}

/** Parse Chromium's profile-owned DevToolsActivePort file: port + browser WS path. */
export function parseDevToolsActivePort(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  const portText = (lines[0] || '').trim();
  if (!/^\d{1,5}$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const wsPath = (lines[1] || '').trim();
  if (!wsPath.startsWith('/devtools/')) return null;
  return { port, wsPath };
}

function effectivePort(url) {
  if (url.port) return Number(url.port);
  return url.protocol === 'ws:' ? 80 : 443;
}

/** The endpoint must be a loopback ws URL on the port claimed by the owned profile. */
export function isLoopbackWsUrl(value, port, expectedPath) {
  if (typeof value !== 'string' || !value) return false;
  let url;
  try { url = new URL(value); } catch (e) { return false; }
  if (url.protocol !== 'ws:') return false;
  if (url.username || url.password) return false;
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') return false;
  if (effectivePort(url) !== Number(port)) return false;
  if (expectedPath && url.pathname !== expectedPath) return false;
  return true;
}

export function isOwnedDevToolsVersion(info, port, wsPath) {
  return !!info && isLoopbackWsUrl(info.webSocketDebuggerUrl, port, wsPath);
}

import { isLoopbackWsUrl } from './browser-port.mjs';

// 极简 CDP 客户端 + 页面操作helpers
export class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
  static async connect(port, targetId) {
    if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) {
      throw new Error('invalid CDP port');
    }
    if (targetId !== undefined && (typeof targetId !== 'string' || !targetId)) throw new Error('invalid CDP target id');
    const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    const pages = list.filter(t => t.type === 'page');
    const page = targetId ? pages.find(t => t.id === targetId) : pages[0];
    if (!page) throw new Error('no matching page');
    if (!isLoopbackWsUrl(page.webSocketDebuggerUrl, port)) throw new Error('unexpected CDP target endpoint');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const c = new CDP(ws);
    c.targetId = page.id;
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && c.pending.has(m.id)) {
        const p = c.pending.get(m.id); c.pending.delete(m.id);
        m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
      } else if (m.method && c.onEvent) c.onEvent(m);
    };
    ws.onclose = () => {
      for (const pending of c.pending.values()) pending.rej(new Error('浏览器页面连接已断开'));
      c.pending.clear();
    };
    // 无头/后台标签页会被 Chromium 降频, SPA 可能一直停在骨架屏
    try { await c.send('Emulation.setFocusEmulationEnabled', { enabled: true }, 5000); } catch (e) {}
    try { await c.send('Page.bringToFront', {}, 5000); } catch (e) {}
    return c;
  }
  send(method, params = {}, timeoutMs = 45000) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error('CDP 超时: ' + method));
      }, timeoutMs);
      this.pending.set(id, {
        res: (v) => { clearTimeout(timer); res(v); },
        rej: (e) => { clearTimeout(timer); rej(e); },
      });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); rej(e); }
    });
  }
  async eval(expression, timeoutMs) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, timeoutMs);
    if (r.exceptionDetails) throw new Error(String(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails)).slice(0, 200));
    return r.result ? r.result.value : undefined;
  }
  async goto(url, waitMs = 3000) {
    await this.send('Page.enable', {}, 15000);
    try { await this.send('Emulation.setFocusEmulationEnabled', { enabled: true }, 4000); } catch (e) {}
    await this.send('Page.navigate', { url }, 20000);
    try { await this.send('Page.bringToFront', {}, 4000); } catch (e) {}
    await sleep(waitMs);
    // 导航失败会停在 chrome-error://, 重载一次兜底
    let cur = '';
    try { cur = await this.eval('location.href'); } catch (e) {}
    if (typeof cur === 'string' && cur.indexOf('chrome-error') === 0) {
      try { await this.send('Page.reload', {}, 15000); } catch (e) {}
      await sleep(waitMs);
      try { cur = await this.eval('location.href'); } catch (e) {}
      if (typeof cur === 'string' && cur.indexOf('chrome-error') === 0) {
        throw new Error('页面加载失败: ' + String(url).slice(0, 80));
      }
    }
  }
  async clickText(text, exact = true) {
    const expr = '(() => { const t = ' + JSON.stringify(text) + '; const all = [...document.querySelectorAll("a,button,span,div,li,p,label")]; const cands = all.filter(e => { const s = (e.textContent || "").trim(); if (!s) return false; if (' + (exact ? 's !== t' : 's.indexOf(t) < 0') + ') return false; const r = e.getBoundingClientRect(); if (r.width < 4 || r.height < 4) return false; const st = getComputedStyle(e); if (st.visibility === "hidden" || st.display === "none" || Number(st.opacity) < 0.1) return false; return true; }); if (!cands.length) return false; cands.sort((a, b) => { const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect(); return ra.width * ra.height - rb.width * rb.height; }); const el = cands[0]; try { el.scrollIntoView({ block: "center" }); } catch (e) {} el.click(); return true; })()';
    return this.eval(expr);
  }
  close() { try { this.ws.close(); } catch (e) {} }
}
export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function waitFor(fn, timeoutMs = 15000, intervalMs = 500) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch (e) {}
    await sleep(intervalMs);
  }
  return null;
}

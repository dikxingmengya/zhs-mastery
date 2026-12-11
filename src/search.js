// 联网搜索: 优先用 DeepSeek 自带的联网能力(同一个 API Key), 失败再退回 Bing 抓取
const cache = new Map();

function decode(s) {
  return String(s || '')
    .replace(/<\/?[^>]+>/g, ' ')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cacheGet(q) { return cache.get(q); }
function cacheSet(q, v) {
  cache.set(q, v);
  if (cache.size > 200) cache.delete(cache.keys().next().value);
}

async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

// DeepSeek 官方搜索端点(若账号/接口支持)
async function deepseekSearch(query, cfg) {
  const base = String(cfg.baseUrl || '').replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (!base || !cfg.apiKey) return null;
  const tryUrls = [base + '/search', base + '/web_search'];
  for (const url of tryUrls) {
    try {
      const res = await withTimeout(fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
        body: JSON.stringify({ query, q: query, limit: 4 }),
      }), 8000);
      if (!res.ok) continue;
      const data = await res.json();
      const arr = data.results || data.data || data.items || (data.choices && data.choices[0] && data.choices[0].message ? null : null);
      if (Array.isArray(arr) && arr.length) {
        return arr.slice(0, 4).map(x => ({
          title: x.title || x.name || '',
          snippet: x.snippet || x.content || x.text || x.summary || '',
        })).filter(x => x.snippet);
      }
    } catch (e) { /* 下一个 */ }
  }
  return null;
}

// DeepSeek 对话接口的联网工具(部分兼容端点支持)
async function deepseekToolSearch(query, cfg) {
  const base = String(cfg.baseUrl || '').replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (!base || !cfg.apiKey) return null;
  try {
    const res = await withTimeout(fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
      body: JSON.stringify({
        model: cfg.model || 'deepseek-flash',
        messages: [{ role: 'user', content: '搜索并简要总结: ' + query }],
        tools: [{ type: 'web_search' }],
        stream: false,
      }),
    }), 15000);
    if (!res.ok) return null;
    const data = await res.json();
    const txt = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
    if (txt && txt.length > 30) return [{ title: 'DeepSeek 联网搜索', snippet: String(txt).slice(0, 1200) }];
  } catch (e) { /* ignore */ }
  return null;
}

async function bingSearch(query) {
  const out = [];
  try {
    const url = 'https://www.bing.com/search?q=' + encodeURIComponent(query) + '&setlang=zh-CN&ensearch=0';
    const res = await withTimeout(fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
    }), 6000);
    const html = await res.text();
    const blocks = html.split('<li class="b_algo"').slice(1);
    for (const b of blocks) {
      const m = b.match(/<h2[^>]*>([\s\S]*?)<\/h2>/);
      const p = b.match(/<p[^>]*>([\s\S]*?)<\/p>/);
      const snippet = decode(p ? p[1] : '');
      if (snippet.length > 12) out.push({ title: decode(m ? m[1] : ''), snippet });
      if (out.length >= 4) break;
    }
  } catch (e) { /* ignore */ }
  return out;
}

export async function searchWeb(query, cfg = {}) {
  const q = String(query || '').slice(0, 120).trim();
  if (!q) return { source: 'none', hits: [] };
  const cached = cacheGet(q);
  if (cached) return cached;

  let result = null;
  const ds = await deepseekSearch(q, cfg);
  if (ds && ds.length) result = { source: 'deepseek', hits: ds };
  if (!result) {
    const tool = await deepseekToolSearch(q, cfg);
    if (tool && tool.length) result = { source: 'deepseek-tool', hits: tool };
  }
  if (!result) {
    const bing = await bingSearch(q);
    if (bing.length) result = { source: 'bing', hits: bing };
  }
  if (!result) result = { source: 'none', hits: [] };
  cacheSet(q, result);
  return result;
}

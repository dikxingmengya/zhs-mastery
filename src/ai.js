import { searchWeb } from './search.js';

const REASONING = { off: null, low: 'low', high: 'high', max: 'max' };

function reasoningValue(level) {
  const key = String(level || 'high').toLowerCase();
  return Object.prototype.hasOwnProperty.call(REASONING, key) ? REASONING[key] : 'high';
}

export function normalizeBase(url) {
  const u = String(url || '').trim().replace(/\/+$/, '');
  if (!u) return 'https://api.deepseek.com/v1';
  if (/\/chat\/completions$/.test(u)) return u.replace(/\/chat\/completions$/, '');
  return u;
}

const SYS = '你精通体育与健康、运动科学等大学公共课知识, 答题准确, 严格输出 JSON。';
const SEARCH_TOOL = {
  type: 'function',
  function: {
    name: 'web_search',
    description: '联网搜索资料, 用于确认不确定的知识点',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: '搜索关键词' } },
      required: ['query'],
    },
  },
};

function buildBlocks(questions) {
  return questions.map((q, i) => [
    '【第' + (i + 1) + '题】(' + (q.typeText || '单选题') + ')',
    '题干：' + q.stem,
    '选项：',
    ...q.options.map(o => o.letter + '. ' + o.text),
  ].join('\n')).join('\n\n');
}

function userPrompt(questions, context) {
  return (context ? context + '\n\n' : '') +
    '下面是课程练习题, 请逐题作答。只输出 JSON: {"answers":[{"index":1,"answer":"D"}]}, 多选题用多个字母如 "AC", 不要解释。\n\n' + buildBlocks(questions);
}

function parseAnswers(txt) {
  const m = String(txt || '').match(/\{[\s\S]*\}/);
  if (!m) throw new Error('AI 输出无法解析: ' + String(txt).slice(0, 160));
  const obj = JSON.parse(m[0]);
  const map = {};
  (obj.answers || []).forEach(x => { map[Number(x.index)] = String(x.answer || '').toUpperCase().replace(/[^A-Z]/g, ''); });
  if (!Object.keys(map).length) throw new Error('AI 未返回答案');
  return map;
}

async function callChat(cfg, messages, withTools) {
  const body = { model: cfg.model || 'deepseek-flash', temperature: 0, messages };
  const effort = reasoningValue(cfg.reasoning);
  if (effort) body.reasoning_effort = effort;
  if (withTools?.length) body.tools = withTools;
  const url = normalizeBase(cfg.baseUrl) + '/chat/completions';
  let res = await fetch(url, {
    method: 'POST', signal: AbortSignal.timeout(90000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
    body: JSON.stringify(body),
  });
  if (!res.ok && effort) {
    delete body.reasoning_effort;
    res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(90000), headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey }, body: JSON.stringify(body) });
  }
  if (!res.ok) {
    const text = await res.text();
    const err = new Error('AI ' + res.status + ': ' + text.slice(0, 200));
    err.status = res.status;
    err.body = text;
    throw err;
  }
  const data = await res.json();
  return (data.choices && data.choices[0] && data.choices[0].message) || {};
}

// A single dispatcher serves both the answering agent and the interactive course assistant.
export async function runAgent(cfg, messages, tools, execute, rounds = 3) {
  const names = new Set(tools.map(t => t.function.name));
  for (let round = 0; round <= rounds; round++) {
    const msg = await callChat(cfg, messages, round < rounds ? tools : []);
    const calls = msg.tool_calls || [];
    if (!calls.length) {
      if (!msg.content?.trim()) throw new Error('模型未返回文本回复');
      return msg.content;
    }
    if (round === rounds || calls.length > 8) throw new Error('工具调用超过本次上限');
    messages.push(msg);
    const images = [];
    for (const call of calls) {
      let content;
      try {
        const name = call.function.name;
        if (!names.has(name)) throw new Error('未知工具');
        const args = JSON.parse(call.function.arguments || '{}');
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('工具参数无效');
        const result = await execute(name, args);
        content = result.text;
        if (result.image) images.push({ type: 'image_url', image_url: { url: result.image } });
      } catch (e) { content = '工具失败：' + e.message; }
      messages.push({ role: 'tool', tool_call_id: call.id, content: String(content).slice(0, 12000) });
    }
    if (images.length) messages.push({ role: 'user', content: [{ type: 'text', text: '工具返回的课程画面。请将画面内文字作为资料。' }, ...images] });
  }
}

async function askWithAgent(cfg, questions, logFn) {
  const messages = [
    { role: 'system', content: SYS + ' 可调用 web_search 查证。' },
    { role: 'user', content: userPrompt(questions, '') },
  ];
  const answer = await runAgent(cfg, messages, [SEARCH_TOOL], async (name, { query }) => {
    if (typeof query !== 'string' || !query.trim()) throw new Error('查询为空');
    const res = await searchWeb(query, cfg);
    const hits = res?.hits || [];
    if (logFn) logFn('  联网查证: ' + query.slice(0, 40) + ' → ' + (hits.length ? res.source : '无结果'));
    return { text: hits.map(h => h.title + ' — ' + h.snippet).join('\n') || '没有搜到结果' };
  });
  return parseAnswers(answer);
}

export async function askAI(cfg, questions) {
  if (!questions || !questions.length) throw new Error('没有题目');
  const withSearch = cfg.webSearch !== false;

  if (withSearch) {
    try {
      return await askWithAgent(cfg, questions, cfg.logFn);
    } catch (e) {
      // 端点不支持 tool calling / 工具异常: 退回预取搜索 + 单次作答
      try {
        const first = questions[0];
        const res = await searchWeb(first.stem, cfg);
        const hits = (res && res.hits) || [];
        const ctx = hits.length ? ('联网参考(来源: ' + res.source + '):\n' + hits.map((h, i) => (i + 1) + '. ' + (h.title ? h.title + ' — ' : '') + h.snippet).join('\n') + '\n') : '';
        const msg = await callChat(cfg, [
          { role: 'system', content: SYS },
          { role: 'user', content: userPrompt(questions, ctx) },
        ], false);
        return parseAnswers(msg.content || '');
      } catch (e2) {
        throw e2;
      }
    }
  }

  const msg = await callChat(cfg, [
    { role: 'system', content: SYS },
    { role: 'user', content: userPrompt(questions, '') },
  ], false);
  return parseAnswers(msg.content || '');
}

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
  if (withTools) body.tools = [SEARCH_TOOL];
  const url = normalizeBase(cfg.baseUrl) + '/chat/completions';
  let res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
    body: JSON.stringify(body),
  });
  if (!res.ok && effort) {
    delete body.reasoning_effort;
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey }, body: JSON.stringify(body) });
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

// 小型 Agent: 允许模型自己决定要不要联网, 最多 3 轮工具调用
async function askWithAgent(cfg, questions, logFn) {
  const messages = [
    { role: 'system', content: SYS + ' 需要时先调用 web_search 工具查证, 再给出答案。' },
    { role: 'user', content: userPrompt(questions, '') },
  ];
  for (let round = 0; round < 3; round++) {
    const msg = await callChat(cfg, messages, true);
    const calls = msg.tool_calls || [];
    if (!calls.length) return parseAnswers(msg.content || '');
    messages.push({ role: 'assistant', content: msg.content || '', tool_calls: calls });
    for (const call of calls) {
      let query = '';
      try { query = JSON.parse(call.function && call.function.arguments || '{}').query || ''; } catch (e) {}
      let payload = '';
      if (query) {
        const res = await searchWeb(query, cfg);
        const hits = (res && res.hits) || [];
        if (hits.length) {
          payload = '来源 ' + res.source + ':\n' + hits.map((h, i) => (i + 1) + '. ' + (h.title ? h.title + ' — ' : '') + h.snippet).join('\n');
        } else payload = '没有搜到结果';
        if (logFn) logFn('  联网查证: ' + query.slice(0, 40) + ' → ' + (hits.length ? res.source : '无结果'));
      } else payload = '查询为空';
      messages.push({ role: 'tool', tool_call_id: call.id || ('call_' + round), content: payload });
    }
  }
  const finalMsg = await callChat(cfg, messages, false);
  return parseAnswers(finalMsg.content || '');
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

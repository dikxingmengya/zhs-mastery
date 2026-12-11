import fs from 'node:fs';
import crypto from 'node:crypto';

// 题干 -> 正确答案 的本地缓存: 交卷后缓存本卷所有题目, 第二轮起直接复用.
// 除了字母, 还保存正确选项的「文本」, 因为部分试卷的选项顺序会变.

export function normalizeStem(stem) {
  return String(stem || '')
    .replace(/^\s*\d+[.、]\s*(单选题|多选题|判断题|填空题)?\s*/, '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[（）()【】\[\]"'"'']/g, '')
    .trim();
}

export function stemKey(stem) {
  const s = normalizeStem(stem);
  if (s.length < 4) return '';
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

function normText(t) {
  return String(t || '').replace(/[\s\u3000]+/g, '').replace(/[（）()【】\[\]"'"'']/g, '').trim();
}

export class AnswerCache {
  constructor(file) {
    this.file = file;
    this.map = {};
    this.load();
  }
  load() {
    try { this.map = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch (e) { this.map = {}; }
    if (typeof this.map !== 'object' || Array.isArray(this.map)) this.map = {};
  }
  save() {
    try { fs.writeFileSync(this.file, JSON.stringify(this.map, null, 2), 'utf8'); } catch (e) { /* ignore */ }
  }

  // 返回 { letters, texts } 或 undefined
  get(stem) {
    const k = stemKey(stem);
    if (!k || !this.map[k]) return undefined;
    const v = this.map[k];
    if (typeof v === 'string') return { letters: v, texts: [] }; // 兼容旧格式
    return { letters: String(v.a || ''), texts: Array.isArray(v.t) ? v.t : [] };
  }

  // options: [{letter, text}] 当前试卷的选项, 用于把缓存的文本映射回字母
  resolve(stem, options) {
    const hit = this.get(stem);
    if (!hit || !hit.letters) return '';
    if (!Array.isArray(options) || !options.length || hit.texts.length !== hit.letters.length) return '';
    const letters = [];
    for (const txt of hit.texts) {
      const matches = options.filter(opt => normText(opt.text) === normText(txt));
      if (matches.length !== 1 || letters.includes(matches[0].letter)) return '';
      letters.push(matches[0].letter);
    }
    return letters.join('');
  }

  set(stem, letters, options) {
    const k = stemKey(stem);
    const a = String(letters || '').toUpperCase().replace(/[^A-Z]/g, '');
    if (!k || !a) return false;
    const texts = [];
    if (Array.isArray(options)) {
      for (const ch of a.split('')) {
        const opt = options.find(o => String(o.letter).toUpperCase() === ch);
        if (opt && opt.text) texts.push(String(opt.text));
      }
    }
    const next = { a, t: texts };
    const prev = this.map[k];
    if (prev && typeof prev === 'object' && prev.a === a && JSON.stringify(prev.t || []) === JSON.stringify(texts)) return false;
    this.map[k] = next;
    this.save();
    return true;
  }

  del(stem) {
    const k = stemKey(stem);
    if (!k || !this.map[k]) return false;
    delete this.map[k];
    this.save();
    return true;
  }
  size() { return Object.keys(this.map).length; }
  clear() { this.map = {}; this.save(); }
}

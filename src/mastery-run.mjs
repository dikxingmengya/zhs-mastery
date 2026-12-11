import { redactText } from './guards.mjs';

export function selectWork(scan, options, limit) {
  if (!options) return limit > 0 ? scan.todo.slice(0, limit) : scan.todo;
  const selected = new Set(options.pointIds);
  return scan.todo.filter(point => selected.has(point.id));
}

export function recordScore(row, correct, total) {
  const valid = Number.isInteger(correct) && Number.isInteger(total) && total > 0 && correct >= 0 && correct <= total;
  row.lastScore = valid ? { correct, total } : null;
  if (row.attempt === 1 && !Object.hasOwn(row, 'firstScore')) row.firstScore = row.lastScore;
}

export function firstRoundStats(results) {
  const stats = { correct: 0, total: 0, missing: 0 };
  for (const row of results) {
    if (row.firstScore) {
      stats.correct += row.firstScore.correct;
      stats.total += row.firstScore.total;
    } else if (row.attempt > 1 || row.status !== '进行中') {
      stats.missing++;
    }
  }
  return stats;
}

export function faultSummary(row, version, credentials) {
  const text = [
    'ZhsMastery ' + version, row.title, '第 ' + row.attempt + ' 轮 · ' + row.status,
    '阶段：' + row.stage, row.error || '提交后未读到掌握度', ...row.trace,
  ].join('\n');
  let masked = text;
  for (const value of credentials.filter(Boolean).sort((a, b) => b.length - a.length)) {
    masked = masked.split(value).join('***');
  }
  return redactText(masked);
}

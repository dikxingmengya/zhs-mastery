import fs from 'node:fs';
import path from 'node:path';

/**
 * Persist JSON via a temp file in the same directory + atomic rename.
 * Returns {ok:true} only after the replace succeeds; the previous file is
 * untouched on failure.
 */
export function saveConfigAtomic(filePath, config) {
  const dir = path.dirname(filePath);
  const tmp = path.join(
    dir,
    '.' + path.basename(filePath) + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
  );
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(config, null, 2) + '\n', 'utf8');
    try { fs.fsyncSync(fd); } catch (e) { /* best effort */ }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
    return { ok: true };
  } catch (e) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (err) { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch (err) { /* ignore */ }
    return { ok: false, error: e.message };
  }
}

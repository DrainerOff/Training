// app/css/app.css must parse as written: a lost «}» (it happened when two blocks were merged in v1.9.0)
// makes the browser drop every rule after it without an error, so the screen silently loses its styles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CSS = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../app/css/app.css'), 'utf8');

test('app.css: every «{» has its «}», outside comments and strings', () => {
  const text = CSS.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')).replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (s) => s.replace(/[^\n]/g, ' '));
  const open = [];
  text.split('\n').forEach((line, i) => {
    for (const ch of line) {
      if (ch === '{') open.push(i + 1);
      else if (ch === '}') {
        assert.ok(open.length, `line ${i + 1}: «}» without «{»`);
        open.pop();
      }
    }
  });
  assert.deepEqual(open, [], `«{» never closed, opened on line(s) ${open.join(', ')}`);
});

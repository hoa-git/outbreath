// Guards for page behaviour that has no browser test.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('the hidden attribute beats class display rules (consent, booth and review must never show together)', () => {
  const css = fs.readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
});

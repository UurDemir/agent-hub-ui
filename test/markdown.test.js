import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// public/ holds classic browser scripts, so take just the renderer (and esc) out of them.
const read = (f) => readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');
const escLine = /^const esc = .*$/m.exec(read('app.js'))[0];
const renderer = /^function inlineMd[^]*?(?=^\/\* -+ data)/m.exec(read('projects.js'))[0];
const md = vm.runInNewContext(`${escLine}\n${renderer}\nmd`);

test('markdown lists keep their own numbers when text splits them', () => {
  const html = md('6. **Stats.** a\n\n**Codex**\n7. **Frames.** b\n   more\n\n8. c\n   - nested');
  assert.match(html, /<li value="6"[^>]*><b>Stats\.<\/b> a<\/li>/);
  assert.match(html, /<p><b>Codex<\/b><\/p><ol class="md-list"><li value="7"[^>]*><b>Frames\.<\/b> b\nmore<\/li><li value="8"/);
  assert.match(html, /<li style="[^"]*list-style-type:disc">nested<\/li><\/ol>$/);
});

test('markdown leaves * alone inside code, links and globs', () => {
  assert.equal(md('**Use `src/**/*.js` or `**/x`** now'), '<p><b>Use <code>src/**/*.js</code> or <code>**/x</code></b> now</p>');
  assert.equal(md('*.js and *.css'), '<p>*.js and *.css</p>');
  assert.match(md('[a *b*](https://x.y/*q*)'), /<a href="https:\/\/x\.y\/\*q\*" target="_blank" rel="noopener">a <i>b<\/i><\/a>/);
  assert.equal(md('a\0' + '0\0 `x`'), '<p>a0 <code>x</code></p>');
});

test('markdown output is escaped and only links to http(s)', () => {
  for (const src of ['<img src=x onerror=alert(1)>', '`<img>`', '# <img>', '- <img>', '> <img>', '|<img>|', '```\n<img>', '[<img>](https://x"><img>)']) {
    assert.ok(!md(src).includes('<img'), src);
  }
  assert.ok(!md('[x](javascript:alert(1))').includes('<a'));
  assert.ok(!/href="[^"]*"[^>]*onx/.test(md('[x](https://a"onx=1)')));
});

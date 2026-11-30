// Guards the Usage → 消费 trend card: it must be the line chart, and every class
// its renderer emits must have a stylesheet rule. A silent revert to the old
// unstyled bar markup is what made the card lose its styling before.
// Run: node --test tests/usage_trend.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const app = read('static/app.js');
const css = read('static/app.css');

function functionBody(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(open, i + 1);
  }
  throw new Error(`${name} is unterminated`);
}

test('the usage card renders the line chart, not the removed bar markup', () => {
  const body = functionBody(app, 'renderMagpieUsage');
  assert.match(body, /renderUsageTrend\(d\)/, 'renderMagpieUsage must call renderUsageTrend');
  assert.doesNotMatch(body, /mp-bar-col|mp-bar-fill|mp-bar-label/, 'the unstyled bar markup must stay gone');
});

test('every class the trend renderer emits has a stylesheet rule', () => {
  const body = functionBody(app, 'renderUsageTrend');
  const emitted = new Set();
  for (const match of body.matchAll(/class="([^"]+)"/g)) {
    for (const name of match[1].split(/\s+/)) {
      if (/^mp-(trend|spend)/.test(name)) emitted.add(name);
    }
  }
  assert.ok(emitted.size >= 6, `expected the trend classes, saw ${[...emitted].join(', ')}`);
  for (const name of emitted) {
    assert.ok(css.includes(`.${name}`), `.${name} is rendered but has no CSS rule`);
  }
});

test('the trend chart container keeps its layout', () => {
  assert.match(css, /\.mp-timeline-chart\s*\{[^}]*min-height/, '.mp-timeline-chart needs a height');
  assert.match(css, /\.mp-trend-svg\s*\{[^}]*display:\s*block/, '.mp-trend-svg must be a block SVG');
  assert.match(css, /\.mp-trend-line\s*\{[^}]*stroke:\s*var\(--ch-cpu\)/, 'the line needs its stroke colour');
});

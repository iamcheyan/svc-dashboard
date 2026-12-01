// Guards the native-view asset loader: one transient 429/503 used to blank the
// whole routing view, so the loader must retry before failing.
// Run: node --test tests/magpie_asset_retry.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync(new URL('../static/magpie-view.js', import.meta.url), 'utf8');
const loader = source.slice(source.indexOf('const pause='), source.indexOf('const runtimeCSS='));

test('asset loader retries transient failures instead of blanking the view', () => {
  assert.match(loader, /attempt<3/, 'the loader retries');
  assert.match(loader, /retryable\(response\.status\)/, 'only transient statuses retry');
  assert.match(loader, /503|429|500/, 'retryable covers rate limits and server errors');
  assert.match(loader, /force-cache/, 'retries may reuse a cached copy');
  assert.match(loader, /if\(!retryable\(response\.status\)\)break/, 'a 404 must fail fast');
});

test('the failure message still names the missing asset', () => {
  assert.match(loader, /Magpie asset unavailable: /);
  assert.match(loader, /sourceCache\.delete\(url\)/, 'a failed load is not cached forever');
});

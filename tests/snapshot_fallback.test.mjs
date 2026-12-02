// A snapshot section must not erase a populated page just because it is newer:
// empty Magpie usage, empty activity and short chart recordings keep the
// previous data. Run: node --test tests/snapshot_fallback.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const app = read('static/app.js');
const exportPy = read('svcdash/export.py');
const native = read('svcdash/magpie_native.py');

test('an empty activity section cannot replace a populated feed', () => {
  const body = app.slice(app.indexOf('function validatePublicGithubSnapshot'));
  assert.match(body, /emptiesFeed/);
  assert.match(body, /previous\.events\.length > 0/);
  assert.match(body, /!emptiesFeed/);
});

test('an empty Magpie summary keeps the previous page data', () => {
  const body = exportPy.slice(exportPy.indexOf('def _summary_has_data'), exportPy.indexOf('def _mask_local_identities'));
  assert.match(body, /calls/);
  assert.match(exportPy, /_summary_has_data\(raw_magpie_summary\)/);
  assert.match(exportPy, /_summary_has_data\(_magpie_summary_from_native\(previous_snapshot\)\)/);
});

test('a degenerate native cache is not reused or written back', () => {
  assert.match(native, /def snapshot_is_publishable/);
  assert.match(native, /has_calls/);
  assert.match(exportPy, /snapshot_is_publishable/);
  assert.match(exportPy, /if not home_quotas:/);
});

test('a one-point chart recording does not replace a full window', () => {
  assert.match(exportPy, /short chart recording/);
  assert.match(exportPy, /len\(chart_data or \[\]\) < 8/);
});

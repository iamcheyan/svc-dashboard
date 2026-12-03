import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const adapter = readFileSync(new URL('../static/magpie-native/readonly.js', import.meta.url), 'utf8');
const rows = [
  { rid: 'a', t: '2026-01-02T01:00:00Z', agent: 'codex', provider: 'chat', model: 'gpt', status: 200, in: 10, out: 3, priced: true, cost: 0.02 },
  { rid: 'b', t: '2026-01-02T00:00:00Z', agent: 'codex', provider: 'chat', model: 'gpt', status: 429, in: 4, out: 0, callerKeyId: 'item-key', kind: 'review', route_id: 21 },
  { rid: 'c', t: '2026-01-01T23:00:00Z', agent: 'claude', provider: 'relay', model: 'sonnet', status: 200, tries: 2, source: 'reported', computer: 'peer', account: 'item-account' },
  { rid: 'd', t: '2026-01-01T06:00:00Z', agent: 'codex', provider: 'chat', model: 'gpt', status: 499, canceled: true, source: 'log' },
];

function requests(ledgers = { '30d': { rows, total: 901, calls: 900, input: 83000, errors: 150, series: [{ calls: 900 }] } }) {
  const location = new URL('https://example.test/static/magpie-native/index.html');
  const window = { SVC_MAGPIE_SNAPSHOT: { ledgers }, fetch: () => assert.fail('snapshot attempted a network fetch'), addEventListener() {} };
  runInNewContext(adapter, { URL, URLSearchParams, Response, window, location, document: { addEventListener() {} }, MutationObserver: class {} });
  return async (query = '') => (await window.fetch('/api/usage/requests?' + query)).json();
}
const ids = page => page.rows.map(row => row.rid);

test('ledger counts only retained rows and stops pagination on the last sample page', async () => {
  const page = requests();
  const first = await page('limit=3');
  assert.equal(first.total, 4);
  assert.equal(first.offset, 0);
  assert.deepEqual(ids(first), ['a', 'b', 'c']);
  const last = await page('offset=3&limit=3');
  assert.deepEqual(ids(last), ['d']);
  assert.equal(last.offset + last.rows.length, last.total);
  assert.deepEqual(ids(await page('offset=100&limit=3')), []);
  assert.deepEqual(ids(await page('offset=-2&limit=invalid')), ['a', 'b', 'c', 'd']);
});

test('ledger applies filters before the page slice and derives summary counts from the matches', async () => {
  const page = requests();
  const result = await page('agent=codex&provider=chat&model=gpt&q=GPT&failed=1&limit=1');
  assert.deepEqual(ids(result), ['b']);
  assert.equal(result.total, 1);
  assert.equal(result.calls, 1);
  assert.equal(result.input, 4);
  assert.equal(result.errors, 1);
  assert.equal(result.series, undefined);
  assert.deepEqual(result.agents.map(agent => agent.id), ['codex', 'claude']);
  assert.deepEqual(ids(await page('q=SONNET')), ['c']);
  assert.deepEqual(ids(await page('agent=codex&offset=1&limit=1')), ['b']);
  const noMatch = await page('agent=missing&provider=absent');
  assert.equal(noMatch.total, 0);
  assert.ok(noMatch.agents.some(agent => agent.id === 'missing'));
  assert.ok(noMatch.providers.some(provider => provider.id === 'absent'));
  assert.equal((await page('period=today')).total, 0);
});

test('ledger matches dates in the requested zone and filters by retained request metadata', async () => {
  const page = requests();
  assert.deepEqual(ids(await page('day=2026-01-01&tz=America/Los_Angeles')), ['a', 'b', 'c']);
  assert.deepEqual(ids(await page('day=2026-01-02&tz=UTC')), ['a', 'b']);
  assert.deepEqual(ids(await page('purpose=kind:review&route=21&callerKey=item-key')), ['b']);
  assert.deepEqual(ids(await page('via=reported&retried=1&computer=others&account=item-account')), ['c']);
  assert.deepEqual(ids(await page('callerKey=none&via=direct')), ['d']);
  assert.deepEqual(ids(await page('computer=this&via=through&callerKey=none')), ['a']);
  assert.equal((await page('retried=1&failed=1')).total, 0);
});

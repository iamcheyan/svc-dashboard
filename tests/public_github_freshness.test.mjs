// Run with Node 22+ and Chrome: node --test tests/public_github_freshness.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

async function until(fn) {
  for (let i = 0; i < 100; i++) {
    const value = await fn();
    if (value) return value;
    await sleep(40);
  }
  assert.fail('Timed out waiting for browser state');
}

const clockAndSnapshots = `(() => {
  const realTimeout = window.setTimeout, realClear = window.clearTimeout;
  const timers = new Map(); let next = -1;
  let now = Date.now(), hidden = false;
  const stamp = Math.floor(now / 1000);
  Date.now = () => now;
  Object.defineProperty(document, 'hidden', {get: () => hidden});
  window.setTimeout = (fn, ms, ...args) => {
    if (ms < 20000 || !ms) return realTimeout(fn, ms, ...args);
    const id = next--; timers.set(id, {until: now + ms, fn: () => fn(...args)}); return id;
  };
  window.clearTimeout = id => id < 0 ? timers.delete(id) : realClear(id);
  const build = n => ({ok: true, updated_at: stamp + n, schema: 1,
    activity: {ok:true, updated_at:stamp - 600 + n, events:[{ts:stamp - 900, repo:'demo', kind:'commit',
      src:'github', origin:'github', sha:'b'.repeat(40), url:'https://github.com/example-owner/demo/commit/'+'b'.repeat(40), subject:'Push '+n}]},
    pullrequests:{ok:true, updated_at:stamp - 700 + n, items:[{private:false, repo:'example-owner/demo', number:1,
      title:'Browser PR '+n, category:'ready', state:'OPEN', createdAt:new Date((stamp-900)*1000).toISOString(),
      url:'https://github.com/example-owner/demo/pull/1'}]},
    githubContributions:{ok:true, updated_at:stamp - 800 + n, weeks:[], projectCommits:[], totalContributions:n}
  });
  const fx = window.fx = {build, payload:build(1), refs:0, reads:0, calls:[], errors:[], rateLimit:false,
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) if (now >= timer.until && timers.delete(id)) timer.fn();
    },
    visibility(value) {hidden = value; document.dispatchEvent(new Event('visibilitychange'));},
    expects(section, n) {return new Date(build(n)[section].updated_at*1000).toLocaleString('en-US');}
  };
  window.addEventListener('error', e => fx.errors.push(e.message));
  window.addEventListener('unhandledrejection', e => fx.errors.push(String(e.reason)));
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, options) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    fx.calls.push([url.href, options?.credentials]);
    if (url.hostname === 'api.github.com' && url.pathname.endsWith('/git/ref/heads/github-data')) {
      fx.refs++;
      return fx.rateLimit ? new Response('', {status:429}) : Response.json({object:{sha:'a'.repeat(39)+(fx.refs % 10)}});
    }
    if (url.hostname === 'raw.githubusercontent.com' && url.pathname.endsWith('/github-snapshots.json')) {
      fx.reads++;
      if (fx.hold) await new Promise(resolve => {fx.release = resolve;});
      return fx.payload ? Response.json(fx.payload) : new Response('', {status:503});
    }
    if (url.origin === location.origin && url.pathname.startsWith('/static/')) return realFetch(input, options);
    return new Response('', {status:404});
  };
})()`;

test('Pages freshness: public snapshot timestamps, foreground polling, failure and manual recovery', {timeout: 30000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'svc-freshness-'));
  let chrome, ws, server;
  try {
    execFileSync('python3', ['scripts/build_public_shell.py', join(dir, 'site')], {
      env: {...process.env, GITHUB_REPOSITORY: 'example-owner/svc-dashboard'},
    });
    const privateShell = execFileSync('python3', ['-c', `
from unittest.mock import patch
from svcdash.render import render_html
with patch('svcdash.render.tools_conf', return_value={}), patch('svcdash.render.socket.gethostname', return_value='test-host'):
    print(render_html('localhost', [], 0, lang='en'))
`], {encoding: 'utf8', env: {...process.env, GITHUB_REPOSITORY: 'example-owner/svc-dashboard'}});
    server = createServer(async (req, res) => {
      const path = new URL(req.url, 'http://localhost').pathname;
      try {
        if (path === '/private-fixture.html') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          return res.end(privateShell);
        }
        const content = await readFile(join(dir, 'site', path));
        res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.svg') ? 'image/svg+xml' : 'text/html');
        res.end(content);
      } catch { res.writeHead(404).end(); }
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    chrome = spawn(process.env.CHROME || 'google-chrome', ['--headless', '--disable-extensions', '--disable-dev-shm-usage', '--no-sandbox', '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${join(dir, 'profile')}`, 'about:blank'], {stdio: 'ignore'});
    const port = await until(async () => (await readFile(join(dir, 'profile', 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]);
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = pages.find(item => item.type === 'page' && item.url === 'about:blank') || pages.find(item => item.type === 'page');
    assert.ok(page, JSON.stringify(pages));
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await once(ws, 'open');
    const pending = new Map(); let id = 0;
    ws.addEventListener('message', ({data}) => {
      const message = JSON.parse(data);
      if (message.id) {pending.get(message.id)(message); pending.delete(message.id);}
    });
    const send = async (method, params) => {
      const response = await new Promise(resolve => {
        pending.set(++id, resolve); ws.send(JSON.stringify({id, method, params}));
      });
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      return response.result;
    };
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', {expression, returnByValue: true});
      assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', {source: clockAndSnapshots});
    const base = `http://127.0.0.1:${server.address().port}/index-en.html?lang=en`;
    await send('Emulation.setDeviceMetricsOverride', {width:1440, height:900, mobile:false, deviceScaleFactor:1});
    assert.equal((await fetch(base)).status, 200);
    await send('Page.navigate', {url:base});
    await until(() => evaluate(`location.pathname === '/index-en.html' && document.readyState !== 'loading'`)).catch(async e => {
      throw new Error(JSON.stringify(await evaluate(`({href: location.href, state: document.readyState, fx: window.fx?.errors, title: document.title})`)), {cause:e});
    });
    assert.equal(await evaluate('typeof window.fx'), 'object');
    assert.deepEqual(await evaluate('fx.errors'), []);
    await until(() => evaluate(`document.querySelector('#hp-activity-list')?.innerText.includes('Push 1')`)).catch(async e => {
      throw new Error(JSON.stringify(await evaluate(`({href:location.href,body:document.body.innerText.slice(0,500),fx:window.fx,keys:Object.fromEntries(Object.entries(publicGithubKeys).map(([k,v])=>[k,!!v]))})`)), {cause:e});
    });
    assert.equal(await evaluate('fx.reads'), 1);
    for (const [host, section] of [['#hp-activity-log','activity'], ['#hp-pr','pullrequests'], ['#hp-github','githubContributions']]) {
      assert.equal(await evaluate(`document.querySelector('${host}').innerText.includes(fx.expects('${section}', 1))`), true, host);
    }
    await evaluate(`location.hash = 'cat=activity&tab=feed'`);
    await until(() => evaluate(`document.querySelector('#activity-body').innerText.includes('Push 1')`));
    await evaluate(`fx.payload = fx.build(2); fx.advance(121000);`);
    await until(() => evaluate(`document.querySelector('#activity-body').innerText.includes('Push 2')`));
    assert.equal(await evaluate('fx.reads'), 2);
    await evaluate(`document.querySelector('[data-acttab=prs]').click()`);
    await until(() => evaluate(`document.querySelector('#pr-list')?.innerText.includes('Browser PR 2')`));
    await evaluate(`document.querySelector('#pr-search').value = 'Browser'; document.querySelector('#pr-search').dispatchEvent(new Event('input')); document.querySelector('#pr-search').focus()`);
    await evaluate(`fx.payload = fx.build(3); fx.advance(121000);`);
    await until(() => evaluate(`document.querySelector('#pr-list').innerText.includes('Browser PR 3')`));
    assert.equal(await evaluate('document.activeElement.id'), 'pr-search');
    await evaluate(`fx.visibility(true); fx.advance(121000); window.dispatchEvent(new Event('focus'));`);
    assert.equal(await evaluate('fx.reads'), 3);
    await evaluate(`fx.payload = null; fx.visibility(false); window.dispatchEvent(new Event('focus'));`);
    await until(() => evaluate(`document.querySelector('#pr-fresh').innerText.includes('Sync delayed')`));
    assert.equal(await evaluate('fx.reads'), 5); // pinned read and raw branch fallback
    assert.equal(await evaluate(`document.querySelector('#pr-fresh').innerText.includes(fx.expects('pullrequests', 3))`), true);
    assert.equal(await evaluate(`document.querySelector('#pr-list').innerText.includes('Browser PR 3')`), true);
    await evaluate(`fx.payload = fx.build(4); fx.payload.pullrequests = fx.build(1).pullrequests; fx.rateLimit = true; fx.hold = true;
      document.querySelector('#pr-refresh').click(); document.querySelector('#pr-refresh').click();`);
    await until(() => evaluate('typeof fx.release === "function"'));
    assert.equal(await evaluate('fx.reads'), 6);
    await evaluate(`fx.hold = false; fx.release(); document.querySelector('[data-acttab=feed]').click()`);
    await until(() => evaluate(`document.querySelector('#activity-body').innerText.includes('Push 4')`));
    await evaluate(`document.querySelector('[data-acttab=prs]').click()`);
    assert.equal(await evaluate(`document.querySelector('#pr-list').innerText.includes('Browser PR 3')`), true);
    await evaluate(`document.querySelector('[data-acttab=tasks]').click(); fx.advance(121000); window.dispatchEvent(new Event('focus'));`);
    assert.equal(await evaluate('fx.reads'), 6);
    assert.deepEqual(await evaluate(`fx.calls.filter(([url, creds]) => !url.includes('/static/') && (!/^https:\\/\\/(api.github.com|raw.githubusercontent.com)\\//.test(url) || creds !== 'omit'))`), []);
    assert.deepEqual(await evaluate('fx.errors'), []);

    await send('Emulation.setDeviceMetricsOverride', {width:390, height:844, mobile:true, deviceScaleFactor:1});
    await send('Page.navigate', {url:base + '&mobile=1#cat=activity&tab=prs'});
    await until(() => evaluate(`document.querySelector('#pr-list')?.innerText.includes('Browser PR 1')`));
    const capture = async name => {
      if (!process.env.SVC_UI_SCREENSHOTS) return;
      await mkdir(process.env.SVC_UI_SCREENSHOTS, {recursive: true});
      const {data} = await send('Page.captureScreenshot', {format: 'png'});
      await writeFile(join(process.env.SVC_UI_SCREENSHOTS, `${name}.png`), Buffer.from(data, 'base64'));
    };
    const visibleTabs = () => evaluate(`[...document.querySelectorAll('#tabbar .tab')].filter(b=>b.offsetWidth).map(b=>b.dataset.p)`);
    const fits = () => evaluate(`document.documentElement.scrollWidth <= innerWidth && document.querySelector('main').scrollWidth <= innerWidth`);
    await send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'reduce'}, {name: 'prefers-color-scheme', value: 'light'}]});
    assert.equal(await fits(), true);
    assert.deepEqual(await visibleTabs(), ['0', '1', '4']);
    assert.equal(await evaluate(`document.querySelector('#tabbar [aria-current=page]').dataset.p`), '1');
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('#activity-page > .page-head')).display`), 'none');
    assert.equal(await evaluate(`document.querySelector('[data-acttab=prs]').getBoundingClientRect().height >= 44`), true);
    assert.equal(await evaluate(`document.querySelector('#mobile-public-refresh').getBoundingClientRect().height >= 44`), true);
    await evaluate(`fx.payload=fx.build(2); fx.advance(61000); document.querySelector('#mobile-public-refresh').click()`);
    await until(() => evaluate(`document.querySelector('#pr-list').innerText.includes('Browser PR 2')`));
    await capture('mobile-prs');
    await evaluate(`document.querySelector('[data-acttab=feed]').click()`);
    await until(() => evaluate(`document.querySelector('#activity-body').innerText.includes('Push 2')`));
    await capture('mobile-activity');
    await evaluate(`document.querySelector('#tabbar [data-p="0"]').click()`);
    await until(() => evaluate(`document.querySelector('#hp-pr-body').innerText.includes('Browser PR 2')`));
    await sleep(320);
    await capture('mobile-overview');
    await evaluate(`document.querySelector('main').scrollTop=250; document.querySelector('#tabbar [data-p="4"]').click()`);
    assert.equal(await evaluate(`document.querySelector('#mobile-public-more').hidden`), false);
    assert.equal(await evaluate(`document.querySelector('#mobile-page-title').textContent`), 'More');
    assert.equal(await evaluate(`document.querySelector('#track .pg[data-p="0"]').inert`), true);
    await sleep(320);
    await capture('mobile-more');
    await evaluate(`document.querySelector('#tabbar [data-p="0"]').click()`);
    assert.equal(await evaluate(`document.querySelector('main').scrollTop`), 250);
    await evaluate(`document.querySelector('#tabbar [data-p="0"]').click()`);
    assert.equal(await evaluate(`document.querySelector('main').scrollTop`), 0);
    await evaluate(`document.querySelector('#theme-toggle').click()`);
    assert.equal(await evaluate(`document.documentElement.dataset.theme`), 'dark');
    await capture('mobile-dark');
    await send('Emulation.setDeviceMetricsOverride', {width:320, height:700, mobile:true, deviceScaleFactor:1});
    assert.equal(await fits(), true);
    assert.equal(await evaluate(`document.querySelector('#lang-trigger').getBoundingClientRect().height >= 44`), true);
    await evaluate(`document.querySelector('#lang-trigger').click()`);
    assert.equal(await evaluate(`document.querySelector('#lang-menu').getBoundingClientRect().left >= 0`), true);
    assert.deepEqual(await evaluate('fx.errors'), []);

    await send('Page.navigate', {url: new URL('/private-fixture.html?lang=en#cat=agent&atab=routing', base).href});
    await until(() => evaluate(`document.querySelector('#magpie-native-routing')?.shadowRoot?.querySelector('#view-routing')`));
    assert.deepEqual(await visibleTabs(), ['0', '1', '2', '3', '4']);
    assert.equal(await fits(), true);
    assert.equal(await evaluate(`!!document.querySelector('#magpie-native-routing').shadowRoot.querySelector('#view-routing:not([hidden])')`), true);
    await capture('mobile-private-routing');
    await evaluate(`document.querySelector('#tabbar [data-p="3"]').click()`);
    await until(() => evaluate(`!!document.querySelector('#magpie-native-usage')?.shadowRoot`));
    assert.equal(await fits(), true);
    await evaluate(`document.querySelector('#tabbar [data-p="4"]').click()`);
    assert.equal(await evaluate(`document.querySelector('#extensions-page').hidden`), false);
    assert.equal(await fits(), true);
    await evaluate(`document.querySelector('#tabbar [data-p="0"]').click()`);
    assert.equal(await evaluate(`document.querySelector('#hp-server-summary').getBoundingClientRect().width > 0`), true);
    assert.deepEqual(await evaluate('fx.errors'), []);
    await send('Emulation.setDeviceMetricsOverride', {width:1440, height:900, mobile:false, deviceScaleFactor:1});
    await until(() => evaluate(`!document.querySelector('#track')`));
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('.mobile-page-heading')).display`), 'none');
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('#catbar')).display !== 'none'`), true);
  } finally {
    ws?.close(); server?.close();
    if (chrome && chrome.exitCode === null) { chrome.kill(); await once(chrome, 'exit'); }
    await rm(dir, {recursive:true, force:true, maxRetries:5});
  }
});

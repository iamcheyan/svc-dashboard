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
      src:'github', origin:'github', sha:'b'.repeat(40), url:'https://github.com/example-owner/demo/commit/'+'b'.repeat(40), subject:'Push '+n,
      image_files:[{path:'docs/shot #1.svg'},{path:'docs/removed.png',ref:'c'.repeat(40)}]}]},
    pullrequests:{ok:true, updated_at:stamp - 700 + n, items:[{private:false, repo:'example-owner/demo', number:1,
      title:'Browser PR '+n, category:'ready', state:'OPEN', createdAt:new Date((stamp-900)*1000).toISOString(),
      url:'https://github.com/example-owner/demo/pull/1'}]},
    githubContributions:{ok:true, updated_at:stamp - 800 + n, weeks:[], projectCommits:[
      {repo:'example-owner/demo',date:new Date((stamp-900)*1000).toISOString(),commits:5},
      {repo:'example-owner/other',date:new Date((stamp-900)*1000).toISOString(),commits:3}
    ], totalContributions:n},
    chezmoiIssues:{ok:true, updated_at:stamp, items:[{title:'Sanitized task', excerpt:'Public summary', state:'OPEN'}]}
  });
  const usage = {ok:true, calls:42, cost:1.5, input:8000, output:1000, errors:2, series:[]};
  const machine = n => ({ok:true, generated_at:stamp + n, source_cache_saved_at:stamp - 36000, extensionCatalog:{ok:true, sampledAt:stamp,
    agents:[{id:'pi',name:'Pi'}], hidden:{mcp:1,skills:2},
    mcp:[{name:'github',description:'Repository tools',transport:'http',agentCount:3},{name:'playwright',description:'Browser testing',transport:'stdio',agentCount:2}],
    skills:[{name:'dogfood',description:'Web application QA',agents:['pi']},{name:'magpie-quota',description:'Review allowance',agents:[]}],
    skillUsage:{'7':{calls:11,top:[{name:'dogfood',calls:7,sessions:3}]},'30':{calls:35,top:[{name:'dogfood',calls:21,sessions:6}]}},
  }, chartData:Array.from({length:48}, (_,i) => ({
    t:(stamp - 48 + i)*1000, cpu:12 + i, load:(12 + i)/10, mem:37, swap:2
  })), pages:{en:{
    apiData:{ok:true, updated:stamp + n, services:[]},
    sysData:{cpu_usage:21 + n, mem:{percent:37}, disk:{percent:44}, sampled_at:stamp + n},
    homeQuotas:[{name:'Example quota', provider:'demo', windows:[{name:'Daily', remaining:71}]}],
    magpieUsage:usage, magpieUsagePeriods:{today:usage, all:usage},
    magpieRouting:{ok:true, totals:{requests:42}, routes:[
      {seq:2, agent:'pi', model:'group/example', served:'Snapshot route', done:true, status:200,
        time:new Date((stamp + n)*1000).toISOString(), account:'PRIVATE ROUTE DETAIL'},
      {seq:1, agent:'pi', served:'Pending route', done:false}]},
    goalsData:{events:[{kind:'complete',src:'done',ts:stamp-100,text:'PRIVATE GOAL DETAIL'},
      {kind:'other',src:'watchdog',ts:stamp-120,text:'PRIVATE WATCHDOG DETAIL'}]},
    magpieGroupPreview:[{name:'Snapshot group', routing:'order', members:[
      {name:'codex/gpt-6-luna',off:false},{name:'deepseek/v4.1',off:true},
      {name:'group/another',off:false,weight:75}],
      rules:[{tokens:1000,images:true,targets:['codex/gpt-6-luna']}],ready:true,disabled:false}],
    magpieProviders:{ok:true, providers:[{id:'demo', name:'Snapshot provider', models:[]}]},
    runtimesData:{agents:[{id:'demo', name:'Snapshot agent', installed:true, procs:1}]},
    vmsDetail:{101:{ok:true, vmid:101, name:'Snapshot VM', status:'running', cpu_usage:12}},
    extensionsData:{ok:true, sampledAt:stamp, nodes:[{name:'Snapshot node', online:true, tools:[], status:'ok'}]}
  }}});
  const report = {masked:42000, distinct:12, requests:47,
    days:[{day:'2026-11-30',count:42000,requests:47}],
    agents:[{id:'pi',count:42000},{id:'DO NOT RENDER',count:123}],
    providers:[{id:'codex',count:42000}], categories:[{id:'secret',count:42000}],
    checked:[{id:'pi',looked:49,masked:47}]};
  const magpie = {ok:true, generated_at:stamp + 1, source_cache_saved_at:stamp-36000, snapshot:{usage:{today:{...usage, cache_read:0, reasoning:0}}, state:{settings:{}},
    masking:{sampledAt:stamp,periods:{'7':report,'30':{...report,masked:2752481}},recent:[
      {minute:Math.floor(stamp/60)*60,agent:'pi',provider:'opencode-go',count:4,kinds:['api_key','email'],model:'DO NOT RENDER'},
      {minute:Math.floor(stamp/60)*60,agent:'pi',provider:'PRIVATE ALIAS',count:5,kinds:['password']},
    ]}}};
  const fx = window.fx = {build, machine, machinePayload:machine(1), magpiePayload:magpie, payload:build(1), refs:0, reads:0, calls:[], errors:[], rateLimit:false,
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
    if (url.hostname === 'raw.githubusercontent.com' && url.pathname.endsWith('/machine.json')) {
      if (url.pathname.includes('/github-data/')) return Response.json(fx.machinePayload);
      return new Response('', {status:404});
    }
    if (url.hostname === 'raw.githubusercontent.com' && url.pathname.endsWith('/magpie.json')) return Response.json(fx.magpiePayload);
    if (url.origin === location.origin && url.pathname.startsWith('/static/')) return realFetch(input, options);
    return new Response('', {status:404});
  };
})()`;

for (const liveOnly of [true, false]) test(liveOnly ? 'Public activity displays verified commit snapshots on desktop and mobile' : 'Pages snapshots and GitHub freshness on desktop and mobile', {timeout: 60000}, async () => {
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
    chrome = spawn(process.env.CHROME || 'google-chrome', ['--headless', '--disable-extensions', '--disable-dev-shm-usage', '--no-sandbox', '--disable-background-networking', '--disable-back-forward-cache', '--remote-debugging-port=0', `--user-data-dir=${join(dir, 'profile')}`, 'about:blank'], {stdio: 'ignore'});
    const port = await until(async () => (await readFile(join(dir, 'profile', 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]);
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = pages.find(item => item.type === 'page' && item.url === 'about:blank') || pages.find(item => item.type === 'page');
    assert.ok(page, JSON.stringify(pages));
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await once(ws, 'open');
    const pending = new Map(), dashboardRequests = [], imageRequests = []; let id = 0;
    ws.addEventListener('message', ({data}) => {
      const message = JSON.parse(data);
      if (message.id) {pending.get(message.id)?.(message); pending.delete(message.id);}
      if (message.method === 'Network.requestWillBeSent' && /^\/api(?:\/|$)/.test(new URL(message.params.request.url).pathname)) dashboardRequests.push(message.params.request.url);
    });
    const send = async (method, params) => {
      const requestId = ++id;
      const response = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`Chrome did not respond to ${method} ${params?.url || params?.expression?.slice(0, 160) || ''}`)); }, 12000);
        pending.set(requestId, result => { clearTimeout(timer); resolve(result); });
        ws.send(JSON.stringify({id:requestId, method, params}));
      });
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      return response.result;
    };
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', {expression, returnByValue: true});
      assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const clickVisible = async selector => {
      const target = JSON.stringify(selector);
      await evaluate(`document.querySelector(${target}).scrollIntoView({block:'center',behavior:'instant'})`);
      const point = await until(() => evaluate(`(() => {
        const el=document.querySelector(${target}), r=el.getBoundingClientRect();
        const x=r.x+r.width/2, y=r.y+r.height/2;
        return el.contains(document.elementFromPoint(x,y)) && {x,y};
      })()`));
      for (const type of ['mousePressed','mouseReleased']) {
        await send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
      }
    };
    const checkPieDialogs = async () => {
      for (const kind of ['pushes','commits','prs']) {
        const trigger = `[data-repo-share=${kind}]`;
        await clickVisible(trigger);
        await until(() => evaluate(`document.querySelector('#repo-share-dialog:modal')?.offsetWidth && document.querySelector('#repo-share-chart .repo-share-wedge')`));
        if (kind === 'commits') {
          const selector = '#repo-share-legend [data-share-index="1"]';
          await evaluate(`window.pieControl=document.querySelector('${selector}'); pieControl.focus()`);
          await clickVisible(selector);
          assert.equal(await evaluate(`pieControl.isConnected && document.activeElement===pieControl && pieControl.getAttribute('aria-pressed')==='true'`), true);
        }
        await clickVisible('#repo-share-close');
        await until(() => evaluate(`!document.querySelector('#repo-share-dialog').open && document.activeElement.matches('${trigger}')`));
      }
    };
    await send('Page.enable');
    await send('Network.enable');
    await send('Network.setCacheDisabled', {cacheDisabled:true});
    const imageRoot = 'https://raw.githubusercontent.com/example-owner/demo/';
    const shotUrl = imageRoot + 'b'.repeat(40) + '/docs/shot%20%231.svg';
    const removedUrl = imageRoot + 'c'.repeat(40) + '/docs/removed.png';
    await send('Fetch.enable', {patterns:[{urlPattern:imageRoot+'*',resourceType:'Image'}]});
    ws.addEventListener('message', ({data}) => {
      const {method, params} = JSON.parse(data);
      if (method !== 'Fetch.requestPaused') return;
      imageRequests.push(params.request.url);
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160"><rect width="240" height="160" fill="#465e9e"/><circle cx="120" cy="80" r="45" fill="#edbb72"/></svg>';
      if (params.request.url !== shotUrl) {
        void send('Fetch.failRequest', {requestId:params.requestId, errorReason:'Failed'});
        return;
      }
      void send('Fetch.fulfillRequest', {requestId:params.requestId, responseCode:200,
        responseHeaders:[{name:'Content-Type',value:'image/svg+xml'}],body:Buffer.from(svg).toString('base64')});
    });
    const checkImageDialog = async closeWithEscape => {
      assert.equal(await evaluate(`document.querySelectorAll('.act-img-open').length`), 1);
      await clickVisible('.act-img-open');
      await until(() => evaluate(`!!document.querySelector('#act-img-dialog:modal #act-img-main')?.naturalWidth`));
      assert.equal(await evaluate(`(() => { const d=document.querySelector('#act-img-dialog'); const r=d.getBoundingClientRect();
        return r.left >= 0 && r.right <= innerWidth && d.scrollWidth <= d.clientWidth; })()`), true);
      assert.equal(await evaluate(`document.querySelectorAll('.act-img-item').length`), 2);
      assert.equal(await evaluate(`document.querySelector('#act-img-file').href`), shotUrl.replace(imageRoot, 'https://github.com/example-owner/demo/blob/'));
      await evaluate(`document.querySelectorAll('.act-img-item')[1].click()`);
      await until(() => evaluate(`document.querySelector('#act-img-position').textContent === '2 / 2'`));
      assert.equal(await evaluate(`document.querySelector('#act-img-file').href`), removedUrl.replace(imageRoot, 'https://github.com/example-owner/demo/blob/'));
      assert.deepEqual(await evaluate(`[...document.querySelectorAll('#act-img-commit,#act-img-repo')].map(a=>a.href)`), [
        'https://github.com/example-owner/demo/commit/'+'b'.repeat(40),
        'https://github.com/example-owner/demo',
      ]);
      if (closeWithEscape) {
        await until(() => evaluate(`document.querySelector('#act-img-main').hidden`));
        await send('Input.dispatchKeyEvent', {type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27});
      } else await clickVisible('#act-img-close');
      await until(() => evaluate(`!document.querySelector('#act-img-dialog').open && document.activeElement.matches('.act-img-open')`));
    };
    await send('Page.addScriptToEvaluateOnNewDocument', {source: clockAndSnapshots});
    const base = `http://127.0.0.1:${server.address().port}/index-en.html?lang=en`;
    const capture = async name => {
      if (!process.env.SVC_UI_SCREENSHOTS) return;
      await sleep(320); // Let page-track and tab transitions settle before capturing.
      await mkdir(process.env.SVC_UI_SCREENSHOTS, {recursive: true});
      const {data} = await send('Page.captureScreenshot', {format:'png', captureBeyondViewport:false});
      await writeFile(join(process.env.SVC_UI_SCREENSHOTS, `${name}.png`), Buffer.from(data, 'base64'));
    };

    if (liveOnly) for (const width of [390, 1440]) {
      await send('Emulation.setDeviceMetricsOverride', {width, height:844, mobile:width===390, deviceScaleFactor:1});
      await send('Page.navigate', {url:base + '&live=' + width + '#cat=activity&tab=feed'});
      await until(() => evaluate(`document.querySelector('#activity-body')?.innerText.includes('Push 1')`));
      assert.equal(await evaluate(`fx.calls.some(([url]) => url.includes('/users/example-owner/repos') || url.endsWith('/activity'))`), false);
      assert.equal(await evaluate(`document.querySelector('#activity-body').innerText.includes('Public GitHub push')`), false);
      assert.equal(await evaluate(`document.documentElement.scrollWidth <= innerWidth`), true);
      await evaluate(`fx.payload=fx.build(2); fx.advance(121000)`);
      await until(() => evaluate(`document.querySelector('#activity-body').innerText.includes('Push 2')`));
      assert.deepEqual(await evaluate('fx.errors'), []);
      await capture(`live-push-${width}`);
    }
    assert.deepEqual(dashboardRequests, []);
    if (liveOnly) return;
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
    await until(() => evaluate(`document.querySelector('#sysbar').innerText.includes('22.0%') && document.querySelector('#hp-usage-kpis').innerText.includes('42')`));
    assert.equal(await evaluate(`document.querySelector('#hp-quota-list').innerText.includes('Example quota')`), true);
    await until(() => evaluate(`document.querySelector('#hp-live-routing:not([hidden]) .hp-route-lane[data-state=recent]')`));
    assert.equal(await evaluate(`document.querySelector('#hp-live-routing-title').innerText.includes('Routing snapshot') &&
      document.querySelectorAll('#hp-live-routing .hp-route-lane[data-state]').length === 1 &&
      !/Pending route|PRIVATE ROUTE DETAIL/.test(document.querySelector('#hp-live-routing').innerText)`), true);
    assert.equal(await evaluate(`document.querySelector('#hp-routing-note time')?.dateTime === new Date(fx.machinePayload.generated_at*1000).toISOString()`), true);
    assert.equal(await evaluate(`document.querySelector('#hp-total-agent-count').textContent`), '1');
    await until(() => evaluate(`document.querySelector('#hp-usage-freshness')?.innerText.includes('Magpie cache write time:')`));
    assert.equal(await evaluate(`document.documentElement.classList.contains('is-readonly')`), true);
    assert.deepEqual(await evaluate(`[...document.querySelectorAll('#catbar .cat')].map(b=>b.dataset.cat)`), ['home','activity','agent','usage','extensions']);
    const headerAligned = narrow => evaluate(`(() => {
      const [identity, nav, tools, panel] = ['.header-identity', '#catbar', '.header-tools', '#hp-workbench']
        .map(selector => document.querySelector(selector).getBoundingClientRect());
      return Math.abs(nav.left + nav.right - document.documentElement.clientWidth) < 2 &&
        Math.abs(identity.left - panel.left) < 2 && Math.abs(tools.right - panel.right) < 2 &&
        (${narrow} ? nav.top >= Math.max(identity.bottom, tools.bottom) : identity.right <= nav.left && nav.right <= tools.left);
    })()`);
    assert.equal(await headerAligned(false), true);
    await send('Emulation.setDeviceMetricsOverride', {width:800,height:900,mobile:false,deviceScaleFactor:1});
    assert.equal(await headerAligned(true), true);
    await send('Emulation.setDeviceMetricsOverride', {width:1440,height:900,mobile:false,deviceScaleFactor:1});
    await evaluate(`fx.machinePayload=fx.machine(2); document.querySelector('#mobile-public-refresh').click()`);
    await until(() => evaluate(`document.querySelector('#sysbar').innerText.includes('23.0%')`));
    assert.equal(await evaluate('fx.reads'), 1); // The unchanged GitHub ref skips a second JSON download.
    await evaluate(`document.querySelector('#chart').scrollIntoView({block:'center'})`);
    await until(() => evaluate(`chartReplayTimer !== null && chartDrawState?.data.length === 24`));
    const firstPoint = await evaluate(`chartDrawState.data[0].t`);
    await until(() => evaluate(`chartDrawState?.data.length === 24 && chartDrawState.data[0].t === ${firstPoint} + 1000`));
    await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'reduce'}]});
    await until(() => evaluate(`chartReplayTimer === null && chartDrawState?.data.at(-1).t === chartData().at(-1).t`));
    await send('Emulation.setEmulatedMedia', {features:[]});
    for (const [host, section] of [['#hp-activity-log','activity'], ['#hp-pr','pullrequests'], ['#hp-github','githubContributions']]) {
      assert.equal(await evaluate(`document.querySelector('${host}').innerText.includes(fx.expects('${section}', 1))`), true, host);
    }
    await checkPieDialogs();
    await evaluate(`location.hash = 'cat=activity&tab=feed'`);
    await until(() => evaluate(`document.querySelector('#activity-body').innerText.includes('Push 1')`));
    await until(() => evaluate(`document.querySelectorAll('#activity-body .act-card-event').length === 1 &&
      document.querySelector('#activity-body .act-card-event').textContent.includes('Watchdog') &&
      !document.querySelector('[data-af=done], #hp-activity-log [data-filter=goal]')`));
    assert.equal(await evaluate(`!document.querySelector('#activity-body').textContent.includes('PRIVATE GOAL DETAIL') && document.querySelector('[data-af=local]').hidden`), true);
    assert.deepEqual(imageRequests, []);
    await checkImageDialog(true);
    assert.deepEqual(new Set(imageRequests), new Set([shotUrl, removedUrl]));
    await evaluate(`fx.payload = fx.build(2); fx.advance(121000);`);
    await until(() => evaluate(`document.querySelector('#activity-body').innerText.includes('Push 2')`));
    assert.equal(await evaluate('fx.reads'), 2);
    await evaluate(`document.querySelector('[data-acttab=prs]').click()`);
    await until(() => evaluate(`document.querySelector('#pr-list')?.innerText.includes('Browser PR 2')`));
    assert.equal(await evaluate(`!!document.querySelector('#pr-search, #svc-search, [data-ext-search]')`), false);
    await evaluate(`document.querySelector('#pr-repo').focus()`);
    await evaluate(`fx.payload = fx.build(3); fx.advance(121000);`);
    await until(() => evaluate(`document.querySelector('#pr-list').innerText.includes('Browser PR 3')`));
    assert.equal(await evaluate('document.activeElement.id'), 'pr-repo');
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
    await until(() => evaluate(`document.querySelector('#activity-tasks').innerText.includes('Sanitized task')`));
    assert.deepEqual(await evaluate(`fx.calls.filter(([url, creds]) => !url.includes('/static/') && (!/^https:\\/\\/(api.github.com|raw.githubusercontent.com)\\//.test(url) || creds !== 'omit'))`), []);
    assert.deepEqual(await evaluate('fx.errors'), []);

    await send('Emulation.setDeviceMetricsOverride', {width:390, height:844, mobile:true, deviceScaleFactor:1});
    await send('Page.navigate', {url:base + '&mobile=1#cat=activity&tab=prs'});
    await until(() => evaluate(`document.querySelector('#pr-list')?.innerText.includes('Browser PR 1')`));
    const visibleTabs = () => evaluate(`[...document.querySelectorAll('#tabbar .tab')].filter(b=>b.offsetWidth).map(b=>b.dataset.p)`);
    const fits = () => evaluate(`document.documentElement.scrollWidth <= innerWidth && document.querySelector('main').scrollWidth <= innerWidth`);
    await send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'reduce'}, {name: 'prefers-color-scheme', value: 'light'}]});
    assert.equal(await fits(), true);
    assert.deepEqual(await visibleTabs(), ['0', '1', '2', '3', '4']);
    assert.equal(await evaluate(`document.querySelector('#tabbar [aria-current=page]').dataset.p`), '1');
    assert.notEqual(await evaluate(`getComputedStyle(document.querySelector('#activity-page > .page-head')).display`), 'none');
    assert.equal(await evaluate(`document.querySelector('[data-acttab=prs]').getBoundingClientRect().height >= 44`), true);
    assert.equal(await evaluate(`document.querySelector('#mobile-public-refresh').getBoundingClientRect().height >= 44`), true);
    await evaluate(`fx.payload=fx.build(2); fx.advance(61000); document.querySelector('#mobile-public-refresh').click()`);
    await until(() => evaluate(`document.querySelector('#pr-list').innerText.includes('Browser PR 2')`));
    await capture('mobile-prs');
    await evaluate(`document.querySelector('[data-acttab=feed]').click()`);
    await until(() => evaluate(`document.querySelector('#activity-body').innerText.includes('Push 2')`));
    await capture('mobile-activity');
    await checkImageDialog(false);
    await evaluate(`document.querySelector('#tabbar [data-p="0"]').click()`);
    await until(() => evaluate(`document.querySelector('#hp-pr-body').innerText.includes('Browser PR 2')`));
    await sleep(320);
    await capture('mobile-overview');
    await checkPieDialogs();
    await evaluate(`document.querySelector('main').scrollTop=250; document.querySelector('#tabbar [data-p="4"]').click()`);
    await until(() => evaluate(`document.querySelector('#extensions-nodes').innerText.includes('Snapshot node')`));
    assert.equal(await evaluate(`document.querySelector('#extensions-page').hidden`), false);
    assert.equal(await evaluate(`document.querySelector('#track .pg[data-p="0"]').inert`), true);
    await sleep(320);
    await capture('mobile-extensions');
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

    for (const [width, height, mobile] of [[1440,900,false], [390,844,true]]) {
      await send('Emulation.setDeviceMetricsOverride', {width,height,mobile,deviceScaleFactor:1});
      for (const [route, selector, text] of [
        ['agent&atab=routing', '#magpie-native-routing', 'Snapshot route'],
        ['agent&atab=groups', '#agent-view-groups', 'Snapshot group'],
        ['usage&utab=usage', '#mp-kpis', '42'],
        ['extensions', '#extensions-nodes', 'Snapshot node'],
      ]) {
        await send('Page.navigate', {url:`${base}&viewport=${width}&route=${route}#cat=${route}`});
        await until(() => evaluate(`location.search.includes('viewport=${width}') && document.querySelector('${selector}')?.innerText.includes('${text}')`)).catch(async error => {
          throw new Error(`${route} at ${width} did not render: ${JSON.stringify(await evaluate('window.fx?.errors'))}`, {cause:error});
        });
        assert.equal(await fits(), true, route);
        if (route === 'agent&atab=groups') {
          assert.equal(await evaluate(`document.querySelectorAll('.mp-group-preview-card').length`), 1);
          assert.equal(await evaluate(`document.querySelectorAll('.mp-group-avatar img').length >= 2 &&
            document.querySelector('.mp-group-preview-card').textContent.includes('2/3')`), true);
          await clickVisible('.mp-group-preview-card > summary');
          assert.equal(await evaluate(`document.querySelector('.mp-group-preview-card').open &&
            document.querySelector('.mp-group-preview-body').textContent.includes('gpt-6-luna')`), true);
        }
        assert.deepEqual(await evaluate('fx.errors'), [], route);
        assert.equal(await evaluate(`!!document.querySelector('#btn-refresh-quota, [data-provider-switch], #pr-nudge')`), false, route);
        if (route === 'usage&utab=usage') {
          assert.match(await evaluate(`document.querySelector('#mp-quota-grid').innerText`), /71%/);
          const fresh = await evaluate(`document.querySelector('#mp-fresh-time').textContent`);
          assert.match(fresh, /Snapshot generated/);
          assert.match(fresh, /Magpie cache write time:/);
          const dates = await evaluate(`(() => { const p=new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}),e=fx.magpiePayload; return {generated:p.format(e.generated_at*1000),cached:p.format(e.source_cache_saved_at*1000)}; })()`);
          assert.ok(fresh.includes(dates.generated) && fresh.includes(dates.cached));
          await evaluate(`(async()=>{
            const generated_at=fx.machinePayload.generated_at+1;
            fx.machinePayload={...fx.machinePayload,generated_at};
            delete fx.machinePayload.source_cache_saved_at;
            fx.magpiePayload={ok:true,generated_at,snapshot:fx.magpiePayload.snapshot};
            await refreshMagpieUsage(true);
          })()`);
          const old = await evaluate(`document.querySelector('#mp-fresh-time').textContent`);
          assert.match(old, /Snapshot generated/);
          assert.match(old, /Magpie cache write time: unknown/);
          assert.equal(await fits(), true);
          await evaluate(`(async()=>{
            const generated_at=fx.machinePayload.generated_at+1;
            const source_cache_saved_at=generated_at-36000;
            fx.machinePayload={...fx.machinePayload,generated_at,source_cache_saved_at};
            fx.magpiePayload={...fx.magpiePayload,generated_at,source_cache_saved_at};
            await refreshMagpieUsage(true);
          })()`);
          assert.doesNotMatch(await evaluate(`document.querySelector('#mp-fresh-time').textContent`), /unknown/);
        }
        if (route === 'extensions') {
          await clickVisible('[data-ext-tab=mcp]');
          assert.equal(await evaluate(`document.querySelectorAll('#extensions-view-mcp .ext-library-entry').length`), 2);
          assert.match(await evaluate(`document.querySelector('#extensions-view-mcp').innerText`), /Names and details for 1 more/);
          assert.equal(await evaluate(`document.querySelectorAll('#extensions-view-mcp .ext-usage-list li').length`), 0);
          assert.equal(await evaluate(`!document.querySelector('#extensions-view-mcp input[type="search"], #extensions-view-skills input[type="search"]')`), true);
          assert.equal(await fits(), true, 'MCP');
          await clickVisible('[data-ext-tab=skills]');
          assert.equal(await evaluate(`document.querySelectorAll('#extensions-view-skills .ext-library-entry').length`), 2);
          assert.match(await evaluate(`document.querySelector('.ext-usage-list').innerText`), /dogfood\s+7 calls\s+3 sessions/);
          await clickVisible('[data-ext-window="30"]');
          assert.match(await evaluate(`document.querySelector('.ext-usage-list').innerText`), /21 calls\s+6 sessions/);
          await clickVisible('[data-ext-agent=pi]');
          assert.equal(await evaluate(`document.querySelectorAll('#extensions-view-skills .ext-library-entry').length`), 1);
          assert.equal(await fits(), true, 'Skills');
        }
        await capture(`${width}-${route.split('&').at(-1).replace('=', '-')}`);
      }
      await send('Page.navigate', {url:`${base}&viewport=${width}&native=1#cat=usage&utab=magpie-usage`});
      await until(() => evaluate(`document.querySelector('#magpie-native-usage')?.shadowRoot?.querySelector('.svc-static-note')`));
      assert.equal(await evaluate(`fx.calls.some(([url, creds]) => url.endsWith('/magpie.json') && creds === 'omit')`), true);
      await until(() => evaluate(`document.querySelector('#magpie-native-usage').shadowRoot.querySelector('#stats')?.innerText.includes('42')`));
      const nativeFresh = await evaluate(`document.querySelector('#magpie-native-freshness')?.textContent`);
      assert.match(nativeFresh, /Snapshot generated/);
      assert.match(nativeFresh, /Magpie cache write time:/);
      assert.equal(await evaluate(`document.querySelector('#magpie-native-freshness').childElementCount`), 0);
      assert.equal(await evaluate(`getComputedStyle(document.querySelector('#magpie-native-usage').shadowRoot.querySelector('.svc-static-note')).display`), 'none');
      await evaluate(`(async()=>{fx.magpiePayload={ok:true,generated_at:fx.magpiePayload.generated_at+1,snapshot:fx.magpiePayload.snapshot}; await loadStaticMagpieSnapshot(true); await ensureNativeMagpie('usage',true)})()`);
      assert.match(await evaluate(`document.querySelector('#magpie-native-freshness').textContent`), /Magpie cache write time: unknown/);
      await evaluate(`(async()=>{fx.magpiePayload={...fx.magpiePayload, generated_at:fx.magpiePayload.generated_at+1, source_cache_saved_at:fx.magpiePayload.generated_at-36000}; await loadStaticMagpieSnapshot(true); await ensureNativeMagpie('usage',true)})()`);
      await until(() => evaluate(`document.querySelector('#magpie-native-freshness').textContent.includes('Magpie cache write time:')`));
      assert.equal(await fits(), true);
      assert.deepEqual(await evaluate('fx.errors'), []);
      await capture(`${width}-magpie`);
      await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
      await clickVisible('[data-utab="masking"]');
      await until(() => evaluate(`document.querySelector('[data-masking-count]')?.textContent === '42,000'`));
      assert.equal(await fits(), true);
      assert.equal(await evaluate(`document.querySelectorAll('.masking-wire').length > 2 && !!document.querySelector('.masking-particle animateMotion')`), true);
      assert.equal(await evaluate(`!document.querySelector('#masking-view').textContent.includes('DO NOT RENDER') && !document.querySelector('#masking-view a, #masking-view input, #masking-view details, #masking-summary button')`), true);
      const recent = () => evaluate(`Array.from(document.querySelectorAll('.masking-recent-row'), row => row.innerText)`);
      const recentRows = await recent();
      assert.equal(recentRows.length, 1);
      assert.match(recentRows[0], /Pi.*OpenCode Go/s);
      assert.match(recentRows[0], /API key.*Email.*4 masked/s);
      assert.equal(await evaluate(`!!document.querySelector('.masking-recent-list [tabindex], .masking-recent-list [role="button"]')`), false);
      await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'reduce'}]});
      await clickVisible('[data-masking-period="30"]');
      assert.equal(await evaluate(`document.querySelector('[data-masking-count]').textContent`), '2,752,481');
      assert.equal(await evaluate(`!!document.querySelector('.masking-particle')`), false);
      assert.deepEqual(await recent(), recentRows);
      assert.equal(await fits(), true);
      // An explicit dashboard theme wins even when the OS prefers light.
      await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-color-scheme',value:'light'}, {name:'prefers-reduced-motion',value:'reduce'}]});
      const palettes = [];
      for (const theme of ['light', 'dark']) {
        const palette = await evaluate(`(() => {
          document.documentElement.dataset.theme = '${theme}';
          const view = document.querySelector('#masking-view');
          const vars = getComputedStyle(view);
          const surface = ${mobile} ? '--app-card' : '--bg-panel';
          const accent = ${mobile} ? '--app-accent' : '--accent';
          const probe = document.createElement('span');
          probe.style.backgroundColor = 'var(' + surface + ')';
          probe.style.color = 'var(' + accent + ')';
          view.append(probe);
          const expected = getComputedStyle(probe);
          const colors = [getComputedStyle(view.querySelector('.masking-hero')).backgroundColor,
            getComputedStyle(view.querySelector('.masking-wire.out')).stroke];
          const want = [expected.backgroundColor, expected.color];
          probe.remove();
          return {colors, want, mono: vars.getPropertyValue('--masking-mono').trim()};
        })()`);
        assert.deepEqual(palette.colors, palette.want, `${width}px ${theme} uses dashboard colors`);
        assert.equal(palette.mono, theme === 'dark' ? '1' : '0');
        palettes.push(palette.colors);
        assert.equal(await fits(), true);
        await capture(`${width}-masking-${theme}`);
      }
      assert.notDeepEqual(...palettes);
      await send('Emulation.setEmulatedMedia', {features:[]});
    }
    await send('Page.navigate', {url:`${base}&vm=1#vm=101`});
    await until(() => evaluate(`document.querySelector('#vm-sheet-title')?.innerText === 'Snapshot VM'`));
    assert.equal(await evaluate(`document.querySelector('#vm-sheet-pve-link').hidden`), true);
    assert.deepEqual(await evaluate('fx.errors'), []);
    assert.deepEqual(dashboardRequests, []);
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
    await until(() => evaluate(`document.querySelector('#sysbar [data-k=cpu] .value')?.textContent === '22.0%' &&
      document.querySelector('#hp-usage-kpis').innerText.includes('42') &&
      document.querySelector('#hp-quota-list').innerText.includes('Example quota') && chartData().length === 48`));
    await evaluate(`(async()=>{const current=publicSnapshotState.machine; fx.machinePayload=fx.machine(0);
      await readMachineSnapshot(true); if (publicSnapshotState.machine !== current) throw Error('accepted older snapshot');})()`);
    assert.equal(await evaluate(`fx.calls.some(([url]) => /\\/api\\/sys(?:\\/chart)?$/.test(url) ||
      url.includes('/api/magpie/usage') || url.includes('/api/magpie/home-quotas'))`), false);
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

const BOOT = window.__BOOT__ || {};
const MAGPIE_GATEWAY_HOST = 'debian.tailb4776a.ts.net';
function withSessionOptions(options = {}) {
  Object.defineProperty(options, "credentials", { value: "include", enumerable: true, configurable: true, writable: true });
  return options;
}
const publicSnapshotState = { machine: null, magpie: null, ref: null };
const publicSnapshotCacheHydrate = { machine: null, magpie: null };
let publicSnapshotDBPromise = null;
let staticMagpieEnvelope = null;
const publicSnapshotInflight = { machine: null, magpie: null, ref: null };
const publicSnapshotChecked = { machine: 0, magpie: 0, ref: 0 };
const publicGithubKeys = { activity: null, pullrequests: null, githubContributions: null, chezmoiIssues: null };
function publicRepositoryFromSnapshotUrl(url = BOOT.githubSnapshotUrl) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    const branch = parts.indexOf('github-data');
    if (branch >= 2) return `${parts[branch - 2]}/${parts[branch - 1]}`;
  } catch (_) {}
  return BOOT.githubRepo || 'example-owner/svc-dashboard';
}
const PUBLIC_GITHUB_REPO = BOOT.githubRepo || publicRepositoryFromSnapshotUrl();
const PUBLIC_GITHUB_OWNER = PUBLIC_GITHUB_REPO.split('/')[0];
const PUBLIC_GITHUB_INTERVAL = 120_000;
const PUBLIC_GITHUB_STALE_AFTER = 45 * 60_000; // Actions targets 15 minutes, but can run late.
const publicGithub = { pending: null, timer: null, checkedAt: null, delayed: new Set(), home: {}, feed: undefined, fetchedUrl: null, snapshot: null };
const SERVICE_USER = BOOT.tl?.hosts?.ssh_user || BOOT.tl?.ssh_user || 'user';
function publicSnapshotCacheKey(kind, url) {
  try { const target = new URL(url, location.href); return `${kind}:${target.origin}${target.pathname}`; }
  catch (_) { return `${kind}:${url}`; }
}
function openPublicSnapshotDB() {
  if (!window.indexedDB) return Promise.resolve(null);
  if (!publicSnapshotDBPromise) publicSnapshotDBPromise = new Promise(resolve => {
    try {
      const request = window.indexedDB.open('svc-dashboard-public-snapshots', 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('snapshots')) request.result.createObjectStore('snapshots', {keyPath:'key'});
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = request.onblocked = () => resolve(null);
    } catch (_) { resolve(null); }
  });
  return publicSnapshotDBPromise;
}
function validCachedSnapshot(kind, value) {
  return value?.ok === true && Number.isFinite(value.generated_at) && value.generated_at > 0 &&
    (kind === 'magpie' ? value.snapshot && typeof value.snapshot === 'object' : value.pages && typeof value.pages === 'object');
}
async function readPersistentSnapshot(kind, url) {
  if (publicSnapshotCacheHydrate[kind]) return publicSnapshotCacheHydrate[kind];
  publicSnapshotCacheHydrate[kind] = (async () => {
    try {
      const db = await openPublicSnapshotDB();
      if (!db) return null;
      const row = await new Promise((resolve, reject) => {
        const request = db.transaction('snapshots', 'readonly').objectStore('snapshots').get(publicSnapshotCacheKey(kind, url));
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      });
      return validCachedSnapshot(kind, row?.value) ? row.value : null;
    } catch (_) { return null; }
  })();
  return publicSnapshotCacheHydrate[kind];
}
function persistPublicSnapshot(kind, url, value) {
  openPublicSnapshotDB().then(db => {
    if (!db) return;
    db.transaction('snapshots', 'readwrite').objectStore('snapshots').put({key:publicSnapshotCacheKey(kind, url), value});
  }).catch(() => {});
}
async function githubDataUrl(url) {
  if (!url) throw new Error('snapshot URL unavailable');
  if (!publicSnapshotInflight.ref && Date.now() - publicSnapshotChecked.ref >= 60000) {
    publicSnapshotInflight.ref = (async () => {
      try {
        const response = await fetch(`https://api.github.com/repos/${PUBLIC_GITHUB_REPO}/git/ref/heads/github-data`, { credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(5000) });
        const sha = response.ok ? (await response.json())?.object?.sha : '';
        publicSnapshotState.ref = /^[a-f0-9]{40}$/.test(sha || '') ? sha : null;
      } catch (_) {
        publicSnapshotState.ref = null;
      } finally { publicSnapshotChecked.ref = Date.now(); }
    })().finally(() => { publicSnapshotInflight.ref = null; });
  }
  if (publicSnapshotInflight.ref) await publicSnapshotInflight.ref;
  const sha = publicSnapshotState.ref;
  return sha ? url.replace('/github-data/', '/' + sha + '/') : url;
}
async function fetchPublicSnapshot(kind, url, force = false) {
  let cached = publicSnapshotState[kind];
  if (!cached && ['machine','magpie'].includes(kind)) {
    cached = await readPersistentSnapshot(kind, url);
    if (cached) publicSnapshotState[kind] = cached;
  }
  if (publicSnapshotInflight[kind]) return cached || publicSnapshotInflight[kind];
  if (!force && Date.now() - publicSnapshotChecked[kind] < 60000) return publicSnapshotState[kind];
  const pending = (async () => {
    try {
      const resolved = await githubDataUrl(url);
      for (const target of new Set([resolved, url])) {
        try {
          const response = await fetch(target, { credentials: 'omit', cache: 'no-cache', signal: AbortSignal.timeout(12000) });
          if (!response.ok) continue;
          const value = await response.json();
          const previous = publicSnapshotState[kind];
          if (value?.ok === true && Number.isFinite(value.generated_at) && value.generated_at > 0 &&
              value.generated_at > (previous?.generated_at || 0)) {
            publicSnapshotState[kind] = value;
            if (['machine','magpie'].includes(kind)) persistPublicSnapshot(kind, url, value);
            if (kind === 'machine' || kind === 'magpie') window.dispatchEvent(new CustomEvent('svc-magpie-snapshot-updated', {detail:{kind,value}}));
            break;
          }
        } catch (_) { /* Try the raw branch after a failed pinned read. */ }
      }
    } finally { publicSnapshotChecked[kind] = Date.now(); }
    return publicSnapshotState[kind];
  })();
  publicSnapshotInflight[kind] = pending.finally(() => { publicSnapshotInflight[kind] = null; });
  if (cached) {
    publicSnapshotInflight[kind].catch(() => {});
    return cached;
  }
  return publicSnapshotInflight[kind];
}
const publicGithubValidators = {
  activity: d => Array.isArray(d.events) && d.events.every(e => e?.kind === 'commit' && e.src === 'github' &&
    Number.isFinite(e.ts) && typeof e.repo === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/commit\/[a-f0-9]{40}$/.test(e.url)),
  pullrequests: d => Array.isArray(d.items) && d.items.every(p => p?.private === false &&
    /^[\w.-]+\/[\w.-]+$/.test(p.repo || '') && Number.isSafeInteger(p.number) && p.number > 0),
  githubContributions: d => Array.isArray(d.weeks) && Array.isArray(d.projectCommits),
};
function validatePublicGithubSnapshot(value) {
  for (const [key, validate] of Object.entries(publicGithubValidators)) {
    const section = value?.[key], previous = publicGithubKeys[key];
    const timestamp = section?.updated_at;
    const validTime = typeof timestamp === 'number' && timestamp > 0 && Number.isFinite(new Date(timestamp * 1000).getTime());
    // A fresh empty activity feed must not erase a populated one.
    const emptiesFeed = key === 'activity' && Array.isArray(section?.events) && !section.events.length &&
      Array.isArray(previous?.events) && previous.events.length > 0;
    if (section?.ok === true && validate(section) && validTime && !emptiesFeed && timestamp >= (previous?.updated_at || 0)) {
      publicGithubKeys[key] = section;
      publicGithub.delayed.delete(key);
    } else publicGithub.delayed.add(key);
  }
  const issues = value?.chezmoiIssues;
  if (issues?.ok === true || issues?.error === 'private_repository_unavailable') publicGithubKeys.chezmoiIssues = issues;
}
async function readPublicGithubSnapshot() {
  const url = BOOT.githubSnapshotUrl;
  if (!url) return null;
  const resolved = await githubDataUrl(url);
  // A SHA identifies immutable content. An unchanged ref needs no JSON download.
  if (resolved !== url && resolved === publicGithub.fetchedUrl) return publicGithub.snapshot;
  for (const target of new Set([resolved, url])) {
    try {
      const response = await fetch(target, { credentials: 'omit', cache: 'no-cache', signal: AbortSignal.timeout(12000) });
      if (!response.ok) continue;
      const snapshot = await response.json();
      if (snapshot?.ok === true) {
        publicGithub.fetchedUrl = target;
        publicGithub.snapshot = snapshot;
        return snapshot;
      }
    } catch (_) { /* Try the raw branch if the pinned revision is unavailable. */ }
  }
  return null;
}
const magpieUpdateUI = {data:null, timer:null, busy:false, started:false, version:''};
function renderMagpieUpdateOffer(data) {
  if (!data || typeof data !== 'object') return;
  magpieUpdateUI.data = data;
  const button = $('magpie-update-button');
  if (button) button.hidden = !data.available;
  if (magpieUpdateUI.started && data.current && data.current !== magpieUpdateUI.version) magpieUpdateUI.finished = true;
  const dialog = $('magpie-update-dialog');
  if (!dialog?.open) return;
  $('magpie-update-versions').textContent = [data.current, data.latest].filter(Boolean).join(' → ');
  const running = ['checking','downloading','installing'].includes(data.state) || data.waiting;
  const completed = magpieUpdateUI.finished === true;
  $('magpie-update-status').textContent = BOOT.static ? t('mp_update_private') : completed ? t('mp_update_done') :
    data.state === 'error' || data.state === 'unavailable' ? t('mp_update_failed') :
    data.waiting ? t('mp_update_wait_busy', {requests:data.busy?.requests || 0, tools:data.busy?.tools || 0}) :
    !magpieUpdateUI.started && !running ? t('mp_update_ready') : t('mp_update_wait');
  const progress = $('magpie-update-progress');
  progress.hidden = BOOT.static || completed || (!running && !magpieUpdateUI.started);
  if (data.progress?.total > 0) { progress.max = data.progress.total; progress.value = data.progress.done; }
  else progress.removeAttribute('value');
  const start = $('magpie-update-start');
  start.hidden = BOOT.static || completed || !data.available;
  start.disabled = magpieUpdateUI.busy || running;
  start.textContent = t('mp_update_start');
  start.title = '';
  $('magpie-update-devices').textContent = t('mp_update_models');
}
async function pollMagpieUpdate() {
  clearTimeout(magpieUpdateUI.timer);
  if (BOOT.static) return renderMagpieUpdateOffer(BOOT.magpieUpdate);
  try {
    const response = await fetch('/api/magpie/update', withSessionOptions({cache:'no-store',signal:AbortSignal.timeout(6000)}));
    if (response.ok) renderMagpieUpdateOffer(await response.json());
  } catch (_) { /* A restart temporarily drops the connection; do not retry a write. */ }
  if ($('magpie-update-dialog')?.open) magpieUpdateUI.timer = setTimeout(pollMagpieUpdate, 3000);
}
function initMagpieUpdate() {
  const dialog = $('magpie-update-dialog'), button = $('magpie-update-button');
  if (!dialog || !button) return;
  button.addEventListener('click', () => {
    dialog.showModal(); renderMagpieUpdateOffer(magpieUpdateUI.data); pollMagpieUpdate();
  });
  $('magpie-update-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => clearTimeout(magpieUpdateUI.timer));
  $('magpie-update-start').addEventListener('click', async () => {
    if (BOOT.static || magpieUpdateUI.busy) return;
    magpieUpdateUI.busy = true;
    magpieUpdateUI.version = magpieUpdateUI.data?.current || '';
    magpieUpdateUI.finished = false;
    renderMagpieUpdateOffer(magpieUpdateUI.data);
    try {
      const response = await apiPost('/api/magpie/update', {});
      const data = await response.json();
      if (!response.ok) { $('magpie-update-status').textContent = t(response.status === 403 ? 'mp_update_network' : response.status === 401 ? 'auth_required' : 'mp_update_failed'); return; }
      magpieUpdateUI.started = true;
      renderMagpieUpdateOffer(data);
    } catch (_) { $('magpie-update-status').textContent = t('mp_update_failed'); }
    finally { magpieUpdateUI.busy = false; pollMagpieUpdate(); }
  });
  pollMagpieUpdate();
}

const grokWakeUI = { busy: false, pollTimer: null, pollCount: 0 };
function currentGrokWakeState() {
  return (machinesCache.data && typeof machinesCache.data.grokWake === 'object') ? machinesCache.data.grokWake : null;
}
function formatGrokCachedTime(ts) {
  if (!ts || !Number.isFinite(ts)) return '';
  return new Date(ts * 1000).toLocaleString(LOCALE_TAG, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function syncGrokWakeDialog(statusMsg = '', tone = '') {
  const state = currentGrokWakeState() || { configured: false, hasSecret: false };
  const stateEl = $('grok-wake-config-state');
  if (stateEl) {
    stateEl.dataset.configured = state.configured ? '1' : '0';
    stateEl.textContent = t(state.configured ? 'grok_wake_configured' : 'grok_wake_unconfigured');
  }
  const autoState = $('grok-wake-auto-state'), autoToggle = $('grok-wake-auto-toggle');
  const timer = state.timer;
  if (autoState) autoState.textContent = !timer?.available ? t('grok_wake_auto_unknown') : timer.enabled && timer.active ? t('grok_wake_auto_on') : !timer.enabled && !timer.active ? t('grok_wake_auto_off') : t('grok_wake_auto_unknown');
  if (autoToggle) {
    autoToggle.disabled = grokWakeUI.busy || !timer?.available;
    autoToggle.textContent = t(timer?.enabled || timer?.active ? 'grok_wake_auto_disable' : 'grok_wake_auto_enable');
    autoToggle.setAttribute('aria-pressed', String(!!(timer?.enabled && timer?.active)));
  }
  const whRow = $('grok-wake-webhook-row');
  if (whRow) whRow.hidden = !state.configured;
  const whOn = state.webhookEnabled !== false;
  const whState = $('grok-wake-webhook-state'), whToggle = $('grok-wake-webhook-toggle');
  if (whState) whState.textContent = state.configured ? t(whOn ? 'grok_wake_webhook_on' : 'grok_wake_webhook_off') : '';
  if (whToggle) {
    whToggle.disabled = grokWakeUI.busy || !state.configured;
    whToggle.textContent = t(whOn ? 'grok_wake_webhook_disable' : 'grok_wake_webhook_enable');
    whToggle.setAttribute('aria-pressed', String(whOn));
  }
  const clearBtn = $('grok-wake-clear');
  if (clearBtn) clearBtn.hidden = !state.configured;
  const trigBtn = $('grok-wake-trigger');
  if (trigBtn) trigBtn.disabled = grokWakeUI.busy || !state.configured;
  const saveBtn = $('grok-wake-save');
  if (saveBtn) saveBtn.disabled = grokWakeUI.busy;
  if (statusMsg !== null) {
    const statusEl = $('grok-wake-status');
    if (statusEl) {
      statusEl.textContent = statusMsg;
      if (tone) statusEl.dataset.tone = tone;
      else delete statusEl.dataset.tone;
    }
  }
}
function openGrokWakeDialog(statusMsg = '', tone = '') {
  if (BOOT.static) return;
  const dialog = $('grok-wake-dialog');
  if (!dialog) return;
  const urlInput = $('grok-wake-url');
  const secInput = $('grok-wake-secret');
  if (urlInput) urlInput.value = '';
  if (secInput) secInput.value = '';
  syncGrokWakeDialog(statusMsg, tone);
  if (!dialog.open) dialog.showModal();
  if (!currentGrokWakeState()?.configured && urlInput) urlInput.focus();
}
function stopGrokWakePolling() {
  clearTimeout(grokWakeUI.pollTimer);
  grokWakeUI.pollTimer = null;
  grokWakeUI.pollCount = 0;
}
function refreshAfterGrokWakeOnline() {
  if (typeof refreshHomeUsage === 'function') refreshHomeUsage(true);
  if (typeof refreshMagpieUsage === 'function') refreshMagpieUsage(true);
  if (curCat === 'agent' && typeof refreshAgentsPage === 'function') refreshAgentsPage();
  if (curCat === 'usage' && typeof ensureNativeMagpie === 'function') ensureNativeMagpie('usage', true);
}
async function pollGrokWakeOnline() {
  stopGrokWakePolling();
  const maxAttempts = 8;
  const tick = async () => {
    grokWakeUI.pollCount += 1;
    try {
      const r = await fetch('/api/machines?refresh=1', withSessionOptions({ cache: 'no-store', signal: AbortSignal.timeout(10000) }));
      if (r.ok) {
        const data = await r.json();
        machinesCache.data = data;
        machinesCache.at = Date.now();
        renderMachines(data);
        if (typeof syncStaticChartReplay === 'function') syncStaticChartReplay();
        if (typeof drawChart === 'function') drawChart();
        const grok = Array.isArray(data.machines) ? data.machines.find(m => m && m.id === 'grok-bot') : null;
        if (grok && grok.status === 'online') {
          stopGrokWakePolling();
          syncGrokWakeDialog(t('grok_wake_online'), 'ok');
          uiNotice(t('grok_wake_online'));
          refreshAfterGrokWakeOnline();
          return;
        }
      }
    } catch (_) {}
    if (grokWakeUI.pollCount >= maxAttempts) {
      stopGrokWakePolling();
      syncGrokWakeDialog(t('grok_wake_timeout'), '');
      uiNotice(t('grok_wake_timeout'));
      return;
    }
    grokWakeUI.pollTimer = setTimeout(tick, 3000);
  };
  grokWakeUI.pollTimer = setTimeout(tick, 3000);
}
async function triggerGrokWake(triggerBtn) {
  if (BOOT.static || grokWakeUI.busy) return;
  if (!currentGrokWakeState()?.configured) {
    openGrokWakeDialog();
    return;
  }
  grokWakeUI.busy = true;
  if (triggerBtn) triggerBtn.disabled = true;
  syncGrokWakeDialog(t('grok_wake_checking'), '');
  uiNotice(t('grok_wake_checking'));
  try {
    const r = await apiPost('/api/machines/grok-wake', { reason: 'dashboard' });
    const data = await r.json().catch(() => ({}));
    if (r.status === 401) {
      syncGrokWakeDialog(t('auth_required'), 'err');
      return;
    }
    if (r.status === 429) {
      const msg = t('grok_wake_cooldown', { s: Math.max(1, Math.ceil(data.retryAfter || 15)) });
      syncGrokWakeDialog(msg, 'err');
      uiNotice(msg);
      return;
    }
    if (r.status === 503 && data.code === 'probe_unavailable') {
      const msg = t('grok_wake_probe_unavailable');
      syncGrokWakeDialog(msg, 'err');
      uiNotice(msg);
      return;
    }
    if (r.status === 403 && data.code === 'disabled') {
      const msg = t('grok_wake_webhook_disabled');
      syncGrokWakeDialog(msg, 'err');
      uiNotice(msg);
      return;
    }
    if (r.status === 400 && data.code === 'not_configured') {
      openGrokWakeDialog(t('grok_wake_unconfigured'), '');
      return;
    }
    if (!r.ok || !data.ok) {
      const msg = data.msg || t('grok_wake_failed');
      syncGrokWakeDialog(msg, 'err');
      uiNotice(msg);
      return;
    }
    if (machinesCache.data && data.status) {
      machinesCache.data.grokWake = data.status;
      renderMachines(machinesCache.data);
    }
    if (data.alreadyOnline) {
      const msg = typeof data.latencyMs === 'number'
        ? t('grok_wake_already_online_ms', { ms: data.latencyMs })
        : t('grok_wake_already_online');
      syncGrokWakeDialog(msg, 'ok');
      uiNotice(msg);
      const grokCard = Array.isArray(machinesCache.data?.machines)
        ? machinesCache.data.machines.find(m => m && m.id === 'grok-bot')
        : null;
      if (!grokCard || grokCard.status !== 'online') {
        fetch('/api/machines?refresh=1', withSessionOptions({ cache: 'no-store', signal: AbortSignal.timeout(10000) }))
          .then(resp => resp.ok ? resp.json() : null)
          .then(fresh => {
            if (!fresh) return;
            machinesCache.data = fresh;
            machinesCache.at = Date.now();
            renderMachines(fresh);
            refreshAfterGrokWakeOnline();
          })
          .catch(() => {});
      }
      return;
    }
    syncGrokWakeDialog(t('grok_wake_sent'), 'ok');
    uiNotice(t('grok_wake_sent'));
    pollGrokWakeOnline();
  } catch (_) {
    syncGrokWakeDialog(t('grok_wake_failed'), 'err');
    uiNotice(t('grok_wake_failed'));
  } finally {
    grokWakeUI.busy = false;
    if (triggerBtn) triggerBtn.disabled = false;
    syncGrokWakeDialog(null);
  }
}
function handleGrokWakeAction(action, btn) {
  if (BOOT.static) return;
  if (action === 'config') openGrokWakeDialog();
  else triggerGrokWake(btn);
}
function initGrokWake() {
  if (BOOT.static) return;
  const dialog = $('grok-wake-dialog');
  if (!dialog) return;
  $('grok-wake-close')?.addEventListener('click', () => dialog.close());
  $('grok-wake-trigger')?.addEventListener('click', e => triggerGrokWake(e.currentTarget));
  $('grok-wake-auto-toggle')?.addEventListener('click', async () => {
    const state = currentGrokWakeState();
    if (grokWakeUI.busy || !state?.timer?.available) return;
    const enabled = !(state.timer.enabled || state.timer.active);
    grokWakeUI.busy = true;
    syncGrokWakeDialog(null);
    try {
      const response = await apiPost('/api/machines/grok-wake/timer', {enabled});
      const result = await response.json();
      if (result.timer) state.timer = result.timer;
      if (!response.ok || !result.ok) syncGrokWakeDialog(t('grok_wake_auto_fail'), 'err');
      else syncGrokWakeDialog(enabled ? t('grok_wake_auto_on') : t('grok_wake_auto_off'), 'ok');
    } catch (_) { syncGrokWakeDialog(t('grok_wake_auto_fail'), 'err'); }
    finally { grokWakeUI.busy = false; syncGrokWakeDialog(null); }
  });
  $('grok-wake-webhook-toggle')?.addEventListener('click', async () => {
    const state = currentGrokWakeState();
    if (grokWakeUI.busy || !state?.configured) return;
    const enabled = state.webhookEnabled === false;
    grokWakeUI.busy = true;
    syncGrokWakeDialog(null);
    try {
      const response = await apiPost('/api/machines/grok-wake/config', {enabled});
      const result = await response.json();
      if (!response.ok || !result.ok) syncGrokWakeDialog(result.msg || t('grok_wake_webhook_fail'), 'err');
      else {
        if (machinesCache.data && result.status) machinesCache.data.grokWake = result.status;
        syncGrokWakeDialog(enabled ? t('grok_wake_webhook_on') : t('grok_wake_webhook_off'), 'ok');
      }
    } catch (_) { syncGrokWakeDialog(t('grok_wake_webhook_fail'), 'err'); }
    finally { grokWakeUI.busy = false; syncGrokWakeDialog(null); }
  });
  $('grok-wake-clear')?.addEventListener('click', async () => {
    if (grokWakeUI.busy) return;
    grokWakeUI.busy = true;
    syncGrokWakeDialog('', '');
    try {
      const r = await apiPost('/api/machines/grok-wake/config', { clear: true });
      const data = await r.json().catch(() => ({}));
      if (r.status === 401) { syncGrokWakeDialog(t('auth_required'), 'err'); return; }
      if (!r.ok || !data.ok) { syncGrokWakeDialog(data.msg || t('grok_wake_failed'), 'err'); return; }
      if (machinesCache.data && data.status) {
        machinesCache.data.grokWake = data.status;
        renderMachines(machinesCache.data);
      }
      syncGrokWakeDialog(t('grok_wake_cleared'), 'ok');
    } catch (_) {
      syncGrokWakeDialog(t('grok_wake_failed'), 'err');
    } finally {
      grokWakeUI.busy = false;
      syncGrokWakeDialog(null);
    }
  });
  $('grok-wake-form')?.addEventListener('submit', async event => {
    event.preventDefault();
    if (grokWakeUI.busy) return;
    const url = ($('grok-wake-url')?.value || '').trim();
    const secret = ($('grok-wake-secret')?.value || '').trim();
    if (!url) {
      syncGrokWakeDialog(t('grok_wake_url_invalid'), 'err');
      $('grok-wake-url')?.focus();
      return;
    }
    grokWakeUI.busy = true;
    syncGrokWakeDialog('', '');
    try {
      const r = await apiPost('/api/machines/grok-wake/config', { url, secret, keepSecret: !secret });
      const data = await r.json().catch(() => ({}));
      if (r.status === 401) { syncGrokWakeDialog(t('auth_required'), 'err'); return; }
      if (!r.ok || !data.ok) {
        const badUrl = ['invalid_url', 'https_required', 'private_host_blocked'].includes(data.code);
        const msg = badUrl ? t('grok_wake_url_invalid') : (data.msg || t('grok_wake_failed'));
        syncGrokWakeDialog(msg, 'err');
        return;
      }
      if (machinesCache.data && data.status) {
        machinesCache.data.grokWake = data.status;
        renderMachines(machinesCache.data);
      }
      if ($('grok-wake-url')) $('grok-wake-url').value = '';
      if ($('grok-wake-secret')) $('grok-wake-secret').value = '';
      syncGrokWakeDialog(t('grok_wake_saved'), 'ok');
    } catch (_) {
      syncGrokWakeDialog(t('grok_wake_failed'), 'err');
    } finally {
      grokWakeUI.busy = false;
      syncGrokWakeDialog(null);
    }
  });
}

function sharedSnapshotUrl(kind) {
  const configured = BOOT[kind + 'SnapshotUrl'];
  if (configured) return configured;
  const repo = BOOT.githubRepo;
  if (typeof repo !== 'string' || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repo) || /\/\.{1,2}$/.test(repo)) return null;
  return `https://raw.githubusercontent.com/${repo}/github-data/${kind}.json`;
}
async function readMachineSnapshot(force = false) {
  const url = sharedSnapshotUrl('machine');
  if (!url) return null;
  return fetchPublicSnapshot('machine', url, force).catch(() => null);
}
function machineSnapshotPage(value) {
  const page = value?.pages?.[BOOT.lang || 'zh'];
  return page && typeof page === 'object' ? page : null;
}
async function loadStaticMachineSnapshot(force = false) {
  const value = await readMachineSnapshot(force);
  const lang = BOOT.lang || 'zh';
  const page = machineSnapshotPage(value);
  if (!page) return null;
  Object.assign(BOOT, page);
  if (BOOT.static) renderMagpieUpdateOffer(page.magpieUpdate);
  BOOT.chartData = Array.isArray(value.chartData) ? value.chartData : [];
  BOOT.grokChartData = Array.isArray(value.grokChartData) ? value.grokChartData : [];
  BOOT.extensionCatalog = value.extensionCatalog && typeof value.extensionCatalog === 'object' ? value.extensionCatalog : null;
  BOOT.workbenchSnapshot = value.workbenchSnapshot && typeof value.workbenchSnapshot === 'object' ? value.workbenchSnapshot : null;
  if (BOOT.workbenchSnapshot) {
    if (BOOT.workbenchSnapshot.document?.version === 1) WORKBENCH_DOCUMENT = BOOT.workbenchSnapshot.document;
    if (BOOT.workbenchSnapshot.dispatch) WORKBENCH_DISPATCH = BOOT.workbenchSnapshot.dispatch;
    if (curCat === 'workbench' && typeof renderWorkbench === 'function') renderWorkbench();
  }
  BOOT.generatedAt = Number(value.generated_at) || 0;
  if (BOOT.static) renderMagpieUpdateOffer(page.magpieUpdate);
  lastUpdatedTs = BOOT.generatedAt * 1000;
  const footerSnapshot = $('footer-snapshot');
  const generated = new Date(lastUpdatedTs);
  if (footerSnapshot && BOOT.generatedAt > 0 && Number.isFinite(+generated)) {
    footerSnapshot.dateTime = generated.toISOString();
    footerSnapshot.textContent = t('footer_snapshot_generated', {time: generated.toLocaleString(LOCALE_TAG)});
    footerSnapshot.hidden = false;
  }
  const updated = $('updated');
  if (updated && BOOT.generatedAt) updated.textContent = new Date(BOOT.generatedAt * 1000).toLocaleString({zh:'zh-CN',en:'en-US',ja:'ja-JP'}[lang]);
  return page;
}
function magpieSnapshotFreshnessText(envelope = staticMagpieEnvelope) {
  // generated_at belongs to this export; cache_saved_at only describes the matching native cache file.
  const date = value => Number.isFinite(value) && value > 0
    ? new Date(value * 1000).toLocaleString(LOCALE_TAG, {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'})
    : '';
  if (!envelope || typeof envelope !== 'object') return '';
  const generated = date(Number(envelope.generated_at));
  const cached = date(Number(envelope.source_cache_saved_at));
  if (!generated) return '';
  const unknown = t('mp_snapshot_cache_unknown');
  const cachedLabel = cached || (unknown === 'mp_snapshot_cache_unknown' ? t('machine_unknown') : unknown);
  const label = t('mp_snapshot_freshness', {generated, cached: cachedLabel});
  if (label !== 'mp_snapshot_freshness') return label;
  // A running private server may still have an older translation table in memory.
  return ({
    zh: `快照生成 ${generated} · Magpie 缓存写入时间：${cachedLabel}`,
    en: `Snapshot generated ${generated} · Magpie cache write time: ${cachedLabel}`,
    ja: `スナップショット生成 ${generated} · Magpie キャッシュ保存時刻：${cachedLabel}`,
  })[LANG] || `${generated} · ${cachedLabel}`;
}

async function loadStaticMagpieSnapshot(force = false) {
  const url = sharedSnapshotUrl('magpie');
  if (!url) return window.SVC_MAGPIE_SNAPSHOT || null;
  const value = await fetchPublicSnapshot('magpie', url, force).catch(() => null);
  if (value?.snapshot && typeof value.snapshot === 'object') {
    staticMagpieEnvelope = value;
    return value.snapshot;
  }
  return null;
}
if (BOOT.static) {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, options) => {
    try {
      const target = new URL(typeof input === 'string' ? input : input.url, location.href);
      if (target.origin === location.origin && /^\/api(?:\/|$)/.test(target.pathname)) return Promise.reject(new Error('Static snapshots do not use dashboard APIs'));
    } catch (_) {}
    return nativeFetch(input, options);
  };
}
if (BOOT.readonly) {
  document.documentElement.classList.add("is-readonly");
  if (document.body) document.body.classList.add("is-readonly");
  else document.addEventListener("DOMContentLoaded", () => document.body.classList.add("is-readonly"));
}
const SVG_CHEV = `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="m2 4.5 4 3.5 4-3.5"/></svg>`;
const SVG_CHECK = `<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M2 6.5l3 3 5-5"/></svg>`;
const _svcSelectMap = new WeakMap(); // sel -> { wrap, trigger, menuEl }
let _svcSelectSeq = 0;
// escHtml/escAttr 必须声明在 syncLogAgentPicker 与下方 IIFE 之前:
// initLogAgentPicker 在模块求值期立即执行, const 放后面会触发 TDZ
// ReferenceError 并杀死整个主脚本(catbar/hash 路由/load 全部不执行)。
const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const escAttr = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const AUTO = BOOT.auto;
const LANG = BOOT.lang;
const LOCALE_TAG = { zh: "zh-CN", en: "en-US", ja: "ja-JP" }[LANG] || undefined;
const TS_MODE = BOOT.tsMode;
// 主机地址一律来自 BOOT.tl（静态导出时已脱敏），源码里不再硬编码内网/Tailscale IP。
const TL_BOOT_HOSTS = (BOOT.tl && BOOT.tl.hosts) || {};
const TS_HOST = TL_BOOT_HOSTS.tailscale || "";
const LAN_HOST = TL_BOOT_HOSTS.lan || "";
const linkHost = (h) => (TS_MODE && LAN_HOST && h === LAN_HOST) ? TS_HOST : h;  // 来源为 tailscale(100.64.0.0/10) 时链接主机改用 tailscale IP
const getMagpieUrl = () => {
  const isTs = (window.__BOOT__ && window.__BOOT__.tsMode) ||
               (typeof TS_MODE !== "undefined" && TS_MODE) ||
               location.hostname.endsWith(".ts.net") ||
               (typeof TS_HOST !== "undefined" && location.hostname === TS_HOST) ||
               location.hostname.startsWith("100.");
  if (isTs) {
    return "https://pve.tailb4776a.ts.net:8446/";
  }
  if (location.hostname === "127.0.0.1" || location.hostname === "localhost") {
    return "http://127.0.0.1:3426/";
  }
  return "https://pve.tailb4776a.ts.net:8446/";
};
const T = BOOT.t;
const t = (k, p) => { let s = T[k] ?? k; if (p !== undefined) { for (const [a, b] of Object.entries(p)) s = s.split("{" + a + "}").join(b); } return s; };
const DASH_LANGS = ["zh", "en", "ja"];
const baseLang = value => String(value || "").toLowerCase().split("-")[0];
function systemLang() {
  const candidate = baseLang((navigator.languages && navigator.languages[0]) || navigator.language);
  return DASH_LANGS.includes(candidate) ? candidate : "zh";
}
function langDirectory(url) {
  return url.pathname.endsWith("/") ? url.pathname : url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
}
function chooseDashboardLanguage(choice) {
  const url = new URL(location.href);
  try { localStorage.setItem("svc-lang", choice); } catch (e) {}
  if (BOOT.static) {
    const selected = choice === "auto" ? systemLang() : choice;
    url.pathname = langDirectory(url) + (selected === "zh" ? "index.html" : `index-${selected}.html`);
    url.searchParams.delete("lang");
    if (choice !== "auto") url.searchParams.set("lang", selected);
  } else if (choice === "auto") {
    url.searchParams.delete("lang");
  } else {
    url.searchParams.set("lang", choice);
  }
  location.assign(url.toString());
}
function initLanguageMenu() {
  const wrap = $("lang-switch"), trigger = $("lang-trigger"), menu = $("lang-menu");
  if (!wrap || !trigger || !menu) return;
  let preference = "auto";
  try {
    const queryLang = baseLang(new URLSearchParams(location.search).get("lang"));
    const stored = localStorage.getItem("svc-lang");
    if (DASH_LANGS.includes(queryLang)) preference = queryLang;
    else if (DASH_LANGS.includes(stored)) preference = stored;
    else if (stored === "auto") preference = "auto";
  } catch (e) {}
  const display = preference === "auto" ? "AUTO" : preference.toUpperCase();
  const current = $("lang-current");
  if (current) current.textContent = display;
  wrap.querySelectorAll("[data-lang-choice]").forEach(option => {
    option.setAttribute("aria-checked", String(option.dataset.langChoice === preference));
  });
  const setOpen = open => {
    menu.hidden = !open;
    trigger.setAttribute("aria-expanded", String(open));
  };
  trigger.addEventListener("click", () => setOpen(menu.hidden));
  menu.addEventListener("click", e => {
    const option = e.target.closest("[data-lang-choice]");
    if (!option) return;
    chooseDashboardLanguage(option.dataset.langChoice);
  });
  document.addEventListener("click", e => { if (!wrap.contains(e.target)) setOpen(false); });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !menu.hidden) { setOpen(false); trigger.focus(); }
  });
}
let authState = { authenticated: !BOOT.static, available: !BOOT.static };
let authBusy = false;
let authSessionRequest = null;

function updateAuthState(state) {
  if (authState.authenticated !== state.authenticated) tmuxHubCache = { t: 0, data: null };
  authState = state;
  const btn = $("h-login-btn");
  if (!btn) return;
  const label = t("auth_console");
  btn.classList.add("is-logged");
  btn.setAttribute("aria-label", label);
  btn.querySelector("span").textContent = label;
}
function enterConsole() {
  const route = new URLSearchParams(location.hash.slice(1));
  const device = route.get('device'), panel = route.get('panel');
  const target = device && /^[a-zA-Z0-9_-]{1,128}$/.test(device) && ['ollama','cindy','hermes'].includes(panel)
    ? '#' + new URLSearchParams({ device, panel }) : '';
  location.assign('/console?lang=' + encodeURIComponent(LANG) + target);
}
async function requestAuth(action) {
  const state = { authenticated: !BOOT.static, available: !BOOT.static };
  updateAuthState(state);
  return state;
}
async function loginToConsole() {
  if (BOOT.static) return;
  enterConsole();
}
function initLoginButton() {
  const btn = $("h-login-btn");
  if (BOOT.static || !btn) return;
  updateAuthState({ authenticated: true, available: true });
  btn.addEventListener("click", enterConsole);
  document.addEventListener("click", e => {
    if (e.target.closest("[data-auth-open]")) enterConsole();
  });
  const url = new URL(location.href);
  if (url.searchParams.get("login") === "1") {
    url.searchParams.delete("login");
    history.replaceState(null, "", url);
  }
}
function authReadNotice() {
  return `<div class="gempty">${escHtml(t("auth_unavailable"))}</div>`;
}
async function showLoginRequired() {
  if (!BOOT.static) uiNotice(t("auth_unavailable"));
}

async function apiPost(url, body) {
  if (BOOT.static || BOOT.readonly) return Response.json({ ok: false, msg: t("auth_unavailable") }, { status: 403 });
  const path = url + (url.includes("?") ? "&" : "?") + "lang=" + encodeURIComponent(LANG);
  return fetch(path, withSessionOptions({ method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
}
// --- 内联 SVG 图标(与 Python 端 ICONS 同一份 path 表, stroke=currentColor) ---
const ICONS = BOOT.icons;
function icon(name, size = 16, cls = "ic") {
  const p = ICONS[name] || ICONS.dot;
  return `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
}
// 空状态(iOS 风): 灰色大图标 + 粗体主标题 + 灰色副标题
function esHtml(ico, title) {
  return `<div class="empty-state"><span class="es-ico">${icon(ico, 44)}</span>` +
         `<span class="es-title">${escHtml(title)}</span>` +
         `<span class="es-sub">${t("es_sub")}</span></div>`;
}
let autoOn = true;           // 自动刷新总开关(旧版遗留: false 且无处置 true, 整条轮询链路死代码;
                              // 首页资源磁贴需要活数据 → 默认开。桌面 10s/移动 30s/后台停/长按锁定停)
let autoLocked = false;      // 长按锁定: true = 30s 自动刷新完全停止
// TaskHub 状态容器：必须早于任何 setCat()/init 逻辑声明，否则 TDZ 报错。
const TH = { tab: "events", mode: "open", q: "", issues: null, runs: null,
             hosts: null, health: null, logId: null, timer: null, sheet: null };
const CI = { detailTab: "body", state: "OPEN", label: "", sort: "updated", selected: null, data: null, busy: false };
let filter = "user"; // 默认只显示用户服务, 隐藏系统服务
let services = [];
const svcView = { tab: "svc", query: "", sort: "port", systemLogTimer: null, systemLogBusy: false };
let nativeMagpieSource = (() => { try { return localStorage.getItem('svc-magpie-source') || 'all'; } catch { return 'all'; } })();
if (!['all', 'pve', 'grok-bot'].includes(nativeMagpieSource)) nativeMagpieSource = 'all';
const nativeMagpieViews = {};
const nativeMagpieExtra = {};
const allNativeMagpieViews = () => [...Object.values(nativeMagpieViews), ...Object.values(nativeMagpieExtra)];
const magpieSourceLabel = source => source === 'pve' ? 'PVE' : source === 'grok-bot' ? 'grok-bot' : t('mp_source_all');
function syncMagpieSourceSwitchers() {
  document.querySelectorAll('.magpie-source-switch').forEach(sw => {
    sw.hidden = !!BOOT.static;
    sw.querySelectorAll('[data-magpie-source]').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.magpieSource === nativeMagpieSource));
    });
  });
}
function setMagpieSource(next) {
  if (!['all', 'pve', 'grok-bot'].includes(next) || next === nativeMagpieSource) return;
  nativeMagpieSource = next;
  try { localStorage.setItem('svc-magpie-source', nativeMagpieSource); } catch {}
  syncMagpieSourceSwitchers();
  allNativeMagpieViews().forEach(item => {
    item.magpieDispose?.();
    item.magpieReady = null;
    item.magpieSource = null;
    item.hidden = true;
    const banner = item.parentNode?.querySelector('#' + item.id + '-source');
    if (banner) banner.hidden = true;
  });
  if (!BOOT.static) refreshMagpieProviders(true);
  if (curCat === 'agent') {
    if (curAgentTab === 'groups') ensureNativeMagpie('groups').catch(() => {});
    else if (curAgentTab === 'routing') ensureNativeMagpie('routing').catch(() => {});
  }
  if (curCat === 'usage') refreshUsagePage(true).catch(() => {});
  refreshHomeUsage(true).catch(() => {});
  $('hp-live-routing-view')?.refreshMagpieHomeRoutes?.();
}
function initMagpieSourceSelectors() {
  syncMagpieSourceSwitchers();
  document.querySelectorAll('.magpie-source-switch').forEach(sw => {
    if (sw.dataset.bound) return;
    sw.dataset.bound = '1';
    sw.addEventListener('click', e => {
      const btn = e.target.closest('[data-magpie-source]');
      if (!btn) return;
      setMagpieSource(btn.dataset.magpieSource);
    });
  });
}
initMagpieSourceSelectors();

window.addEventListener('svc-magpie-snapshot-updated', event => {
  if (!BOOT.static) return;
  const {kind,value} = event.detail || {};
  if (kind === 'machine') {
    const component = nativeMagpieViews.routing;
    if (component?.magpieMachineFallback && staticRoutingFallback(value)) {
      component.magpieSnapshot = null;
      component.magpieReady = null;
      ensureNativeMagpie('routing').catch(() => {});
    }
    return;
  }
  const snapshot = value?.snapshot;
  if (kind !== 'magpie' || !snapshot) return;
  staticMagpieEnvelope = value;
  for (const view of ['routing','usage']) {
    const component = nativeMagpieViews[view];
    if (!component || !component.magpieSnapshot || component.magpieSnapshot === snapshot) continue;
    component.magpieSnapshot = null;
    component.magpieMachineFallback = false;
    component.magpieReady = null;
    ensureNativeMagpie(view).catch(() => {});
  }
});
const NATIVE_USAGE_TABS = { 'magpie-usage': 'usage', requests: 'requests', sessions: 'sessions', context: 'context' };
const USAGE_TABS = [...Object.keys(NATIVE_USAGE_TABS), 'usage', 'masking'];
let curUsageTab="magpie-usage";
let homeUsageBusy=false,homeUsageAt=0;
let githubHeatmapAt=0,githubHeatmapBusy=false,githubHeatmapAnimated=false;
let githubHeatmapData=null,githubHeatmapYear='all';
let githubCommitsByDay=new Map(),githubActivityByDay=new Map(),githubTipPinned=false,githubDayTooltip=null;
let githubTipAnchor = null, githubTipFrame = 0, githubTipPointer = null;
let githubCountByDay = new Map();
const $ = (id) => document.getElementById(id);

const FILTERS = {
  user:   (e) => e.scope !== "system",
  web:    (e) => e.scope !== "system" && !e.paused && !((e.ip || "").startsWith("127.") || e.ip === "::1" || (e.ip || "").startsWith("::ffff:127.")) && ![22000, 5355].includes(+e.port),
  docker: (e) => e.scope === "docker",
  system: (e) => e.scope === "system",
  omp:     () => false, // OMP 走独立面板,不混进服务表
  watchdog: () => false, // 看门狗走独立面板
  tmux:    () => false, // tmux 走独立面板
  tailscale: () => false, // tailscale 走独立面板
  manage:  () => false, // 服务管理走独立面板
  paused: (e) => !!(e.paused || e.svcctl_paused),
  all:    () => true,
};

function row(e, mobile) {
  const badge = {docker:[t("badge_docker"),"badge-docker"], systemd:["systemd","badge-systemd"], direct:[t("badge_direct"),"badge-direct"]}[e.type] || [t("badge_direct"),"badge-direct"];
  let text = badge[0], detail = "";
  const svPaused = e.paused || e.svcctl_paused;
  if (e.is_self) { text = t("badge_self"); badge[1] = "badge-self"; }
  else if (svPaused) { text = t("badge_paused"); badge[1] = "badge-paused"; }
  else if (e.docker_proxy) { text = t("badge_proxy"); }
  else if (e.type === "docker" && e.container_id) detail = `<span class='detail' title='${t("detail_cid")}'>${escHtml(e.container_id)}</span>`;
  else if (e.type === "systemd" && e.unit) detail = `<span class='detail' title='${t("detail_unit")}'>${escHtml(e.unit)}</span>`;
  const ip = e.ip;
  const loopback = ip.startsWith("127.") || ip === "::1" || ip.startsWith("::ffff:127.");
  const link = (e.port === 3426) ? getMagpieUrl() : (loopback ? `http://127.0.0.1:${e.port}/` : `http://${linkHost(location.hostname)}:${e.port}/`);
  const loop = loopback ? ' <span class="local">' + t("loopback") + '</span>' : "";
  const cmd = e.cmdline || "—", cwd = e.cwd || "—";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const man = MANAGE_PROC_BY_PORT[e.port];
  const svcUnit = man || (e.type === "systemd" && MANAGE_SVC_BY_UNIT[e.unit]) || null;
  const svcDot = `<span class="svc-dot ${svPaused ? "bad" : svcUnit ? "off" : "on"}"${svcUnit ? ` data-unit="${esc(svcUnit)}"` : ""}></span>`;
  const ctl = man
    ? `<span class='ctl-btn' data-ctl='${man}' data-port='${e.port}' role='button' tabindex='0' aria-disabled='true'>${t("ctl_checking")}</span>`
    : "";
  const svctl = ctl ? "" : svBtn(e);
  const svBtnNamed = svctl ? svctl.replace("data-svcp=", `data-svcn='${esc(e.name.replace(/ \(docker\)| \(paused\)$/g, ""))}' data-svcp=`) : "";
  const res = fmtRes(e);
  const rres = e.res ? { cpu: Math.round(e.res.cpu), mem_mb: Math.round(e.res.mem_mb),
                         up_sec: Math.floor(e.res.up_sec / 60) * 60 } : null;
  const dpayload = { name: e.name, port: e.port, ip, cmd, cwd, pids: e.pids, res: rres, unit: e.unit || null, cid: e.container_id || null };
  const detailBtn = BOOT.readonly ? "" : `<span class='svc-detail' role='button' tabindex='0' data-detail='${encodeURIComponent(JSON.stringify(dpayload))}' title='${t("svc_detail")}'>${t("svc_detail")}</span>`;
  const actions = `${detailBtn}${ctl}${svBtnNamed}`;
  const displayName = svcIdentity(e).main || e.name;
  detail = ""; // Technical identifiers live in the details dialog.
  const access = loopback ? t("loopback") : t("svc_access_network");
  const status = svPaused ? t("badge_paused") : t("ts_status_running");
  const meta = `<span class="svc-row-meta">${esc(access)} · ${esc(status)}</span>`;
  if (mobile) {
    return `<tr><td><div class='td-head'>${svcDot}<span class='svc'>${esc(displayName)}</span>` +
      `<span class='badge ${badge[1]}'>${text}</span>` +
      `<span class='svc-act' role='button' tabindex='0' data-copy='${esc(link)}' title='${t("act_copy_addr")}' aria-label='${t("act_copy_addr")}'>${icon("copy", 15)}</span>` +
      `<a class='svc-open' href='${link}' target='_blank' rel='noopener' aria-label='${t("act_open")} ${esc(e.name)}'>${icon("ext", 15)}</a></div>` +
      `${meta}<div class='svc-summary'><a class='port' href='${link}' target='_blank' rel='noopener'>:${e.port}</a>` +
      `<span class='svc-summary-res'>${res || "—"}</span><span class='svc-summary-detail'>${actions}</span></div></td></tr>`;
  }
  return `<tr>
    <td class='name'>${svcDot}<span class='svc'>${esc(displayName)}</span><span class='badge ${badge[1]}'>${text}</span>${meta}</td>
    <td class='port' data-label='${t("th_port")}'><a href='${link}' target='_blank' rel='noopener'>${e.port}</a></td>
    <td class='res' data-label='${t("th_res")}'>${res || "—"}</td>
    <td class='svc-actions' data-label='${t("g_detail")}'>${actions}</td>
  </tr>`;
}

// --- 服务表增量渲染: 轮询(桌面10s/移动30s)不再整表 innerHTML 重建 ---
// key=ip:port(一个监听一行), sig=整行 HTML: 内容没变的行 <tr> 节点原地保留,
// 悬停/按钮态/长按上下文不闪; 变化的行单独 replaceWith; 顺序按数据序插入。
const svcRows = new Map();   // key -> {html, node}
function renderSvcRows(tbody, shown, mobile) {
  if (!shown.length) {
    if (!tbody.querySelector("td.empty"))
      tbody.innerHTML = '<tr><td class="empty" colspan="6">' + t("no_match") + '</td></tr>';
    svcRows.clear();
    return;
  }
  const want = new Set();
  let prev = null;
  shown.forEach((e, i) => {
    let key = (e.ip || "?") + ":" + e.port;
    if (want.has(key)) key += "#" + i;        // ip:port 撞车兜底
    want.add(key);
    const html = row(e, mobile);
    let ent = svcRows.get(key);
    if (!ent || ent.html !== html) {
      if (tbody.querySelector("td.empty")) tbody.innerHTML = "";
      const tpl = document.createElement("template");
      tpl.innerHTML = html.trim();
      const node = tpl.content.firstElementChild;
      if (ent) ent.node.replaceWith(node);
      ent = { html, node };
      svcRows.set(key, ent);
    }
    if (ent.node.parentElement !== tbody || ent.node.previousElementSibling !== prev)
      tbody.insertBefore(ent.node, prev ? prev.nextSibling : tbody.firstChild);
    prev = ent.node;
  });
  for (const [k, ent] of svcRows)
    if (!want.has(k)) { ent.node.remove(); svcRows.delete(k); }
}
function hideAllServiceSubviews() {
  const np = $("network-page"); if (np) np.hidden = true;
  const tasks = $("tasks"); if (tasks) tasks.hidden = true;
  const sp = $("svc-panel"); if (sp) sp.style.display = "none";
  const svc = $("svc"); if (svc) svc.style.display = "none";
  const cp = $("cron-panel"); if (cp) { cp.style.display = "none"; cp.hidden = true; }
  const lp = $("logpage"); if (lp) { lp.style.display = "none"; lp.hidden = true; }
}

function serviceEntries() {
  const entries = new Map();
  const local = e => /^(127\.|::1$|::ffff:127\.)/.test(e.ip || "");
  for (const e of services) {
    const key = [e.port, e.container_id || "", e.pids?.length ? e.pids.slice().sort().join(",") : e.ip + ":" + e.name].join("|");
    const previous = entries.get(key);
    const bindings = [...new Set([...(previous?.bindings || []), e.ip])];
    entries.set(key, { ...(previous && !(local(previous) && !local(e)) ? previous : e), bindings });
  }
  return [...entries.values()];
}
function applyFilter() {
  if (filter === "tailscale") svcView.tab = "network";
  else if (["manage", "watchdog"].includes(filter)) svcView.tab = "manage";
  syncSvcView();
  const entries = serviceEntries();
  const query = '';
  const shown = (FILTERS[filter] ? entries.filter(FILTERS[filter]) : []).filter(e =>
    !query || [e.name, e.port, e.unit, e.ip, (e.bindings || []).join(" "), svcIdentity(e).main].join(" ").toLowerCase().includes(query));
  shown.sort((a,b) => svcView.sort === "memory" ? (b.res?.mem_mb || 0) - (a.res?.mem_mb || 0) || a.port-b.port : a.port-b.port);
  const summary = $("svc-list-summary");
  if (summary) summary.textContent = t("svc_results", { n: shown.length, total: entries.length });
  ["user", "web", "docker", "system", "paused", "all"].forEach(f => {
    const el = $("n-" + f);
    if (el) el.textContent = entries.filter(FILTERS[f]).length;
  });
  document.querySelectorAll("#filters .chip").forEach(c =>
    c.classList.toggle("active", c.dataset.f === filter));

  // 严格隔离：切换任何分类时，其他所有画面一律彻底隐藏
  hideAllServiceSubviews();
  if (svcView.tab === "cron" || svcView.tab === "logs") {
    const panel = $(svcView.tab === "cron" ? "cron-panel" : "logpage");
    if (panel) { panel.hidden = false; panel.style.display = ""; }
    return;
  }

  if (filter === "tailscale") {
    const np = $("network-page");
    if (np) {
      np.hidden = false;
      renderNetworkPage();
    }
    $("count").textContent = "Tailscale";
    return;
  }
  if (filter === "omp") {
    const tasksEl = $("tasks");
    if (tasksEl) {
      tasksEl.hidden = false;
      tasksEl.className = "watchdog-panel";
      tasksEl.innerHTML = `<h2 class="title-with-icon">${icon('bot')} ${t("a_title")} <span style="color:var(--text-dead);font-weight:400">${t("a_loading")}</span></h2>`;
      loadAgents().then(renderAgentPanel);
    }
    $("count").textContent = t("chip_omp");
    return;
  }
  if (filter === "tmux") {
    const tasksEl = $("tasks");
    if (tasksEl) {
      tasksEl.hidden = false;
      tasksEl.className = "watchdog-panel";
      tasksEl.innerHTML = `<h2 class="title-with-icon">${icon('term')} ${t("tmux_panel")} <span style="color:var(--text-dead);font-weight:400">${t("a_loading")}</span></h2>`;
      loadTmux().then(renderTmuxPanel);
    }
    $("count").textContent = t("chip_tmux");
    return;
  }
  if (filter === "watchdog") {
    const tasksEl = $("tasks");
    if (tasksEl) {
      tasksEl.hidden = false;
      tasksEl.className = "watchdog-panel";
      tasksEl.innerHTML = `<h2 class="title-with-icon">${icon('bell')} ${t("panel_watchdog")} <span style="color:var(--text-dead);font-weight:400">${t("a_loading")}</span></h2>`;
      loadTasks().then(renderWatchdogPanel);
    }
    $("count").textContent = t("chip_watchdog");
    return;
  }
  if (filter === "manage") {
    const tasksEl = $("tasks");
    if (tasksEl) {
      tasksEl.hidden = false;
      tasksEl.className = "watchdog-panel manage-panel";
      tasksEl.innerHTML = `<h2 class="title-with-icon">${icon('tool')} ${t("m_panel")} <span style="color:var(--text-dead);font-weight:400">${t("a_loading")}</span></h2>`;
      loadManage();
    }
    $("count").textContent = t("chip_manage");
    return;
  }

  // 常规服务端口过滤 (user, web, docker, system, all)
  const sp = $("svc-panel"); if (sp) { sp.hidden = false; sp.style.display = ""; }
  const svc = $("svc"); if (svc) svc.style.display = "";

  const tbody = $("svc")?.querySelector("tbody");
  if (tbody) renderSvcRows(tbody, shown, isMobile());
  $("count").textContent = shown.length;
  fillCtl(); // 服务表行尾 暂停/继续 按钮状态
  fillSvcDots(); // 行首状态点
  if (typeof fetchTailscaleData === "function") {
    fetchTailscaleData().then(d => {
      const el = $("n-tailscale");
      if (el && d && d.peers) el.textContent = d.peers.length ? String(d.peers.length) : "";
    });
  }
}

function renderSys(s) {
  const fmtBytes = (b) => b ? ((b / 1073741824 >= 100 ? (b / 1073741824).toFixed(0) : (b / 1073741824).toFixed(1)) + " G") : "—";
  const fmtUp = (sec) => {
    if (!sec) return "—";
    const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
    if (d) return t("day_hour", { d, h });
    if (h) return t("hour_min", { h, m });
    return t("minute", { m });
  };
  const mem = s.mem || {}, disk = s.disk || {};
  const SYS_ICONS = { load: "load", cpu: "cpu", mem: "mem", disk: "disk", up: "clock" };
  const zoneFor = (k, p) => {
    if (!Number.isFinite(p)) return "";
    if (k === "cpu") return p >= 80 ? " bad" : p >= 50 ? " warn" : " low";
    if (k === "disk") return p >= 88 ? " bad" : p >= 75 ? " warn" : " low";
    return p >= 85 ? " bad" : p >= 70 ? " warn" : " low";
  };
  const load1 = Array.isArray(s.loadavg) && Number.isFinite(Number(s.loadavg[0])) ? Number(s.loadavg[0]) : NaN;
  const coresN = Number(s.cpu_count) > 0 ? Number(s.cpu_count) : 1;
  const loadRatio = Number.isFinite(load1) ? load1 / coresN : NaN;
  const loadZone = Number.isFinite(loadRatio) ? (loadRatio >= 0.85 ? " bad" : loadRatio >= 0.5 ? " warn" : " low") : "";
  const percent = p => Number.isFinite(p) ? `${p.toFixed(1)}%` : "—";
  const cards = [
    ["load", t("sys_load"), (s.loadavg || []).join(" / ") || "—", "", "", loadZone],
    ["cpu", "CPU", percent(s.cpu_usage), s.cpu_usage, s.cpu_count && `${s.cpu_count} ${t("unit_core")}`, zoneFor("cpu", s.cpu_usage)],
    ["mem", t("sys_mem"), percent(mem.percent), mem.percent, mem.total && `${fmtBytes(mem.used)} / ${fmtBytes(mem.total)}`, zoneFor("mem", mem.percent)],
    ["disk", t("sys_disk"), percent(disk.percent), disk.percent, disk.total && `${fmtBytes(disk.used)} / ${fmtBytes(disk.total)}`, zoneFor("disk", disk.percent)],
    ["up", t("sys_up"), fmtUp(s.uptime), "", "", ""],
  ];
  const bar = $("sysbar");
  if (bar) bar.innerHTML = cards.map(([k, label, value, p, detail, z]) => {
    const meter = Number.isFinite(p);
    return `<div class="stat${meter ? " has-meter" : ""}" data-k="${k}"><div class="label"><span class="lb-ico">${icon(SYS_ICONS[k], 13)}</span>${escHtml(label)}</div><div class="value${z}">${escHtml(value)}</div>${meter ? `<span class="hp-meter${z}" aria-hidden="true"><i style="width:${Math.max(0, Math.min(100, p))}%"></i></span>` : ""}${detail ? `<small class="hp-meter-detail">${escHtml(detail)}</small>` : ""}</div>`;
  }).join("");
  const sampled = $('hp-resource-sampled');
  const at = Number(s.sampled_at);
  if (BOOT.static) { sampled.hidden = true; sampled.replaceChildren(); }
  else sampledInfo(sampled, t('monitor_sample'), t('monitor_sample'), Number.isFinite(at) && at > 0 ? new Date(at * 1000) : null);
  const upEl = $("hp-server-uptime-val");
  if (upEl && s.uptime) upEl.textContent = fmtUp(s.uptime);
}

// --- 仓库面板: agent/goal 改动过的仓库(/api/repos; 客户端 60s 缓存) ---
let reposCache = { t: 0, data: null }, reposInflight = false;
async function loadRepos(force) {
  if (BOOT.static) {
    if (BOOT.reposData) { reposCache.data = BOOT.reposData; reposCache.t = Date.now(); renderRepos(reposCache.data); }
    return;
  }
  const now = Date.now();
  if (!force && reposCache.data && now - reposCache.t < 60000) return;
  if (reposInflight && !force) return;          // 冷启动 /api/repos 可达 14s, 防重复并发
  const snap = snapGet("repos");
  if (snap && snap.data && !reposCache.data) {  // 首屏先用快照渲染(轨迹条/仓库卡)
    reposCache = { t: 0, data: snap.data };
    renderRepos(snap.data);
  }
  reposInflight = true;
  try {
    const r = await fetch(force ? "/api/repos?refresh=1" : "/api/repos", { cache: "no-store" });
    reposCache.data = await r.json();
    reposCache.t = Date.now();
    renderRepos(reposCache.data);
    snapSet("repos", { data: reposCache.data });
  } catch (err) {
    if (!snap) console.error("repos load failed", err);   // 有快照兜底时不刷屏
  } finally {
    reposInflight = false;
  }
}
function renderRepos(d) {
  const el = $("repos-body");
  if (el) {
    const list = (d && d.repos) || [];
    if (!list.length) { el.innerHTML = `<div class="gempty">${t("rp_empty")}</div>`; return; }
    const fmtB = (n) => {
      if (n == null) return "—";
      const u = ["B", "KB", "MB", "GB", "TB"];
      let i = 0;
      while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
      return (i ? n.toFixed(1) : n) + " " + u[i];
    };
    const stripOf = (traj) => (traj || []).map(trajCell).join("");
    el.innerHTML = list.map(r => {
      const meta = [t("rp_commits", { n: r.commits ?? "—" }), fmtB(r.size), t("rp_files", { n: r.files ?? "—" })];
      if (r.branches > 1) meta.push(t("rp_branches", { n: r.branches }));
      if (r.dirty) meta.push(`<span class="rp-dirty">${t("rp_dirty", { n: r.dirty })}</span>`);
      return `<div class="rp-row" role="button" tabindex="0" data-traj="${escAttr(r.name)}">
        <div class="rp-l1"><span class="rp-name">${escHtml(r.name)}</span><span class="rp-branch">${escHtml(r.branch)}</span>
          <span class="rp-meta">${meta.join(" · ")}</span></div>
        ${r.last ? `<div class="rp-last"><span class="rp-hash">${escHtml(r.last.hash)}</span> ${escHtml(r.last.subject)} <span class="rp-ago">· ${escHtml(agoFromTs(r.last.ts))}</span></div>` : ""}
        ${(r.traj || []).length ? `<div class="rp-traj" title="${escAttr(t("tr_days"))}">${stripOf(r.traj)}</div>` : ""}
      </div>`;
    }).join("");
  }
}
// --- Agent 操作轨迹详情页(全屏浮层): 大号14天双行条 + 图例 + 类别筛选 + 事件流 ---
const TR_KEY = { commit: "tr_commit", warn: "tr_warn", good: "tr_good", done: "tr_done",
                 agent: "tr_agent", error: "tr_error", turn: "tr_turn", say: "tr_say",
                 compact: "tr_compact", exit: "tr_exit", spawn: "tr_spawn",
                 replan: "tr_replan", model: "tr_model" };
const TR_EV_ICON = { commit: "branch", complete: "ok", recover: "up", restart: "retry",
                     nudge: "bell", pause: "pause", cleanup: "trash", other: "dot",
                     tool: "code", compact: "box", error: "err", turn: "user",
                     say: "chat", exit: "power", spawn: "spark", replan: "refresh", model: "cpu" };
// 双行逐日 cell: 上行里程碑色, 下行活动健康色; title 汇总当日全部类别计数
function trajCell(s) {
  const tip = s.n
    ? Object.entries(s.c || {}).map(([k, v]) => `${t(TR_KEY[k] || k)}×${v}`).join(" ")
    : t("tr_idle");
  return `<span class="tr-day" title="${escAttr(s.d + " · " + tip)}">`
    + `<i class="tr-top${s.cls ? " tr-" + s.cls : " tr-idle"}"></i>`
    + `<i class="tr-bot${s.bot ? " tr-" + s.bot : " tr-idle"}"></i></span>`;
}
let trajEvents = [], trajFilter = "";
function renderTrajBody() {
  const list = trajFilter ? trajEvents.filter(e => e.kind === trajFilter) : trajEvents;
  const rows = list.map(e => `<div class="traj-ev tr-ev-${e.cls || "none"}">`
    + `<span class="traj-ev-ico">${icon(TR_EV_ICON[e.kind] || "dot", 14)}</span>`
    + `<span class="traj-ev-kind">${escHtml(t("trk_" + e.kind) || e.kind)}</span>`
    + `<span class="traj-ev-text">${e.name ? `<b>${escHtml(e.name)}</b> · ` : ""}${escHtml(e.text || "")}</span>`
    + `<span class="traj-ev-time">${escHtml(e.time)}</span></div>`).join("");
  $("traj-body").innerHTML = rows || `<div class="gempty">${t("tr_empty")}</div>`;
}
function renderTrajFilter() {
  const el = $("traj-filter");
  if (!el) return;
  const counts = {};
  trajEvents.forEach(e => { counts[e.kind] = (counts[e.kind] || 0) + 1; });
  const kinds = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  el.innerHTML = kinds.map(k =>
    `<span class="trf-chip${trajFilter === k ? " on" : ""}" data-tfk="${escAttr(k)}" role="button" tabindex="0">`
    + `${icon(TR_EV_ICON[k] || "dot", 11)} ${escHtml(t("trk_" + k) || k)} <b>${counts[k]}</b></span>`).join("");
  el.hidden = !kinds.length;
}
function closeTraj() {
  $("traj-view").hidden = true;
  document.documentElement.classList.remove("traj-noscroll");
}
async function openTraj(name) {
  const v = $("traj-view");
  if (!v) return;
  $("traj-name").textContent = name;
  $("traj-sub").textContent = "";
  $("traj-strip").innerHTML = "";
  $("traj-days").innerHTML = "";
  $("traj-legend").innerHTML = "";
  $("traj-filter").innerHTML = "";
  $("traj-filter").hidden = true;
  $("traj-body").innerHTML = `<div class="gempty">${t("a_loading")}</div>`;
  v.hidden = false;
  v.classList.remove("opening"); void v.offsetWidth; v.classList.add("opening");
  document.documentElement.classList.add("traj-noscroll");
  haptic(8);
  try {
    const r = await fetch("/api/trajectory?repo=" + encodeURIComponent(name), { cache: "no-store" });
    const d = await r.json();
    if (!d.ok) { $("traj-body").innerHTML = `<div class="gempty">${escHtml(d.msg || "error")}</div>`; return; }
    $("traj-sub").textContent = d.path || "";
    $("traj-strip").innerHTML = (d.strip || []).map(trajCell).join("");
    $("traj-days").innerHTML = (d.strip || []).map((s, i) => `<b>${i % 2 ? "" : escHtml(s.d)}</b>`).join("");
    $("traj-legend").innerHTML = ["commit", "warn", "good", "done", "agent", "error"]
      .map(k => `<span><i class="tr-${k}"></i>${t("tr_" + k)}</span>`).join("");
    trajEvents = d.events || [];
    trajFilter = "";
    renderTrajFilter();
    renderTrajBody();
  } catch (e) {
    $("traj-body").innerHTML = `<div class="gempty">${escHtml(e.message)}</div>`;
  }
}
document.addEventListener("click", (ev) => {
  const chip = ev.target.closest(".trf-chip");
  if (chip) {                       // 类别筛选: 再点同 chip 取消筛选
    const k = chip.dataset.tfk;
    trajFilter = trajFilter === k ? "" : k;
    renderTrajFilter();
    renderTrajBody();
    haptic(6);
    return;
  }
  const row = ev.target.closest(".rp-row[data-traj]");
  if (row) { openTraj(row.dataset.traj); return; }
  if (ev.target.closest("#traj-back")) closeTraj();
});
// 独立 Esc: 轨迹页可从首页仓库面板打开(此时工具页未初始化, 其 Esc 链未绑定)
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("traj-view").hidden) closeTraj();
});
const rpRefreshBtn = $("rp-refresh");
if (rpRefreshBtn) rpRefreshBtn.addEventListener("click", () => {
  haptic(8);
  rpRefreshBtn.classList.add("spin");
  loadRepos(true).finally(() => rpRefreshBtn.classList.remove("spin"));
});

// 快捷工具入口 chips: 端口存活才显示,点击直达(随 /api 刷新)
const TOOL_LINKS = [["dbeditor", 8810], ["dbviewer", 8800], ["wilviewer", 8765], ["mapviewer", 8899]];
function renderToolchips() {
  const el = $("toolchips");
  if (!el) return;
  const ports = new Set(services.filter(s => !s.paused).map(s => s.port));   // 暂停服务不显示
  let chips = TOOL_LINKS.filter(([n, p]) => ports.has(p)).map(([n, p]) =>
    `<a class='chip tchip' href='http://${linkHost(location.hostname)}:${p}/' target='_blank' rel='noopener'>${n} :${p} ${icon("ext", 11)}</a>`).join("");
  if (!BOOT.static) {
    const remote = "https://debian.tailb4776a.ts.net";
    const vnc = [];
    if (ports.has(6080)) vnc.push(`<a class='chip tchip' href='${remote}/xfce/vnc.html?autoconnect=1&resize=scale' target='_blank' rel='noopener'>XFCE VNC ${icon("ext", 11)}</a>`);
    if (ports.has(6082)) vnc.push(`<a class='chip tchip' href='${remote}:8449/vnc.html?autoconnect=1&resize=scale' target='_blank' rel='noopener'>Hyprland VNC ${icon("ext", 11)}</a>`);
    chips = vnc.join("") + chips;
  }
  el.innerHTML = chips;
  el.hidden = !chips;
  el.style.display = chips ? "" : "none";
}

// 显式复制按钮统一处理(.gcopy 胶囊钮 / .svc-act 圆形钮; http 非安全上下文走 execCommand 降级)
function fallbackCopy(txt, done) {
  const ta = document.createElement("textarea");
  ta.value = txt; ta.style.position = "fixed"; ta.style.opacity = "0";
  document.body.appendChild(ta); ta.select();
  try { document.execCommand("copy"); done(); } catch (e) { /* 忽略 */ }
  ta.remove();
}
document.addEventListener("click", (e) => {
  const b = e.target.closest(".gcopy, .svc-act");
  if (!b) return;
  const txt = b.dataset.cmd || b.dataset.copy || "";
  const iconOnly = b.classList.contains("svc-act");  // 圆形图标钮: 反馈只换图标不塞文字
  const done = () => {
    const old = b.innerHTML; b.innerHTML = icon("ok", 12) + (iconOnly ? "" : " " + t("g_copied"));
    haptic(12);
    setTimeout(() => b.innerHTML = old, 1600);
  };
  if (navigator.clipboard && window.isSecureContext)
    navigator.clipboard.writeText(txt).then(done).catch(() => fallbackCopy(txt, done));
  else fallbackCopy(txt, done);
});

const TYPE_BADGE = {
  watchdog: [t("tbd_wd"), "tbadge wd"],
  reminder: [t("tbd_rd"), "tbadge rd"],
  scheduled: [t("tbd_sc"), "tbadge sc"],
};
const TASK_COLS = ["name", "schedule", "scope", "command"];

function taskRow(x) {
  const [label, cls] = TYPE_BADGE[x.type] || [t("tbd_sc"), "tbadge sc"];
  const esc = (s) => String(s || "—").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  let lastStr = "—";
  if (x.last) {
    const ago = agoStr(Date.now() / 1000 - x.last);
    lastStr = `<span title="${new Date(x.last * 1000).toLocaleString(LOCALE_TAG)}">${ago || t("ago_just_now")}</span>`;
  }
  let triggerBtn = "";
  if (!BOOT.readonly && x.kind === "timer") {
    triggerBtn = `<button type="button" class="btn-ts-mini btn-task-trigger" data-name="${esc(x.name)}" data-kind="${esc(x.kind)}" data-scope="${esc(x.scope)}" title="${t("tac_trigger_title")}">▶ ${t("tac_trigger")}</button>`;
  }
  return `<tr>
    <td><span class='${cls}'>${label}</span><span class='tname'>${esc(x.name)}</span></td>
    <td class='tsch' data-label='${t("t_cycle")}'>${esc(x.schedule)}</td>
    <td class='tscope' data-label='${t("t_source")}'>${x.kind === "timer" ? "systemd" : "cron"} · ${x.scope === "user" ? t("t_scope_user") : t("t_scope_sys")}</td>
    <td class='tcmd' data-label='${t("t_cmd")}'>${esc(x.command)}</td>
    <td class='tnext' data-label='${t("t_lastrun")}'>${lastStr}</td>
    <td class='tact' data-label="${t("th_action")}">${triggerBtn}</td>
  </tr>`;
}

let ompCache = null;
async function loadAgents() {
  if (BOOT.static) return { omp: [], codex: [] };
  if (ompCache) return ompCache;
  try {
    const r = await fetch("/api/omp", { cache: "no-store" });
    const data = await r.json();
    ompCache = { omp: data.omp || [], codex: data.codex || [] };
    if ($("n-omp")) $("n-omp").textContent = (ompCache.omp.length + ompCache.codex.length) || "";
  } catch (err) { ompCache = { omp: [], codex: [] }; }
  return ompCache;
}
function renderAgentPanel(agents) {
  const el = $("tasks");
  if (filter !== "omp") { el.hidden = true; return; }
  el.hidden = false; el.className = "watchdog-panel";
  const esc = (x) => String(x || "—").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const labels = {running:t("a_running"), blocked:t("a_blocked"), idle:t("a_idle"), completed:t("a_done")};

  // 1. 合并 OMP 与 Codex agents
  const all = [
    ...(agents.omp || []).map(x => ({ ...x, kind: "omp", key: x.id, title: x.goal || x.cwd, tmx: x.tmux })),
    ...(agents.codex || []).map(x => ({ ...x, kind: "codex", key: x.session_id, title: x.title || x.session_id, tmx: "" }))
  ];

  // 2. 严格按活跃时间从新到旧排序 (idle_seconds 越小越新)
  all.sort((a, b) => {
    const ta = (a.idle_seconds !== undefined && a.idle_seconds !== null) ? a.idle_seconds : 99999999;
    const tb = (b.idle_seconds !== undefined && b.idle_seconds !== null) ? b.idle_seconds : 99999999;
    return ta - tb;
  });

  const rows = all.map(x => {
    const isOmp = x.kind === "omp";
    const badgeCls = isOmp ? "wd" : "rd";
    const badgeText = isOmp ? "OMP" : "Codex";
    const hCls = x.health || "idle";
    const statusPill = `<span class="st-badge ${hCls}">${labels[hCls] || esc(x.status || x.health)}</span>`;
    const loc = x.tmx ? `tmux: ${esc(x.tmx)}` : esc(x.cwd || "—");

    let wakeBtn = "";
    if (x.tmx && x.tmx !== "—") {
      const sname = x.tmx.split(":")[0];
      wakeBtn = `
        <button type="button" class="btn-ts-mini btn-tmux-wake" data-sname="${esc(sname)}" data-target="${esc(x.tmx)}" title="${t("tac_wake_title")}">
          ${icon("bolt", 11)} <span>${t("tac_wake")}</span>
        </button>
      `;
    }

    const ago = (x.idle_seconds !== undefined && x.idle_seconds !== null) ? agoStr(x.idle_seconds) : "—";
    const fullDate = x.last_activity ? x.last_activity.replace("T", " ") : "";

    return `
      <tr>
        <td>
          <span class="tbadge ${badgeCls}">${badgeText}</span>
          <span class="tname tlink" data-sid="${esc(x.key)}" data-cwd="${esc(x.cwd)}" data-tmux="${esc(x.tmx || "")}" title="${t("a_openlog", { g: esc(x.title) })}">
            ${esc(stripMd(x.title || "").slice(0, 60))}
          </span>
        </td>
        <td data-label="${t("a_status")}">${statusPill}</td>
        <td class="tscope" data-label="${t("a_loc")}">${loc}</td>
        <td class="tsch" data-label="${t("a_active")}">
          <strong>${ago}</strong><br><span class="ghint">${esc(fullDate)}</span>
        </td>
        <td class="tcmd" data-label="${t("a_tool")}">
          <div style="display:flex;align-items:center;gap:6px;">
            ${wakeBtn}
            <span>${esc(x.tool || x.last_event || (x.pid !== "—" ? "pid " + x.pid : "—"))}</span>
          </div>
        </td>
      </tr>
    `;
  }).join("");

  const total = all.length;
  el.innerHTML = `
    <h2 class="title-with-icon">${icon('bot')} ${t("a_title")} <span style="color:var(--text-dead);font-weight:400">${t("a_hint", { n: total })} · ${t("latest_active_first")}</span></h2>
    <table><thead><tr><th>${t("a_th_agent")}</th><th>${t("a_status")}</th><th>${t("a_loc")}</th><th>${t("a_active")}</th><th>${t("a_tool")}</th></tr></thead>
    <tbody>${rows || "<tr><td class='empty' colspan='5'>" + t("a_none") + "</td></tr>"}</tbody></table>
  `;

  el.querySelectorAll(".tlink").forEach(a => a.addEventListener("click", () => toggleAgentLog(a)));
}

async function fetchAgentLog(sid, cwd, tmx) {
  const r = await fetch("/api/agentlog?sid=" + encodeURIComponent(sid) + "&cwd=" + encodeURIComponent(cwd) + "&tmux=" + encodeURIComponent(tmx) + "&lang=" + encodeURIComponent(LANG), { cache: "no-store" });
  if (r.status === 401) { await showLoginRequired(); throw new Error(t("auth_required")); }
  return r.json();
}
// --- tmux capture-pane -e 的 ANSI(SGR) → HTML: 真彩/256色/16色 + 粗/暗, 其余 CSI/OSC 丢弃 ---
const ANSI_16 = ["#4c566a","#bf616a","#a3be8c","#ebcb8b","#81a1c1","#b48ead","#88c0d0","#e5e9f0",
                 "#616e88","#d08770","#97b67c","#f0d390","#8ca9c9","#c8a2c8","#9fc6d8","#ffffff"];
function _xterm256(n) {
  if (n < 16) return ANSI_16[n];
  if (n < 232) { const s = [0, 95, 135, 175, 215, 255], c = n - 16;
    return "rgb(" + s[(c / 36) | 0] + "," + s[((c % 36) / 6) | 0] + "," + s[c % 6] + ")"; }
  const v = 8 + (n - 232) * 10; return "rgb(" + v + "," + v + "," + v + ")";
}
function ansiToHtml(s) {
  // 逐行处理(tmux capture 每行 SGR 自含): 收集 {text, st} 段 → 行尾裁掉"无背景色"的尾随空格
  // (TUI 把空格涂满 pane 宽度, 是假宽度) → 同风格相邻段合并为一个 span。
  const re = /\x1b(?:\[[0-9;:<=>?]*[A-Za-z]|\][^\x07]*\x07|\][^\x1b]*\x1b\\)/g;
  const sgr = (seq, st) => {
    const parts = seq.slice(2, -1).split(/[;:]/);
    for (let i = 0; i < parts.length; i++) {
      const c = parseInt(parts[i] || "0", 10) || 0;
      if (c === 0) { st.fg = st.bg = ""; st.bold = st.dim = false; }
      else if (c === 1) st.bold = true;
      else if (c === 2) st.dim = true;
      else if (c === 22) { st.bold = st.dim = false; }
      else if (c >= 30 && c <= 37) st.fg = ANSI_16[c - 30];
      else if (c >= 90 && c <= 97) st.fg = ANSI_16[c - 82];
      else if (c === 39) st.fg = "";
      else if (c >= 40 && c <= 47) st.bg = ANSI_16[c - 40];
      else if (c >= 100 && c <= 107) st.bg = ANSI_16[c - 92];
      else if (c === 49) st.bg = "";
      else if (c === 38 || c === 48) {
        let col = "";
        if (+parts[i + 1] === 2) { col = "rgb(" + (+parts[i + 2] || 0) + "," + (+parts[i + 3] || 0) + "," + (+parts[i + 4] || 0) + ")"; i += 4; }
        else if (+parts[i + 1] === 5) { col = _xterm256(+parts[i + 2] || 0); i += 2; }
        if (c === 38) st.fg = col; else st.bg = col;
      }
    }
  };
  const st2css = (st) => [st.fg && "color:" + st.fg, st.bg && "background:" + st.bg,
                           st.bold && "font-weight:600", st.dim && "opacity:.62"].filter(Boolean).join(";");
  let out = "";
  let open = null;   // 显式声明: 原隐式全局与 window.open 相撞, 首段多 </span> 且跨行着色丢失
  for (const line of String(s).split("\n")) {
    const segs = [];
    const st = { fg: "", bg: "", bold: false, dim: false };
    let last = 0, m;
    re.lastIndex = 0;
    while ((m = re.exec(line))) {
      if (m.index > last) segs.push({ text: line.slice(last, m.index), st: { ...st } });
      if (m[0].charCodeAt(1) === 91 && m[0].endsWith("m")) sgr(m[0], st);
      last = m.index + m[0].length;
    }
    if (last < line.length) segs.push({ text: line.slice(last), st: { ...st } });
    // 行尾裁剪: 尾随空格段直接丢弃(即使带背景——TUI 涂满 pane 宽的死宽度, 是假滚动条元凶),
    // 最末非空白段去掉尾随空格
    for (let i = segs.length - 1; i >= 0; i--) {
      if (/^ *$/.test(segs[i].text)) { segs.splice(i, 1); continue; }
      segs[i].text = segs[i].text.replace(/ +$/, "");
      break;
    }
    for (const sg of segs) {
      if (!sg.text) continue;
      const css = st2css(sg.st);
      if (css !== open) { if (open) out += "</span>"; if (css) out += '<span style="' + css + '">'; open = css || null; }
      out += escHtml(sg.text);
    }
    if (open) { out += "</span>"; open = null; }
    out += "\n";
  }
  return out.replace(/\n$/, "");
}
function agentLogHtml(d) {
  const esc = (x) => String(x || "—").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  let html = "<div class='agentlog'>";
  if ((d.events || []).length) {
    html += "<div class='aglog-title'>" + t("a_recent") + " <span class='aglog-refresh' role='button' tabindex='0'>" + t("refresh") + "</span></div><div class='aglog-list'>" +
      d.events.map(e => "<div class='aglog-row'><span class='aglog-ts'>" + esc(e[0]) + "</span><span class='aglog-txt'>" + esc(e[1]) + "</span></div>").join("") + "</div>";
  }
  if (d.capture && d.capture.length) {
    html += "<div class='aglog-title'>" + t("a_term") + " <span class='aglog-refresh' role='button' tabindex='0'>" + t("refresh") + "</span></div><pre class='termlog'>" +
      ansiToHtml(d.capture.join("\n")) + "</pre>";
  }
  if (!(d.events || []).length && !d.capture) html += "<div class='aglog-empty'>" + t("a_nolog") + "</div>";
  return html + "</div>";
}
async function loadAgentLog(a, det) {
  const cell = det.querySelector("td");
  cell.innerHTML = "<div class='agentlog'>" + t("a_loading") + "</div>";
  try {
    const d = await fetchAgentLog(a.dataset.sid || "", a.dataset.cwd || "", a.dataset.tmux || "");
    det.className = "agent-detail";
    cell.innerHTML = agentLogHtml(d);
    det.querySelectorAll(".aglog-refresh").forEach(b => b.addEventListener("click", () => loadAgentLog(a, det)));
  } catch (err) {
    const esc = (x) => String(x || "—").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
    det.className = "agent-detail";
    cell.innerHTML = "<div class='agentlog aglog-empty'>" + t("a_fail", { e: esc(err.message) }) + "</div>";
  }
}

function toggleAgentLog(a) {
  const tr = a.closest("tr");
  const next = tr.nextElementSibling;
  if (next && next.classList.contains("agent-detail")) {
    next.remove();
    return;
  }
  if (next && next.classList.contains("agent-detail-loading")) return;
  const det = document.createElement("tr");
  det.className = "agent-detail-loading";
  det.innerHTML = "<td colspan='5'><div class='agentlog'>" + t("a_loading") + "</div></td>";
  tr.after(det);
  loadAgentLog(a, det);
}

let tmuxCache = null;
async function loadTmux() {
  if (BOOT.static) {
    const panes = BOOT.tmuxData?.panes || [];
    tmuxCache = panes;
    return panes;
  }
  if (tmuxCache) return tmuxCache;
  try {
    const r = await fetch("/api/tmux", { cache: "no-store" });
    const data = await r.json();
    tmuxCache = data.panes || [];
    if ($("n-tmux")) $("n-tmux").textContent = tmuxCache.length || "";
  } catch (err) { tmuxCache = []; }
  return tmuxCache;
}
function renderTmuxPanel(panes) {
  const el = $("tasks");
  if (filter !== "tmux") { el.hidden = true; return; }
  el.hidden = false; el.className = "watchdog-panel";
  const esc = (x) => String(x || "—").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

  // 从新到旧排序 (按 activity timestamp 倒序)
  const sorted = [...panes].sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    return (b.activity || 0) - (a.activity || 0);
  });

  const rows = sorted.map(x => {
    const ago = (x.idle_seconds !== undefined && x.idle_seconds !== null) ? agoStr(x.idle_seconds) : "—";
    return `
      <tr>
        <td class="tname">
          ${esc(x.session)}:${esc(x.pane)}
          ${x.active ? " <span class='tbadge wd'>" + t("tmux_active") + "</span>" : ""}
        </td>
        <td data-label="${t("t_cmd")}"><code>${esc(x.command)}</code> ${x.pid !== "—" ? `<span class="ghint">(${x.pid})</span>` : ""}</td>
        <td class="tscope" data-label="${t("tmux_th_title")}">${esc(x.title)}</td>
        <td class="tcmd" data-label="${t("th_cwd")}">${esc(x.cwd)}</td>
        <td class="tsch" data-label="${t("th_active_time")}">${ago}</td>
        <td data-label="${t("th_action")}">
          <div style="display:flex;align-items:center;gap:6px;">
            <button type="button" class="btn-ts-mini btn-tmux-wake" data-sname="${esc(x.session)}" data-target="${esc(x.session + ':' + x.pane)}" title="${t("tac_wake_title")}">
              ${icon("bolt", 11)} <span>${t("tac_wake")}</span>
            </button>
            <button type="button" class="btn-ts-mini btn-tmux-preview" data-target="${esc(x.session + ':' + x.pane)}" title="${t("tac_preview_title")}">
              ${icon("play", 11)} <span>${t("tac_preview")}</span>
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join("");

  el.innerHTML = `
    <h2 class="title-with-icon">${icon('term')} ${t("tmux_panel")} <span style="color:var(--text-dead);font-weight:400">${t("tmux_panes", { n: sorted.length })} · ${t("latest_active_priority")}</span></h2>
    <table><thead><tr><th>${t("tmux_th_pane")}</th><th>${t("t_cmd")}</th><th>${t("tmux_th_title")}</th><th>${t("th_cwd")}</th><th>${t("th_active_time")}</th><th>${t("th_action")}</th></tr></thead>
    <tbody>${rows || "<tr><td class='empty' colspan='6'>" + t("tmux_none") + "</td></tr>"}</tbody></table>
  `;
}

let tasksCache = null; // 懒加载缓存

async function loadTasks() {
  if (BOOT.static) {
    tasksCache = BOOT.tasksData?.tasks || [];
    return tasksCache;
  }
  if (tasksCache) return tasksCache;
  try {
    const r = await fetch("/api/tasks?lang=" + encodeURIComponent(LANG), { cache: "no-store" });
    const data = await r.json();
    tasksCache = data.tasks || [];
    if ($("n-watchdog")) $("n-watchdog").textContent = tasksCache.length;
  } catch (err) {
    tasksCache = [];
  }
  return tasksCache;
}

function renderWatchdogPanel(tasks) {
  const el = $("tasks");
  if (filter !== "watchdog") { el.hidden = true; return; }
  el.hidden = false;
  el.className = "watchdog-panel";

  // 严格按最后执行时间从新到旧排序
  const sorted = [...tasks].sort((a, b) => {
    const la = a.last || 0, lb = b.last || 0;
    if (la !== lb) return lb - la;
    const na = a.next || 0, nb = b.next || 0;
    return na - nb;
  });

  const nwd = sorted.filter(t => t.type === "watchdog").length;
  const nrd = sorted.filter(t => t.type === "reminder").length;
  const nsc = sorted.length - nwd - nrd;
  el.innerHTML = `<h2 class="title-with-icon">${icon('bell')} ${t("panel_watchdog")}
    <span style='color:var(--ch-mem)'>${nwd} ${t("tbd_wd")}</span> ·
    <span style='color:var(--ch-cpu)'>${nrd} ${t("tbd_rd")}</span> ·
    <span style='color:var(--text-dim)'>${nsc} ${t("tbd_sc")}</span> ·
    <span style='color:var(--text-dead);font-weight:400'>${t("t_total", { n: sorted.length })} · ${t("recent_exec_first")}</span></h2>
    <table><thead><tr><th>${t("t_task")}</th><th>${t("t_cycle")}</th><th>${t("t_source")}</th><th>${t("t_cmd")}</th><th>${t("t_lastrun")}</th><th>${t("th_action")}</th></tr></thead>
    <tbody>${sorted.length ? sorted.map(taskRow).join("") : "<tr><td class='empty' colspan='6'>" + t("t_none") + "</td></tr>"}</tbody></table>`;
}

// ---------------------------------------------------------------- 服务管理
// 管理本机关键 systemd 单元(zircon-server / zircon-bots / tailscaled)与
// 手动进程服务(wilviewer / mapviewer): 启动 / 停止 / 重启 / 暂停 / 恢复。
const MANAGE_UNITS = [
  { id: "zircon-server", kind: "systemd", label: t("m_server"), desc: t("m_server_desc") },
  { id: "zircon-bots", kind: "systemd", label: t("m_bots"), desc: t("m_bots_desc") },
  { id: "wsgateway", kind: "systemd", label: t("mgr_zircon_ws"), desc: t("mgr_zircon_ws_desc") },
  { id: "tailscaled", kind: "systemd", label: t("m_ts"), desc: t("m_ts_desc") },
  { id: "wilviewer", kind: "proc", port: 8765, label: t("m_wilviewer"), desc: t("m_wilviewer_desc") },
  { id: "mapviewer", kind: "proc", port: 8899, label: t("m_mapviewer"), desc: t("m_mapviewer_desc") },
];
const MANAGE_LABELS = { start: t("m_start"), stop: t("m_stop"), restart: t("m_restart"), pause: t("m_pause"), resume: t("m_resume") };

async function loadManage() {
  const el = $("tasks");
  if (BOOT.static) {
    if (el) { el.hidden = false; el.innerHTML = `<div class="gempty">${escHtml(t("st_readonly"))} · ${escHtml(t("st_online_hint"))}</div>`; }
    return;
  }
  if (filter !== "manage") { el.hidden = true; return; }
  el.hidden = false;
  el.className = "watchdog-panel manage-panel";
  el.innerHTML = `<h2 class="title-with-icon">${icon('tool')} ${t("m_panel")} <span style="color:var(--text-dead);font-weight:400">${t("a_loading")}</span></h2>`;

  const [unitStatuses, ctlData] = await Promise.all([
    Promise.all(MANAGE_UNITS.map(async (u) => {
      try {
        const r = await fetch("/api/manage?unit=" + encodeURIComponent(u.id) + "&lang=" + encodeURIComponent(LANG), { cache: "no-store" });
        return { ...u, st: await r.json() };
      } catch (e) {
        return { ...u, st: null };
      }
    })),
    fetch("/api/svcctl", { cache: "no-store" }).then(r => r.json()).catch(() => ({ paused: [], history: [] }))
  ]);

  if (filter !== "manage") return;
  renderManagePanel(unitStatuses, ctlData);
}

function renderManagePanel(unitStatuses, ctlData) {
  const el = $("tasks");
  if (filter !== "manage") { el.hidden = true; return; }
  el.hidden = false;

  const esc = (x) => String(x || "—").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

  // 1. 核心受管服务卡片
  const cardsHtml = unitStatuses.map(u => {
    const st = u.st || {};
    const isRunning = st.ok && st.active === "active";
    const isPaused = st.stopped;
    const dotCls = isRunning ? "on" : (isPaused ? "bad" : "off");
    const statusTxt = isRunning ? (t("ts_status_running") + (st.pid ? ` · PID ${st.pid}` : "")) : (isPaused ? t("m_paused") : (st.active || t("ts_status_stopped")));

    let btns = "";
    if (isRunning) {
      btns = `
        <button type="button" class="btn-ts-mini ctl-btn" data-ctl="${esc(u.id)}" data-action="restart">${icon("retry", 11)} ${t("m_restart")}</button>
        <button type="button" class="btn-ts-mini ctl-btn" data-ctl="${esc(u.id)}" data-action="pause">${icon("pause", 11)} ${t("m_pause")}</button>
        <button type="button" class="btn-ts-mini ctl-btn danger" data-ctl="${esc(u.id)}" data-action="stop">${t("m_stop")}</button>
      `;
    } else {
      btns = `
        <button type="button" class="btn-ts-mini ctl-btn primary" data-ctl="${esc(u.id)}" data-action="start">${icon("play", 11)} ${t("m_start")}</button>
      `;
    }

    return `
      <div class="manage-card">
        <div class="manage-card-top">
          <div class="manage-card-title">
            <span class="svc-dot ${dotCls}"></span>
            <strong>${esc(u.label)}</strong>
            <span class="ts-os-badge">${esc(u.kind)}</span>
          </div>
          <span class="ghint">${esc(u.port ? ":" + u.port : "")}</span>
        </div>
        <div class="manage-card-desc">${esc(u.desc)}</div>
        <div class="manage-card-foot">
          <span class="manage-card-status">${statusTxt}</span>
          <div class="manage-card-btns">${btns}</div>
        </div>
      </div>
    `;
  }).join("");

  // 2. 通用服务冻结台账 (Svcctl 暂停清单) - 从新到旧排序
  const pausedList = [...(ctlData.paused || [])].sort((a, b) => (b.ts || 0) - (a.ts || 0));
  let pausedHtml = "";
  if (!pausedList.length) {
    pausedHtml = `<div class="gempty" style="padding:16px 0;">${t("sc_empty")}</div>`;
  } else {
    pausedHtml = `
      <table class="manage-paused-table">
        <thead><tr><th>${t("sc_th_port_svc")}</th><th>PID</th><th>${t("sc_th_frozen_at")}</th><th>${t("sc_th_command")}</th><th>${t("sc_th_action")}</th></tr></thead>
        <tbody>
          ${pausedList.map(p => {
            const ago = p.ts ? agoStr(Date.now() / 1000 - p.ts) : "—";
            return `
              <tr>
                <td><strong>:${p.port}</strong> <span class="tscope">${esc(p.name)}</span></td>
                <td>${(p.pids || []).join(", ") || "—"}</td>
                <td class="tsch">${ago}</td>
                <td class="tcmd" title="${esc(p.cmdline)}">${esc((p.cmdline || "—").slice(0, 60))}</td>
                <td>
                  <button type="button" class="btn-ts-mini svctl-btn" data-svcp="${p.port}" data-svca="resume" data-svcn="${esc(p.name)}">
                    ${icon("play", 11)} <span>${t("ctl_resume")}</span>
                  </button>
                </td>
              </tr>
            `;
          }).join("")}
        </tbody>
      </table>
    `;
  }

  // 3. 操作审计历史 (Audit Log) - 从新到旧排序
  const historyList = [...(ctlData.history || [])].reverse().slice(0, 12);
  const historyHtml = historyList.length ? `
    <div class="manage-audit-list">
      ${historyList.map(h => `<div class="manage-audit-item">${esc(h)}</div>`).join("")}
    </div>
  ` : `<div class="gempty" style="padding:10px 0;">${t("sc_no_history")}</div>`;

  el.innerHTML = `
    <h2 class="title-with-icon">${icon('tool')} ${t("m_panel")} <span class="ghint">${t("m_hint")}</span></h2>
    <div class="manage-grid">${cardsHtml}</div>

    <div style="margin-top:20px;">
      <h2 class="title-with-icon">${icon('pause')} ${t("sc_panel_title")} <span class="ghint">${t("sc_panel_hint", { n: pausedList.length })}</span></h2>
      ${pausedHtml}
    </div>

    <div style="margin-top:20px;">
      ${t("sc_history_title")} + ${t("sc_history_hint")}
      ${historyHtml}
    </div>
  `;

  // 绑定按钮事件
  el.querySelectorAll(".ctl-btn").forEach(b => b.addEventListener("click", () => doCtl(b)));
  el.querySelectorAll(".svctl-btn").forEach(b => b.addEventListener("click", () => doSvcCtl(b)));
}

// 端口 -> 受管手动进程服务 id(服务表行尾按钮用)
const MANAGE_PROC_BY_PORT = {};
MANAGE_UNITS.filter(u => u.kind === "proc").forEach(u => MANAGE_PROC_BY_PORT[u.port] = u.id);
// systemd 单元名 -> 受管 id(P0-6 行首状态点; 本列表单元名 = id + ".service")
const MANAGE_SVC_BY_UNIT = {};
MANAGE_UNITS.filter(u => u.kind === "systemd").forEach(u => { MANAGE_SVC_BY_UNIT[u.id + ".service"] = u.id; });

// P0-6: 行首状态点按受管单元状态上色(15s 缓存; fillCtl 的按钮查询保持独立实时不受影响)
const svcDotCache = {};
async function fillSvcDots() {
  if (BOOT.static) return;
  const dots = document.querySelectorAll(".svc-dot[data-unit]");
  const uids = [...new Set([...dots].map(d => d.dataset.unit))];
  const now = Date.now();
  await Promise.all(uids.map(async (uid) => {
    const c = svcDotCache[uid];
    if (c && now - c.t < 15000) return;
    try {
      const r = await fetch("/api/manage?unit=" + encodeURIComponent(uid) + "&lang=" + encodeURIComponent(LANG), { cache: "no-store" });
      svcDotCache[uid] = { t: Date.now(), st: await r.json() };
    } catch (err) {
      svcDotCache[uid] = { t: Date.now(), st: null };   // 查询失败 → 保持灰点
    }
  }));
  dots.forEach(d => {
    const st = (svcDotCache[d.dataset.unit] || {}).st;
    d.classList.remove("off");   // 初始灰态由下面的 toggle 重设, 防止 off/on 并存
    d.classList.toggle("on", !!(st && st.ok && st.active === "active"));
    d.classList.toggle("bad", !!(st && st.ok && st.active !== "active"));
    d.classList.toggle("off", !(st && st.ok));   // 查询失败/未知 → 灰
  });
}

let _fillCtlAt = 0, _fillCtlPromise = null;
async function fillCtl() {
  if (BOOT.static) return;
  const now = Date.now();
  if (_fillCtlPromise) return _fillCtlPromise;
  if (now - _fillCtlAt < 15000) return;
  _fillCtlAt = now;
  const btns = document.querySelectorAll(".ctl-btn");
  _fillCtlPromise = Promise.all([...btns].map(async (b) => {
    const uid = b.dataset.ctl;
    b.setAttribute("aria-disabled", "true");
    try {
      const r = await fetch("/api/manage?unit=" + encodeURIComponent(uid) + "&lang=" + encodeURIComponent(LANG), { cache: "no-store" });
      const st = await r.json();
      const running = st && st.ok && st.active === "active";
      b.textContent = running ? t("ctl_pause") : t("ctl_resume");
      b.dataset.action = running ? "stop" : "start";
      b.setAttribute("aria-disabled", "false");
    } catch (e) { b.innerHTML = icon("err", 13); b.title = e.message; }
  })).finally(() => { _fillCtlPromise = null; });
  return _fillCtlPromise;
}

  document.querySelectorAll(".ctl-btn").forEach(b => b.addEventListener("click", () => doCtl(b)));
function uiPrompt(message) {
  const modal = $("ui-modal"), msg = $("ui-dialog-msg"), input = $("ui-dialog-input"), ok = $("ui-ok"), cancel = $("ui-cancel");
  if (!modal || !msg || !input || !ok || !cancel) return Promise.resolve('');
  msg.textContent = message; input.value = ''; input.hidden = false; modal.hidden = false; document.body.classList.add("modal-open");
  return new Promise(resolve => {
    let done = false;
    const finish = value => { if (done) return; done = true; modal.hidden = true; input.hidden = true; document.body.classList.remove("modal-open"); cleanup(); resolve(value); };
    const onKey = e => { if (e.key === "Escape") finish(''); if (e.key === "Enter") finish(input.value.trim()); };
    const cleanup = () => { ok.removeEventListener("click", yes); cancel.removeEventListener("click", no); modal.removeEventListener("click", outside); document.removeEventListener("keydown", onKey); };
    const yes = () => finish(input.value.trim()), no = () => finish(''), outside = e => { if (e.target === modal) finish(''); };
    ok.addEventListener("click", yes); cancel.addEventListener("click", no); modal.addEventListener("click", outside); document.addEventListener("keydown", onKey); input.focus();
  });
}
function uiConfirm(message) {
  const modal = $("ui-modal"), msg = $("ui-dialog-msg"), input = $("ui-dialog-input"), ok = $("ui-ok"), cancel = $("ui-cancel");
  if (!modal || !msg || !ok || !cancel) return Promise.resolve(false);
  msg.textContent = message;
  if (input) { input.value = ''; input.hidden = true; }
  modal.hidden = false;
  document.body.classList.add("modal-open");
  return new Promise(resolve => {
    let done = false;
    const finish = value => { if (done) return; done = true; modal.hidden = true; document.body.classList.remove("modal-open"); cleanup(); resolve(value); };
    const onKey = e => { if (e.key === "Escape") finish(false); if (e.key === "Enter") finish(true); };
    const cleanup = () => { ok.removeEventListener("click", yes); cancel.removeEventListener("click", no); modal.removeEventListener("click", outside); document.removeEventListener("keydown", onKey); };
    const yes = () => finish(true), no = () => finish(false), outside = e => { if (e.target === modal) finish(false); };
    ok.addEventListener("click", yes); cancel.addEventListener("click", no); modal.addEventListener("click", outside); document.addEventListener("keydown", onKey);
    ok.focus();
  });
}
let uiNoticeTimer = null;
function uiNotice(message) {
  const el = $("ui-notice"); if (!el) return;
  el.textContent = message || ""; el.hidden = !message;
  clearTimeout(uiNoticeTimer); if (message) uiNoticeTimer = setTimeout(() => { el.hidden = true; }, 3600);
}

async function doCtl(btn) {
  const uid = btn.dataset.ctl, action = btn.dataset.action;
  if (!await uiConfirm(t("m_confirm", { label: MANAGE_LABELS[action] || action, unit: uid }))) return;
  btn.setAttribute("aria-disabled", "true");
  btn.textContent = t("m_doing");
  try {
    const r = await apiPost("/api/manage?lang=" + encodeURIComponent(LANG),
      { unit: uid, action });
    const d = await r.json();
    btn.innerHTML = icon(d.ok ? "ok" : "err", 13) + " " + escHtml(d.msg || "");
    btn.title = d.msg || "";
    setTimeout(() => { load(true); fillCtl(); }, 800); // 刷新状态
  } catch (e) {
    btn.innerHTML = icon("err", 13);
    btn.title = e.message;
  }
}

// --- 通用服务暂停/恢复 (svcctl): SIGSTOP 冻结(端口保持)/SIGCONT 解冻 ---
function fmtUp(sec) {
  if (!sec || sec < 60) return "—";
  const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}
function fmtRes(e) {
  const r = e.res;
  if (!r) return "";
  // cpu 取整与 dpayload 同粒度: 轮询间行 HTML 稳定, 增量渲染可复用未变行
  return `<span class='svc-res' title='${t("svc_res_title")}'>${Math.round(r.cpu)}% · ${r.mem_mb >= 1024 ? (r.mem_mb / 1024).toFixed(1) + "G" : Math.round(r.mem_mb) + "M"} · ${fmtUp(r.up_sec)}</span>`;
}
function svBtn(e) {
  if (!e.manageable || e.is_self) return "";
  const paused = !!e.svcctl_paused;
  return `<span class='svctl-btn' data-svcp='${e.port}' data-svca='${paused ? "resume" : "pause"}' role='button' tabindex='0'>${icon(paused ? "play" : "pause", 12)} ${paused ? t("ctl_resume") : t("ctl_pause")}</span>`;
}
// 通用结果 toast(成功/失败反馈, 首页迷你按钮用)
function uiToast(msg, ico) {
  const d = document.createElement("div");
  d.className = "copy-toast";
  d.innerHTML = icon(ico || "ok", 13) + " " + escHtml(msg || "");
  document.body.appendChild(d);
  setTimeout(() => { d.style.opacity = "0"; setTimeout(() => d.remove(), 350); }, 1400);
}
async function doSvcCtl(btn) {
  const mini = btn.dataset.svmini === "1";
  const port = +btn.dataset.svcp, action = btn.dataset.svca;
  const name = btn.dataset.svcn || (":" + port);
  if (action === "pause" && !await uiConfirm(t("sc_confirm_pause", { name, port }))) return;
  btn.setAttribute("aria-disabled", "true");
  if (!mini) btn.textContent = t("m_doing");
  try {
    const r = await apiPost("/api/svcctl", { port, action });
    const d = await r.json();
    if (mini) uiToast(d.msg || (d.ok ? "OK" : "FAIL"), d.ok ? "ok" : "err");
    else { btn.innerHTML = icon(d.ok ? "ok" : "err", 13) + " " + escHtml(d.msg || ""); btn.title = d.msg || ""; }
    setTimeout(() => load(true), 800);
  } catch (e) {
    if (mini) uiToast(e.message, "err"); else { btn.innerHTML = icon("err", 13); btn.title = e.message; }
  }
}
document.addEventListener("click", (ev) => {
  const b = ev.target.closest(".svctl-btn");
  if (!b) return;
  ev.preventDefault(); ev.stopPropagation();   // 迷你按钮嵌在 <a> 磁贴内: 拦截导航
  if (b.getAttribute("aria-disabled") !== "true") doSvcCtl(b);
});

// --- 首屏快照缓存(localStorage): 打开页面先用上次数据秒渲染, 后台再拉新覆盖 ---
// 慢接口(/api/repos 冷启动 ~14s)不再阻塞首屏; 右上刷新钮照常拉最新。
const SNAP_K = "svc-snap1:";
function snapGet(k) {
  try { const raw = localStorage.getItem(SNAP_K + k); return raw ? JSON.parse(raw) : null; }
  catch (e) { return null; }
}
function snapSet(k, v) {
  try { localStorage.setItem(SNAP_K + k, JSON.stringify(v)); } catch (e) { /* 超限/隐私模式: 忽略 */ }
}

function applyFragment(part, selector, html) {
  const box = document.createElement("template");
  box.innerHTML = html.trim();
  const next = box.content.querySelector(selector);
  const old = document.querySelector(selector);
  if (next && old) {
    if (old.classList.contains("cat-off")) next.classList.add("cat-off");
    old.replaceWith(next);
    const i = pagesHomeOrder ? pagesHomeOrder.indexOf(old) : -1;   // P1: replaceWith 后同步引用, 防跨断点回桌面把旧骨架放回
    if (i >= 0) pagesHomeOrder[i] = next;
  }
  else if (part === "toolchips" && next) {
    const home = isMobile() ? document.querySelector('.pg[data-p="0"]') : document.querySelector("#pages");
    if (home) home.appendChild(next);
    if (pagesHomeOrder && !pagesHomeOrder.includes(next)) pagesHomeOrder.push(next);
    if (!isMobile() && curCat !== "home") next.classList.add("cat-off");
  }
  else return false;
  if (part === "toolchips") renderToolchips();
  return true;
}

async function hydrateFragments() {
  if (BOOT.static) return;
  const jobs = [
    ["goals", "#goals"],
    ["events", "#events"],
    ["toolchips", "#toolchips"],
  ];
  await Promise.all(jobs.map(async ([part, selector]) => {
    const snap = snapGet("frag:" + part);          // 先落快照, 骨架屏立即变实数据
    if (snap && snap.html) {
      try { if (applyFragment(part, selector, snap.html)) remeasureTrack(); } catch (e) {}
    }
    try {
      const r = await fetch("/api/fragment?p=" + part + "&lang=" + encodeURIComponent(LANG), { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const html = await r.text();
      if (applyFragment(part, selector, html)) {
        snapSet("frag:" + part, { html });
        remeasureTrack();   // fragment 落地改变当前页高度, 立即重测(RO 兜底其余异步)
      }
    } catch (err) {
      console.error("fragment hydrate failed: " + part, err);
    }
  }));
}

function applyApiData(data) {
  if (!BOOT.static) {
    $("updated").textContent = new Date(data.updated * 1000).toLocaleString(LOCALE_TAG);
    lastUpdatedTs = data.updated * 1000;
    updateFooter(data.updated);
  }
  services = data.services;
  renderToolchips();
  applyFilter();
  renderOverview(data);          // 概要摘要(指标/需要处理/最近活动)
  loadRepos();                    // 仓库面板(客户端 60s 缓存; 面板内按钮强制重算)
}

let refreshInFlight = null;
function updateFooter(ts) {
  const el = $("footer-updated");
  if (!el) return;
  const when = Number(ts) ? new Date(Number(ts) * 1000).toLocaleString(LOCALE_TAG) : "";
  el.textContent = when ? ' · ' + t("footer_updated", {time: when}) : "";
}
async function load(alsoSys) {
  if (refreshInFlight) return refreshInFlight;
  const btns = [$("refresh"), $("fab-refresh")].filter(Boolean);
  btns.forEach(b => { b.classList.add("spinning"); b.setAttribute("aria-disabled", "true"); });

  if (!BOOT.static) {
    refreshHomeUsage();
    refreshGithubHeatmap();
  }
  refreshInFlight = (async () => {
    try {
      if (BOOT.static) {
        const previousChart = BOOT.chartData;
        await loadStaticMachineSnapshot(!!alsoSys);
        if (publicGithubView() === 'feed') renderPublicFeed();
        if (BOOT.apiData && BOOT.apiData.ok !== false) applyApiData(BOOT.apiData);
        if (BOOT.sysData) renderSys(BOOT.sysData);
        if (BOOT.machinesData) renderMachines(BOOT.machinesData);
        if (curVmDetailId) openVmDetail(curVmDetailId);
        if (BOOT.chartData !== previousChart) staticChartOffset = 0;
        drawChart();
        syncStaticChartReplay();
        refreshHomeUsage(true);
        if (curCat === 'agent') await refreshAgentsPage();
        if (curCat === 'usage') await refreshUsagePage(!!alsoSys);
        if (curCat === 'workbench') renderWorkbench();
        return;
      }
      ompCache = null; tasksCache = null; tmuxCache = null; // 手动刷新清面板缓存,拿到最新 agent/tmux/任务状态
      const snap = snapGet("api");
      if (snap && snap.data) {                 // 快照先行: 不等网络
        try { applyApiData(snap.data); } catch (e) { console.error("snapshot render failed", e); }
      }
      try {
        const r = await fetch("/api", { cache: "no-store" });
        const data = await r.json();
        applyApiData(data);
        snapSet("api", { data });
      } catch (err) {
        console.error("refresh failed", err);
      }
      if (alsoSys) loadMachines();
    } finally {
      btns.forEach(b => { b.classList.remove("spinning"); b.setAttribute("aria-disabled", "false"); });
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

// 统一全站刷新调度器：防重入、联动当前页数据刷新，顶栏按钮与下拉刷新共享
async function triggerSharedRefresh(opts = {}) {
  if (BOOT.static) {
    await Promise.all([load(true), schedulePublicGithub(true)]);
    if (curCat === 'activity' && prState().tab === 'tasks') await thRenderTasks(true);
    return;
  }
  const isPull = !!opts.isPull;
  try {
    await load(true);
    if (curCat === 'usage' && curUsageTab === 'masking') return await refreshMasking(true);
    if (typeof page !== "undefined") {
      if (page === 1 && typeof renderActivityPage === "function") {
        await renderActivityPage();
      } else if (page === 2 && typeof initAgentsPage === "function") {
        await initAgentsPage();
      } else if (page === 3) {
        await refreshUsagePage(true);
      } else if (page === 4) {
        renderWorkbench();
        if (typeof filter !== "undefined" && filter === "tailscale" && typeof renderNetworkPage === "function") {
          await renderNetworkPage(true);
        } else if (typeof filter !== "undefined" && filter === "omp" && typeof loadAgents === "function") {
          await loadAgents().then(renderAgentPanel);
        } else if (typeof filter !== "undefined" && filter === "watchdog" && typeof loadTasks === "function") {
          await loadTasks().then(renderWatchdogPanel);
        } else if (typeof filter !== "undefined" && filter === "tmux" && typeof loadTmux === "function") {
          await loadTmux().then(renderTmuxPanel);
        } else if (typeof filter !== "undefined" && filter === "manage" && typeof loadManage === "function") {
          await loadManage();
        }
      }
    }
  } catch (err) {
    console.error("[svc-dashboard] shared refresh failed:", err);
  }
}

/* ================================================================
   概要摘要 + 告警中心(轻量) + 日志时间线 —— 移动端概要/日志页的数据层。
   桌面端 renderOverview 直接返回,布局零变化。
   /api/goals 15s 缓存,概要与日志页共用。 */
// Public Pages uses one clock and one request for all GitHub panels. Only the
// current view is rendered; switching tabs can reuse the in-memory snapshot.
function publicGithubView() {
  if (curCat === 'home') return 'home';
  if (curCat === 'activity' && ['feed', 'prs'].includes(prState().tab)) return prState().tab;
  return null;
}
function refreshPublicGithub() {
  if (!publicGithub.pending) {
    publicGithub.pending = readPublicGithubSnapshot()
      .then(validatePublicGithubSnapshot, () => validatePublicGithubSnapshot(null))
      .finally(() => {
        publicGithub.checkedAt = Date.now();
        publicGithub.pending = null;
        schedulePublicGithub();
      });
  }
  return publicGithub.pending;
}
async function loadStaticGithubSnapshot() {
  if (publicGithub.checkedAt === null || publicGithub.pending) await refreshPublicGithub();
  return publicGithubKeys;
}
function schedulePublicGithub(force = false) {
  if (!BOOT.static) return;
  clearTimeout(publicGithub.timer);
  publicGithub.timer = null;
  const view = publicGithubView();
  if (document.hidden) return;
  if (!view) return force && curCat === 'activity' ? refreshPublicGithub() : undefined;
  if (!publicGithub.pending) {
    const dueIn = publicGithub.checkedAt === null ? 0 : PUBLIC_GITHUB_INTERVAL - (Date.now() - publicGithub.checkedAt);
    if (!force && dueIn > 0) publicGithub.timer = setTimeout(schedulePublicGithub, dueIn);
    else refreshPublicGithub();
  }
  renderPublicGithubView(view);
  return publicGithub.pending;
}
function updatePublicGithubStatus(el, key, truncated = false) {
  if (!el) return;
  const section = publicGithubKeys[key];
  let text = t(publicGithub.pending ? 'a_loading' : 'extensions_unavailable');
  if (section) {
    const time = new Date(section.updated_at * 1000).toLocaleString(LOCALE_TAG);
    const stale = section.stale || section.error || publicGithub.delayed.has(key) ||
      Date.now() - section.updated_at * 1000 >= PUBLIC_GITHUB_STALE_AFTER;
    text = [t('footer_updated', {time}), stale && t('pr_stale'), truncated && section.truncated && t('pr_truncated')]
      .filter(Boolean).join(' · ');
  }
  if (el.textContent !== text) el.textContent = text;
}
function publicGithubControl(anchor, id, key, allowRefresh = false) {
  if (!anchor) return;
  let status = $(id);
  if (!status) {
    const row = document.createElement('div');
    row.className = 'page-tools';
    status = document.createElement('span');
    status.id = id;
    status.className = 'page-hint';
    status.setAttribute('role', 'status');
    row.append(status);
    if (allowRefresh) {
      const button = document.createElement('button');
      button.type = 'button';
      button.id = `${id}-refresh`;
      button.className = 'btn';
      button.textContent = t('refresh');
      button.addEventListener('click', () => schedulePublicGithub(true));
      row.append(button);
    }
    anchor.before(row);
  }
  $(id + '-refresh')?.setAttribute('aria-disabled', String(!!publicGithub.pending));
  updatePublicGithubStatus(status, key);
}
function isGoalCompletion(event) {
  return event.src === 'done' || event.kind === 'complete';
}
function publicMachineActivity() {
  const source = BOOT.goalsData;
  if (publicGithub.machineActivitySource !== source) {
    publicGithub.machineActivitySource = source;
    publicGithub.machineActivity = (Array.isArray(source?.events) ? source.events : []).flatMap(event => {
      if (!Number.isFinite(event?.ts) || event.ts <= 0 || event.kind === 'commit') return [];
      if (isGoalCompletion(event)) return [];
      if (event.src === 'watchdog') {
        const kind = Object.hasOwn(EV_META, event.kind) ? event.kind : 'other';
        return [{ts: event.ts, kind, src: 'watchdog', text: t('act_watchdog')}];
      }
      return [];
    });
  }
  return publicGithub.machineActivity || [];
}
function renderPublicFeed(force = false) {
  const activity = publicGithubKeys.activity, machineActivity = publicMachineActivity();
  $('act-filters')?.querySelector('[data-af="local"]')?.setAttribute('hidden', '');
  publicGithubControl($('act-filters'), 'act-github-fresh', 'activity', true);
  if ($('act-github-fresh')) $('act-github-fresh').parentElement.hidden = false;
  if ((activity || machineActivity.length || publicGithub.checkedAt !== null) &&
      (force || publicGithub.feed !== activity || publicGithub.feedMachineActivity !== machineActivity)) {
    publicGithub.feed = activity;
    publicGithub.feedMachineActivity = machineActivity;
    renderActivityFeed(activity || machineActivity.length ? {events: [...(activity?.events || []), ...machineActivity].sort((a, b) => b.ts - a.ts)} : null);
  }
}
function renderPublicPullRequests() {
  const state = prState(), panel = $('pr-panel');
  if (!panel) return;
  const mounted = !!$('pr-list');
  if (!mounted) mountPullRequests(panel, state);
  if (!mounted || state.data !== publicGithubKeys.pullrequests) {
    state.data = publicGithubKeys.pullrequests;
    updatePullRequests();
  }
  $('pr-refresh')?.setAttribute('aria-disabled', String(!!publicGithub.pending));
  updatePublicGithubStatus($('pr-fresh'), 'pullrequests', true);
}
function renderPublicGithubView(view) {
  if (view === 'feed') return renderPublicFeed();
  if (view === 'prs') return renderPublicPullRequests();
  const { pullrequests, githubContributions } = publicGithubKeys;
  const activity = publicGithubKeys.activity;
  publicGithubControl($('hp-pr-body'), 'hp-pr-fresh', 'pullrequests', true);
  publicGithubControl($('hp-activity-list'), 'hp-activity-fresh', 'activity');
  publicGithubControl($('hp-github-chart'), 'hp-github-fresh', 'githubContributions');
  if (!activity && publicGithub.checkedAt === null) return;
  const previous = publicGithub.home, machineActivity = publicMachineActivity();
  if (previous.pullrequests !== pullrequests) {
    homePrData = pullrequests;
    renderHomePr();
  }
  if (previous.activity !== activity) {
    if (activity) renderSnapshotRepositories(activity.events);
    else renderRecentRepositories(null);
  }
  if (previous.activity !== activity || previous.pullrequests !== pullrequests || previous.machineActivity !== machineActivity) {
    renderHomeActivityLog([...(activity?.events || []), ...machineActivity], []);
  }
  if (previous.githubContributions !== githubContributions || previous.activity !== activity) {
    githubHeatmapData = githubContributions && { ...githubContributions, activityEvents: activity?.events,
      activityUpdatedAt: activity?.updated_at };
    if (githubHeatmapData) {
      renderGithubHeatmap();
      renderMonthCalendar();
    }
  }
  if (!previous.checked || previous.pullrequests !== pullrequests || previous.githubContributions !== githubContributions) renderHomeRepoRanks();
  publicGithub.home = { activity, pullrequests, githubContributions, machineActivity, checked: publicGithub.checkedAt !== null };
}

let lastUpdatedTs = Date.now();
let goalsCache = { t: 0, data: null };
const LOG_LIMIT = 200;
async function fetchGoalsData(force) {
  if (BOOT.static) {
    const { activity } = await loadStaticGithubSnapshot();
    const data = BOOT.goalsData || {};
    const events = (data.events || []).filter(event => event.kind !== 'commit');
    return { ...data, events: [...(activity?.events || []), ...events].sort((a, b) => b.ts - a.ts) };
  }
  const now = Date.now();
  if (!force && goalsCache.data && now - goalsCache.t < 15000) return goalsCache.data;
  const snap = snapGet("goals");
  if (!force && snap && snap.data) {
    goalsCache = { t: now, data: snap.data };
    fetch("/api/goals?limit=" + LOG_LIMIT + "&lang=" + encodeURIComponent(LANG), { cache: "no-store" })
      .then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(d => { goalsCache = { t: Date.now(), data: d }; snapSet("goals", { data: d });
                   if (page === 1) renderActivityPage(); })
      .catch(err => console.error("goals refresh failed", err));
    return snap.data;
  }
  try {
    const r = await fetch("/api/goals?limit=" + LOG_LIMIT + "&lang=" + encodeURIComponent(LANG), { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    if (d && d.updated) lastUpdatedTs = Math.max(lastUpdatedTs, d.updated * 1000);
    goalsCache = { t: now, data: d };
    snapSet("goals", { data: d });
  } catch (err) {
    console.error("goals refresh failed", err);
    if (!force && page === 1) {
      setTimeout(() => { if (page === 1 && !goalsCache.data) renderActivityPage(); }, 3000);
    }
  }
  return goalsCache.data;
}

function agoStr(sec) {
  if (sec == null) return "—";
  sec = Math.max(0, sec);
  if (sec < 60) return t("g_ago_s", { s: Math.round(sec) });
  if (sec < 3600) return t("g_ago_m", { m: Math.floor(sec / 60) });
  if (sec < 86400) return t("g_ago_h", { h: Math.floor(sec / 3600) });
  return t("g_ago_d", { d: Math.floor(sec / 86400) });
}
function agoFromTs(ts) { return agoStr((Date.now() - ts * 1000) / 1000); }

// P1-9: agent 卡/表摘要剥离 markdown 记号(标题# 强调*_` 引用> 链接只留文字)
function stripMd(s) {
  return String(s ?? "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[#*_~`>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// --- 事件类型元数据: 图标(双通道) + 语义组(ok/warn/fail/recover) ---
const EV_META = {
  complete: { ico: "ok", grp: "ok", key: "evk_complete" },
  recover:  { ico: "up", grp: "recover", key: "evk_recover" },
  restart:  { ico: "retry", grp: "fail", key: "evk_restart" },
  nudge:    { ico: "bell", grp: "warn", key: "evk_nudge" },
  pause:    { ico: "⏸", grp: "warn", key: "evk_pause" },
  reclaim: { ico: "trash", grp: "ok", key: "evk_reclaim" },
  cleanup:  { ico: "trash", grp: "ok", key: "evk_cleanup" },
  commit:   { ico: "branch", grp: "ok", key: "evk_commit" },
  other:    { ico: "·", grp: "ok", key: "evk_other" },
};

// --- 告警(需要处理): 忽略记录存 localStorage(同 goal+类型不再提醒) ---
const IGN_KEY = "svc-ignored-alerts";
function ignoredSet() { try { return new Set(JSON.parse(localStorage.getItem(IGN_KEY) || "[]")); } catch (e) { return new Set(); } }
function addIgnore(key) {
  const s = ignoredSet(); s.add(key);
  try { localStorage.setItem(IGN_KEY, JSON.stringify([...s])); } catch (e) {}
}
function goalAlerts(goals) {
  const out = [];
  (goals || []).forEach(g => {
    const id = g.gid || g.session || g.name;
    const sub = g.idle_sec != null ? t("g_last") + ": " + agoStr(g.idle_sec) : "";
    let a = null;
    if (g.light === "paused") a = { sev: "warn", key: "paused|" + id, icon: ["pause", "t-warn"], msg: t("al_paused") };
    else if (g.light === "lost") a = { sev: "bad", key: "lost|" + id, icon: ["warn", "t-red"], msg: t("al_lost") };
    else if (g.light === "done") a = { sev: "done", key: "done|" + id, icon: ["ok", "t-green"], msg: t("al_done") };
    else if (g.stalled) a = { sev: "warn", key: "stalled|" + id, icon: ["clock", "t-warn"], msg: t("al_stalled") };
    else if (g.light === "retry") a = { sev: "warn", key: "retry|" + id, icon: ["retry", "t-warn"], msg: t("g_retry") };
    if (a) out.push({ sev: a.sev, key: a.key, icon: a.icon, msg: a.msg,
                      name: g.name || g.session || "—", sub: sub, cmd: g.resume_cmd || "" });
  });
  return out;
}
function renderAlerts(alerts) {
  const el = $("alert-body"), panel = $("alerts");
  if (!el) return;
  if (panel) panel.hidden = !alerts.length;
  if (!alerts.length) { el.innerHTML = ""; return; }
  el.innerHTML = alerts.map(a => `
    <div class="alert-item" data-key="${escAttr(a.key)}">
      <span class="al-ico ${a.icon[1]}">${icon(a.icon[0], 15)}</span>
      <div class="al-main">
        <div class="al-line"><span class="al-name">${escHtml(a.name)}</span><span class="al-msg">${escHtml(a.msg)}</span></div>
        ${a.sub ? `<div class="al-sub">${escHtml(a.sub)}</div>` : ""}
      </div>
      <div class="al-act">
        ${a.cmd ? `<span class="al-btn gcopy" data-cmd="${escAttr(a.cmd)}" role="button" tabindex="0" title="${escAttr(a.cmd)}">${icon("copy", 13)}</span>` : ""}
        <span class="al-btn detail" role="button" tabindex="0">${t("al_detail")}</span>
        <span class="al-btn ignore" role="button" tabindex="0">${t("al_ignore")}</span>
      </div>
    </div>`).join("");
}

const IMG_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;

// 自动发布器产生的固定维护提交只折叠历史，始终保留最新一条作为发布状态。
function isStaticPublishCommit(e) {
  if (!e || e.kind !== "commit" || e.repo !== "svc-dashboard") return false;
  const subject = String(e.subject || e.text || "").split("\n", 1)[0].trim();
  return /^Update sanitized static snapshot(?:\s|$)/i.test(subject);
}

function withLatestStaticPublishCommit(events) {
  const list = events || [];
  let latestIndex = -1, latestTs = -Infinity;
  list.forEach((e, i) => {
    if (!isStaticPublishCommit(e)) return;
    const ts = Number(e.ts) || 0;
    if (ts > latestTs) { latestTs = ts; latestIndex = i; }
  });
  return list.filter((e, i) => !isStaticPublishCommit(e) || i === latestIndex);
}

function isGithubCommit(event) {
  return event.kind === 'commit' && ['github', 'both'].includes(event.origin);
}
let homeActFilter = "all";
let cachedHomeEvents = null;
let cachedHomeGoals = null;
let homeGithubPushes = [];
function publicPushEvents(events) {
  return (Array.isArray(events) ? events : []).filter(e => isGithubCommit(e) && /^[a-f0-9]{40}$/.test(e.sha || '') &&
    !['gh-pages', 'github-data'].includes(e.branch || '') && typeof (e.repo || e.name) === 'string');
}
let repoShareSource = 'pushes';
let homePrData, homePrRequest, homePrAt = 0;

function homePrItems() {
  return (Array.isArray(homePrData?.items) ? homePrData.items : []).filter(p => p?.private === false);
}
function upstreamPrItems() {
  const owner = String(homePrData?.login || PUBLIC_GITHUB_OWNER).toLowerCase();
  return homePrItems().filter(p => typeof p.repo === 'string' &&
    p.repo.split('/')[0].toLowerCase() !== owner);
}
function homePrLink(p) {
  return /^[\w.-]+\/[\w.-]+$/.test(p.repo || '') && Number.isSafeInteger(p.number) && p.number > 0
    ? `https://github.com/${p.repo}/pull/${p.number}` : '#cat=activity&tab=prs';
}
function refreshHomePr(force = false) {
  if (!$('hp-pr-body') || homePrRequest || (!force && Date.now() - homePrAt < 120000)) return homePrRequest;
  homePrAt = Date.now();
  homePrRequest = (async () => {
    const data = await tlGet('/api/pullrequests');
    if (data?.ok || !homePrData?.ok) homePrData = data;
  })().catch(() => {}).finally(() => { homePrRequest = null; renderHomePr(); renderHomeActivityLog(); renderHomeRepoRanks(); });
  return homePrRequest;
}
let homeRepoShareData = {commits: null, prs: null};
function summarizeRepoRows(rows, now = Date.now()) {
  const start = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() - 11, 1);
  const totals = new Map();
  for (const {repo, date, count} of rows || []) {
    if (typeof repo !== 'string' || !/^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9_.-]{1,100}$/.test(repo) || repo.endsWith('/.') || repo.endsWith('/..')) continue;
    const ts = Date.parse(date);
    if (!Number.isFinite(ts) || ts < start || ts > now || !Number.isSafeInteger(count) || count < 1) continue;
    const key = repo.toLowerCase(), row = totals.get(key) || {repo, count:0, latest:0};
    row.count += count;
    if (ts > row.latest) { row.latest = ts; row.repo = repo; }
    totals.set(key, row);
  }
  return [...totals.values()].sort((a,b) => b.count - a.count || b.latest - a.latest || a.repo.localeCompare(b.repo));
}
function renderHomeRepoRanks() {
  const render = (id, rows, countKey, stale, truncated = false) => {
    const host = $(id);
    if (!host || rows === undefined) return null;
    if (rows === null) { host.innerHTML = `<p class="page-hint">${escHtml(t('hp_repo_rank_unavailable'))}</p>`; return null; }
    const totals = summarizeRepoRows(rows);
    const top = totals.slice(0, 5);
    host.innerHTML = (top.length ? `<ol>${top.map(({repo,count}) => `<li><a href="${escAttr(`https://github.com/${repo}`)}" title="${escAttr(repo)}" target="_blank" rel="noopener">${escHtml(repo)}</a><span>${escHtml(t(countKey, {n:count.toLocaleString(LANG)}))}</span></li>`).join('')}</ol>` : `<p class="page-hint">${escHtml(t('ev_none'))}</p>`)
      + (stale || truncated ? `<p class="page-hint">${[stale && t('pr_stale'), truncated && t('pr_truncated')].filter(Boolean).map(escHtml).join(' · ')}</p>` : '');
    return totals;
  };
  const commits = render('hp-repo-rank-list', githubHeatmapData?.ok && Array.isArray(githubHeatmapData.projectCommits) ? githubHeatmapData.projectCommits.map(p => ({repo:p.repo,date:p.date,count:p.commits})) : githubHeatmapData === undefined ? undefined : null, 'hp_repo_rank_count', githubHeatmapData?.stale);
  if (commits) homeRepoShareData.commits = commits;
  const prs = render('hp-upstream-rank-list', homePrData?.ok ? upstreamPrItems().map(p => ({repo:p.repo,date:p.createdAt,count:1})) : homePrData === undefined ? undefined : null, 'hp_upstream_rank_count', homePrData?.stale, homePrData?.truncated);
  if (prs) homeRepoShareData.prs = prs;
  if ($('repo-share-dialog')?.open) renderRepoShareChart();
}
function homePrList(items) {
  return `<ul class="hp-pr-recent">${items.map(p => {
    const href = homePrLink(p);
    const status = p.state === 'MERGED' ? 'pr_merged' : p.state === 'CLOSED' ? 'pr_closed' : 'pr_open';
    return `<li><a href="${escAttr(href)}"${href.startsWith('https:') ? ' target="_blank" rel="noopener"' : ''}>${escHtml(p.title || '')}</a><small>${escHtml(p.repo)} #${Number(p.number)} · ${escHtml(t(status))}</small></li>`;
  }).join('')}</ul>`;
}
function showHomePrMonth(date, items) {
  let dialog = $('hp-pr-month-dialog');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'hp-pr-month-dialog';
    dialog.setAttribute('aria-labelledby', 'hp-pr-month-title');
    const isBackdrop = event => {
      if (event.target !== dialog) return false;
      const {left, right, top, bottom} = dialog.getBoundingClientRect();
      return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
    };
    let startedOutside = false;
    dialog.addEventListener('pointerdown', event => { startedOutside = isBackdrop(event); });
    dialog.addEventListener('pointercancel', () => { startedOutside = false; });
    dialog.addEventListener('click', event => {
      if (startedOutside && isBackdrop(event)) dialog.close();
      startedOutside = false;
    });
    document.body.append(dialog);
  }
  const label = new Intl.DateTimeFormat(LANG, {year:'numeric', month:'long', timeZone:'UTC'}).format(date);
  dialog.innerHTML = `<form method="dialog"><button type="submit" class="btn" aria-label="${escAttr(t('pr_nudge_close'))}">×</button></form>
    <h3 id="hp-pr-month-title" class="title-with-icon">${icon('calendar', 15)} ${escHtml(label)} · ${items.length.toLocaleString(LANG)} PR</h3>
    ${items.length ? homePrList(items) : `<p class="page-hint">${escHtml(t('pr_empty'))}</p>`}`;
  if (!dialog.open) dialog.showModal();
}
function renderHomePr() {
  const host = $('hp-pr-body');
  if (!host) return;
  if (!homePrData?.ok) { host.innerHTML = `<p class="page-hint">${escHtml(t('pr_unavailable'))}</p>`; return; }
  const now = new Date();
  const months = Array.from({length:12}, (_, i) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11 + i, 1)));
  const index = new Map(months.map((date, i) => [date.toISOString().slice(0,7), i]));
  const byMonth = Array.from({length:12}, () => []);
  const selected = homePrItems().filter(p => {
    const ts = Date.parse(p.createdAt);
    return Number.isFinite(ts) && ts >= months[0].getTime() && ts <= now.getTime();
  }).sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  for (const p of selected) byMonth[index.get(new Date(p.createdAt).toISOString().slice(0,7))].push(p);
  const counts = byMonth.map(items => items.length);
  const max = Math.max(1,...counts);
  const month = new Intl.DateTimeFormat(LANG, {month:'short',timeZone:'UTC'});
  const stats = [['hp_pr_opened', selected.length], ['pr_merged',selected.filter(p=>p.state==='MERGED').length], ['pr_open',selected.filter(p=>p.state==='OPEN').length]];
  host.innerHTML = `<div class="hp-pr-grid"><div><div class="page-hint">${escHtml(t('hp_pr_period'))}</div>
    <div class="hp-pr-stats">${stats.map(([label,n])=>`<div><strong>${n.toLocaleString(LANG)}</strong><small>${escHtml(t(label))}</small></div>`).join('')}</div></div>
    <div class="hp-pr-freq"><div class="page-hint">${escHtml(t('hp_pr_frequency'))}</div><div class="hp-pr-months">${counts.map((n,i)=>{
      const label = month.format(months[i]);
      const name = escAttr(`${label} · ${n} PR`);
      const dot = `<span class="hp-pr-dot"${n ? ` style="--pr-level:${.3 + .7*n/max}"` : ''} data-active="${n > 0}" aria-hidden="true"></span><small>${escHtml(label)}</small>`;
      return n ? `<div><button type="button" class="hp-pr-month" data-pr-month="${i}" aria-haspopup="dialog" title="${name}" aria-label="${name}">${dot}</button></div>`
        : `<div><span class="hp-pr-month" role="img" aria-label="${name}">${dot}</span></div>`;
    }).join('')}</div></div></div>
    ${selected.length ? homePrList(selected.slice(0,3)) : `<p class="page-hint">${escHtml(t('pr_empty'))}</p>`}
    ${(homePrData.truncated || homePrData.stale) ? `<p class="page-hint">${[homePrData.stale && t('pr_stale'),homePrData.truncated && t('pr_truncated')].filter(Boolean).map(escHtml).join(' · ')}</p>` : ''}`;
  host.querySelectorAll('[data-pr-month]').forEach(button => button.addEventListener('click', () => {
    const i = Number(button.dataset.prMonth);
    showHomePrMonth(months[i], byMonth[i]);
  }));
}

function activityLink(value, fallback = '#cat=activity') {
  if (typeof value !== 'string') return fallback;
  if (value.startsWith('#cat=')) return value;
  try {
    const url = new URL(value);
    if (url.origin === 'https://github.com' && !url.username && !url.password) return url.href;
  } catch { /* Use the activity page for missing or invalid links. */ }
  return fallback;
}

function renderHomeActivityLog(events, goals) {
  if (events) {
    cachedHomeEvents = events;
    homeGithubPushes = publicPushEvents(events);
    if ($('repo-share-dialog')?.open) renderRepoShareChart();
  }
  if (goals) cachedHomeGoals = goals;
  const list = $("hp-activity-list");
  if (!list) return;

  bindHomeActFilters();

  const evts = cachedHomeEvents || [];
  const gls = cachedHomeGoals || [];

  const cleanEvents = showStaticPublishCommits ? evts : withLatestStaticPublishCommit(evts);

  const items = [];

  gls.forEach(g => {
    const isRun = g.light === "active" || g.light === "retry";
    const isPaused = g.light === "paused" || g.light === "lost";
    if (!isRun && !isPaused) return;
    const statusTxt = isRun ? "Running" : "Paused";
    const statusCls = isRun ? "running" : "warn";
    items.push({
      ts: g.updated_at || g.created_at || (Date.now() / 1000),
      kind: "goal",
      name: g.label || g.name || g.goal_id || "goal",
      detail: g.desc || g.task || g.name || "Agent Goal Execution",
      duration: g.elapsed_sec ? fmtDurationLang(g.elapsed_sec) : "—",
      status: statusTxt,
      statusCls: statusCls,
      url: "#cat=tmux"
    });
  });

  cleanEvents.forEach(e => {
    if (isGoalCompletion(e)) return;
    const isCommit = e.kind === "commit";
    const isSync = isCommit && e.origin === "both";
    const kind = isSync ? "sync" : isCommit ? "commit" : "goal";
    const msg = (e.text || e.subject || "").split("\n")[0].trim() || (e.short_sha || "commit");
    items.push({
      ts: Number(e.ts) || 0,
      kind: kind,
      github: isGithubCommit(e),
      name: e.repo || e.name || (isCommit ? 'GitHub' : 'Goal'),
      detail: msg,
      duration: '—',
      status: isCommit ? (isSync ? t('gh_synced') : isGithubCommit(e) ? '' : t('gh_local')) : '',
      statusCls: '',
      url: e.url || (isCommit && e.repo ? `https://github.com/${PUBLIC_GITHUB_OWNER}/${encodeURIComponent(e.repo)}` : '#cat=activity')
    });
  });

  for (const p of homePrItems()) {
    for (const [date, label, cls] of [[p.createdAt, 'hp_pr_opened', 'running'], [p.mergedAt, 'pr_merged', 'ok']]) {
      const ts = Date.parse(date) / 1000;
      if (!Number.isFinite(ts)) continue;
      items.push({ ts, kind:'pr', name:p.repo, detail:`#${p.number} ${p.title || ''}`, status:t(label), statusCls:cls, url:homePrLink(p) });
    }
  }
  items.sort((a, b) => (b.ts || 0) - (a.ts || 0));

  const filtered = items.filter(it => {
    if (homeActFilter === "all") return true;
    if (homeActFilter === "pr") return it.kind === "pr";
    if (homeActFilter === "goal") return it.kind === "goal";
    if (homeActFilter === "github") return it.github === true;
    return true;
  });

  const countHint = $("hp-act-count-hint");
  if (countHint) {
    countHint.textContent = t('hp_pr_activity_count', {n:Math.min(filtered.length,16),total:filtered.length});
  }

  const displayList = filtered.slice(0, 16);
  if (!displayList.length) {
    list.innerHTML = `<li class="gempty">${escHtml(t('ev_none'))}</li>`;
    return;
  }

  list.innerHTML = displayList.map(it => {
    const href = activityLink(it.url);
    const external = href.startsWith('https:');
    const date = new Date(it.ts * 1000);
    const type = it.kind === 'pr' ? 'PR' : it.kind === 'goal' ? 'Goal' : t(it.github ? 'act_github' : 'act_commits');
    const glyph = it.kind === 'pr' ? 'branch' : it.kind === 'goal' ? 'bolt' : 'git';
    const time = it.ts > 0 && Number.isFinite(date.getTime())
      ? `<time datetime="${date.toISOString()}" title="${escAttr(date.toLocaleString(LOCALE_TAG))}">${escHtml(agoFromTs(it.ts))}</time>` : '';
    return `<li><a class="hp-activity-entry" href="${escAttr(href)}"${external ? ' target="_blank" rel="noopener"' : ''}>
      <span class="hp-activity-icon" data-kind="${escAttr(it.kind)}" aria-hidden="true">${icon(glyph, 15)}</span>
      <span class="hp-activity-copy"><strong title="${escAttr(it.detail)}">${escHtml(it.detail)}</strong>
        <span class="hp-activity-meta"><span>${escHtml(it.name)}</span><span>${escHtml(type)}</span>${it.status ? `<span data-state="${escAttr(it.statusCls)}">${escHtml(it.status)}</span>` : ''}${it.kind === 'goal' && it.duration && it.duration !== '—' ? `<span>${escHtml(it.duration)}</span>` : ''}</span>
      </span>
      <span class="hp-activity-tail">${time}<span aria-hidden="true">${icon(external ? 'ext' : 'chev', 13)}</span></span>
    </a></li>`;
  }).join('');
}

function bindHomeActFilters() {
  const container = $("hp-act-filter-pills");
  if (!container || container.dataset.bound) return;
  container.dataset.bound = "1";
  container.addEventListener("click", e => {
    const btn = e.target.closest(".hp-act-pill");
    if (!btn) return;
    container.querySelectorAll('.hp-act-pill').forEach(b => {
      b.classList.toggle('active', b === btn);
      b.setAttribute('aria-pressed', String(b === btn));
    });
    homeActFilter = btn.dataset.filter || 'all';
    renderHomeActivityLog();
  });
}

function repoShareItems() {
  let sourceRows;
  if (repoShareSource === 'commits') sourceRows = homeRepoShareData.commits || [];
  else if (repoShareSource === 'prs') sourceRows = homeRepoShareData.prs || [];
  else {
    const counts = new Map();
    for (const event of (homeGithubPushes.length ? homeGithubPushes : publicPushEvents(cachedHomeEvents))) {
      const repo = event.repo || event.name;
      counts.set(repo, (counts.get(repo) || 0) + 1);
    }
    sourceRows = [...counts].map(([repo,count]) => ({repo,count}));
  }
  const sorted = sourceRows.map(row => [row.repo, row.count]).sort((a,b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (sorted.length > 12) {
    const rest = sorted.splice(11);
    sorted.push([t('repo_share_other'), rest.reduce((sum,row) => sum + row[1], 0)]);
  }
  const total = sorted.reduce((sum,row) => sum + row[1], 0);
  return { total, rows: sorted.map(([repo,count]) => ({repo,count,percent:total ? count*100/total : 0})) };
}

function repoShareWedge(start, end) {
  const radius = 47, center = 50;
  if (end - start >= Math.PI*2 - 1e-5) {
    return `M 50 3 A 47 47 0 1 1 50 97 A 47 47 0 1 1 50 3 Z`;
  }
  const point = angle => [center + radius*Math.cos(angle), center + radius*Math.sin(angle)];
  const a = point(start), b = point(end), large = end-start > Math.PI ? 1 : 0;
  return `M ${center} ${center} L ${a[0]} ${a[1]} A ${radius} ${radius} 0 ${large} 1 ${b[0]} ${b[1]} Z`;
}

function renderRepoShareChart(activeIndex = 0) {
  const chart=$('repo-share-chart'), detail=$('repo-share-detail'), legend=$('repo-share-legend');
  if (!chart || !detail || !legend) return;
  const {total,rows}=repoShareItems();
  const titleKey = repoShareSource === 'commits' ? 'repo_share_commits_title' : repoShareSource === 'prs' ? 'repo_share_prs_title' : 'repo_share_title';
  const hintKey = repoShareSource === 'commits' ? 'repo_share_commits_hint' : repoShareSource === 'prs' ? 'repo_share_prs_hint' : 'repo_share_hint';
  const itemKey = repoShareSource === 'commits' ? 'repo_share_commit_item' : repoShareSource === 'prs' ? 'repo_share_pr_item' : 'repo_share_item';
  const selectedKey = repoShareSource === 'commits' ? 'repo_share_commit_selected' : repoShareSource === 'prs' ? 'repo_share_pr_selected' : 'repo_share_selected';
  $('repo-share-title').textContent = t(titleKey);
  $('repo-share-hint').textContent = t(hintKey);
  if (!total || !rows.length) {
    chart.innerHTML=''; detail.textContent=t('repo_share_empty'); legend.replaceChildren(); return;
  }
  const colors=CURATED_PALETTE;
  const wedges=[]; let angle=-Math.PI/2;
  rows.forEach((row,index)=>{
    const next=angle+2*Math.PI*row.count/total, color=colors[index%colors.length];
    wedges.push(`<path class="repo-share-wedge${index===activeIndex?' active':''}" d="${repoShareWedge(angle,next)}" fill="${color}" stroke="var(--bg-elev)" stroke-width=".7" tabindex="0" role="button" aria-label="${escAttr(t(itemKey,{repo:row.repo,count:row.count,percent:row.percent.toFixed(1)}))}" data-share-index="${index}"><title>${escHtml(t(itemKey,{repo:row.repo,count:row.count,percent:row.percent.toFixed(1)}))}</title></path>`);
    angle=next;
  });
  chart.setAttribute('aria-label',t(repoShareSource === 'commits' ? 'repo_share_commit_total' : repoShareSource === 'prs' ? 'repo_share_pr_total' : 'repo_share_total',{count:total}));
  chart.innerHTML=wedges.join('');
  legend.innerHTML=rows.map((row,index)=>`<li><button type="button" class="repo-share-legend-button" data-share-index="${index}"><i style="--repo-share-color:${colors[index%colors.length]}" aria-hidden="true"></i><span>${escHtml(row.repo)}</span><b>${row.count}</b><small>${row.percent.toFixed(1)}%</small></button></li>`).join('');
  const controls = [...chart.querySelectorAll('[data-share-index]'), ...legend.querySelectorAll('[data-share-index]')];
  const select = index => {
    const row = rows[index];
    detail.innerHTML = `<strong>${escHtml(row.repo)}</strong><span>${escHtml(t(selectedKey,{count:row.count,percent:row.percent.toFixed(1)}))}</span>`;
    for (const control of controls) {
      const active = Number(control.dataset.shareIndex) === index;
      control.classList.toggle('active', active);
      control.setAttribute('aria-pressed', String(active));
    }
  };
  select(activeIndex);
  for (const control of controls) {
    const activate = () => select(Number(control.dataset.shareIndex));
    control.addEventListener('pointerenter', activate);
    control.addEventListener('focus', activate);
    control.addEventListener('click', activate);
    if (control instanceof SVGElement) {
      control.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        event.stopPropagation();
        activate();
      });
    }
  }
}

function bindRepoShareDialog() {
  const dialog=$('repo-share-dialog'), buttons=[...document.querySelectorAll('.hp-repo-share-trigger')];
  if (!dialog || !buttons.length || buttons.every(button=>button.dataset.bound)) return;
  const close=()=>{if(dialog.open)dialog.close();};
  buttons.forEach(trigger => {
    if (trigger.dataset.bound) return;
    trigger.dataset.bound='1';
    trigger.addEventListener('click', async () => {
      repoShareSource = trigger.dataset.repoShare || 'pushes';
      if (!dialog.open) dialog.showModal();
      renderRepoShareChart();
      if (BOOT.static) return;
      if (repoShareSource === 'pushes') {
        const data=await fetchGoalsData(true);
        if(data?.events) {
          cachedHomeEvents = data.events;
          cachedHomeGoals = data.goals || cachedHomeGoals;
          homeGithubPushes = publicPushEvents(data.events);
          renderHomeActivityLog(data.events,data.goals);
          renderRepoShareChart();
        }
      } else {
        await refreshGithubHeatmap(true);
        if (repoShareSource === 'prs') await refreshHomePr(true);
        renderHomeRepoRanks();
        renderRepoShareChart();
      }
    });
  });
  $('repo-share-close')?.addEventListener('click',close);
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const {left, right, top, bottom} = dialog.getBoundingClientRect();
    if (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom) close();
  });
  dialog.addEventListener('close',()=>document.querySelector(`.hp-repo-share-trigger[data-repo-share="${repoShareSource}"]`)?.focus());
}

function renderPortalActivity(events) {
  renderHomeActivityLog(events);
}

async function renderPortalTmux() {
  const body = $("hp-body-tmux"), badge = $("hp-badge-tmux");
  if (!body) return;
  try {
    const data = await fetchTmuxData();
    const sessions = (data && data.sessions) || [];
    const sum = (data && data.summary) || {};
    if (badge) badge.textContent = t("hp_sessions_count", { n: sum.total || sessions.length });
    if (!sessions.length) {
      body.innerHTML = `<div class="gempty">${escHtml(t("hp_no_tmux"))}</div>`;
      return;
    }
    const recent = sessions.slice(0, 4);
    body.innerHTML = recent.map(s => {
      const winCount = s.windows_count || (s.windows ? s.windows.length : 1);
      const isAgent = s.is_agent;
      const firstWin = (s.windows || [])[0] || {};
      const firstPane = (firstWin.panes || [])[0] || {};
      const cmd = firstPane.command || firstWin.name || "bash";
      return `<div class="hp-tmux-row" data-nav="tmux">
        <div class="hp-tmux-info">
          <div class="hp-tmux-name">
            <span class="agent-status-dot on"></span>
            <b>${escHtml(s.name)}</b>
          </div>
          <div class="hp-tmux-sub">${t("hp_windows_count", { n: winCount })} · ${escHtml(cmd)}</div>
        </div>
        <span class="hp-tmux-badge">${isAgent ? "Agent" : s.attached ? "attached" : "detached"}</span>
      </div>`;
    }).join("");
  } catch (e) {
    body.innerHTML = `<div class="gempty">${escHtml(e.message)}</div>`;
  }
}

function renderPortalSvc(services) {
  const body = $("hp-body-svc"), badge = $("hp-badge-svc");
  if (!body) return;
  const svcs = services || [];
  const web = svcs.filter(e => {
    const ip = e.ip || "";
    const loop = ip.startsWith("127.") || ip === "::1" || ip.startsWith("::ffff:127.");
    return e.scope !== "system" && !e.paused && !loop && ![22000, 5355].includes(+e.port);
  });
  const seen = new Set(), uniq = [];
  web.forEach(e => { const k = e.port + ":" + (e.name || ""); if (!seen.has(k)) { seen.add(k); uniq.push(e); } });
  const activeCount = svcs.filter(s => !s.paused).length;
  if (badge) badge.textContent = t("hp_services_count", { n: activeCount, total: svcs.length });
  if (!uniq.length) {
    body.innerHTML = `<div class="gempty">${escHtml(t("hp_no_svc"))}</div>`;
    return;
  }
  const topSvcs = uniq.slice(0, 6);
  body.innerHTML = `<div class="hp-svc-grid">` + topSvcs.map(e => {
    const id = svcIdentity(e);
    const link = `http://${linkHost(location.hostname)}:${e.port}/`;
    const r = e.res;
    const resTxt = r ? `${r.cpu.toFixed(0)}% · ${Math.round(r.mem_mb)}M` : (id.sub || "active");
    return `<a class="hp-svc-chip" href="${escAttr(link)}" target="_blank" rel="noopener">
      <div class="hp-svc-head">
        <span class="hp-svc-name">${escHtml(id.main)}</span>
        <span class="hp-svc-port">:${e.port}</span>
      </div>
      <div class="hp-svc-res">${escHtml(resTxt)}</div>
    </a>`;
  }).join("") + `</div>`;
}

function formatQuotaBucketName(label) {
  if (!label) return t("quota_label_default");
  let s = String(label);
  s = s.replace(/^(Gemini Models|Claude and GPT models)\s*·\s*/i, "");
  s = s.replace(/^codex\s*·\s*/i, "");
  s = s.replace(/^gpt-reserve\s*·\s*/i, t("quota_gpt_reserve") + " · ");
  s = s.replace(/\bprimary\b/i, "5h");
  s = s.replace(/\bsecondary\b/i, t("quota_weekly"));
  s = s.replace(/\bgemini-5h\b/i, "Gemini 5h");
  s = s.replace(/\bgemini-weekly\b/i, t("quota_gemini_weekly"));
  s = s.replace(/\b3p-5h\b/i, "Claude/3P 5h");
  s = s.replace(/\b3p-weekly\b/i, t("quota_3p_weekly"));
  return s.trim();
}

async function renderPortalAgent() {
  const body = $("hp-body-agent"), badge = $("hp-badge-agent");
  if (!body) return;
  try {
    const d = await loadRuntimes();
    const agents = (d && d.agents) || [];
    if (badge) badge.textContent = t("hp_installed_running", {
      installed: d.total_installed || 0, running: d.total_running || 0
    });
    // 只显示有额度数据的 agent，没有额度或查不到的一律不显示
    const withQuota = agents.filter(a => {
      const buckets = (a.quota && a.quota.buckets) || [];
      return buckets.length > 0 && buckets.some(b => b.remaining_pct != null);
    }).sort((a, b) => (b.procs || 0) - (a.procs || 0));

    if (!withQuota.length) {
      body.innerHTML = `<div class="gempty">${escHtml(t("hp_no_agent_proc"))}</div>`;
      return;
    }
    body.innerHTML = withQuota.map(a => {
      const buckets = (a.quota && a.quota.buckets) || [];
      // 工作目录摘要
      const cwds = [...new Set((a.proc_list || []).map(p =>
        (p.cwd || "").replace(/\/$/, "").split("/").pop() || "?"
      ))].slice(0, 2);
      const cwdHtml = cwds.map(c => `<span class="hp-ag-cwd">${escHtml(c)}</span>`).join("");

      // 额度分桶进度条
      const bucketsHtml = `<div class="hp-ag-buckets">` + buckets.map(b => {
        const p = b.remaining_pct != null ? Math.round(b.remaining_pct) : null;
        if (p == null) return "";
        const cls = p >= 50 ? "high" : (p >= 15 ? "mid" : "low");
        const shortName = formatQuotaBucketName(b.label);
        let resetTip = "";
        if (b.reset) {
          const m = b.reset.match(/(?:\d{4}-)?(\d{2}-\d{2}\s+\d{2}:\d{2})/);
          resetTip = m ? m[1] : b.reset.slice(-8);
        } else if (b.detail && b.detail.includes("/")) {
          resetTip = b.detail.split(" ")[0];
        }
        return `<div class="hp-bucket-row">
          <div class="hp-bucket-meta">
            <span class="hp-bucket-name" title="${escAttr(b.label)}">${escHtml(shortName)}</span>
            <span class="hp-bucket-right">
              ${resetTip ? `<span class="hp-bucket-reset">${escHtml(resetTip)}</span>` : ""}
              <span class="hp-bucket-val ${cls}">${p}%</span>
            </span>
          </div>
          <div class="hp-bucket-track">
            <div class="hp-bucket-fill ${cls}" style="width:${Math.max(p, 2)}%"></div>
          </div>
        </div>`;
      }).join("") + `</div>`;

      return `<div class="hp-ag-item" role="button" tabindex="0" data-nav="agent" data-agent="${escAttr(a.id)}">
        <div class="hp-ag-item-head">
          <div class="hp-ag-title-wrap">
            <span class="agent-status-dot on"></span>
            <span class="hp-ag-name">${escHtml(a.name)}</span>
            <span class="hp-ag-procs">${a.procs}${escHtml(t("hp_procs_unit"))}</span>
          </div>
          <div class="hp-ag-cwds">${cwdHtml}</div>
        </div>
        ${bucketsHtml}
      </div>`;
    }).join("");
  } catch (e) {
    body.innerHTML = `<div class="gempty">${escHtml(e.message)}</div>`;
  }
}



// Fixed host cards. Missing measurements are never presented as zero.
let machinesCache = { at: 0, data: null, pending: null };
async function loadMachines() {
  if (BOOT.static) { renderMachines(BOOT.machinesData); return; }
  const now = Date.now();
  if (machinesCache.data && now - machinesCache.at < 30000) { renderMachines(machinesCache.data); return; }
  if (machinesCache.pending) return machinesCache.pending;
  machinesCache.pending = (async () => {
    try {
      const response = await fetch('/api/machines', {cache: 'no-store'});
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      machinesCache.data = data;
      machinesCache.at = Date.now();
      renderMachines(data);
      if (typeof syncStaticChartReplay === 'function') syncStaticChartReplay();
      if (typeof drawChart === 'function') drawChart();
    } catch (_) { machinesCache.data = null; machinesCache.at = Date.now(); renderMachines(null); if (typeof syncStaticChartReplay === 'function') syncStaticChartReplay(); if (typeof drawChart === 'function') drawChart(); }
    finally { machinesCache.pending = null; }
  })();
  return machinesCache.pending;
}
// Validate against a compact ISO-3166 alpha-2 set. Avoid Intl.DisplayNames
// because static browsers with incomplete ICU data silently lose the flags.
function machineFlag(value) {
  const machineRegionCodes = new Set('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' '));
  if (typeof value !== 'string' || !/^[a-z]{2}$/i.test(value.trim())) return '';
  const code = value.trim().toUpperCase();
  if (!machineRegionCodes.has(code)) return '';  return String.fromCodePoint(...[...code].map(ch => 0x1f1e6 + ch.charCodeAt(0) - 65));
}
let machineRenderedHtml = null;
const machineServicesOpen = new Set();
function machineServicePanel(id, links) {
  const labels = {
    magpie: ['Magpie', 'spark', 'machine_magpie_desc'],
    tailremote: ['TailRemote', 'term', 'machine_tailremote_desc'],
    tailscale: ['Tailscale', 'network', 'machine_tailscale_desc'],
    'tailscale-second': ['Tailscale #2', 'network', 'machine_tailscale_desc'],
  };
  const rows = links.flatMap(link => {
    if (!link || !Object.hasOwn(labels, link.id) || typeof link.url !== 'string') return [];
    try {
      const url = new URL(link.url);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return [];
      const isTsAdmin = (link.id === 'tailscale' || link.id === 'tailscale-second') &&
        url.hostname === 'login.tailscale.com' &&
        /^\/admin\/machines(?:\/100\.\d{1,3}\.\d{1,3}\.\d{1,3})?$/.test(url.pathname);
      const isTsServe = /^tail[a-z0-9-]+\.ts\.net$/.test(url.hostname.slice(id.length + 1)) &&
        url.hostname.startsWith(id + '.') && url.pathname === '/';
      if (!isTsAdmin && !isTsServe) return [];
      if (isTsServe) url.hostname = linkHost(url.hostname);
      const name = typeof link.name === 'string' && link.name.trim() ? link.name.trim() : labels[link.id][0];
      const detail = typeof link.detail === 'string' && link.detail.trim() ? link.detail.trim() : t(labels[link.id][2]);
      return [{ id: link.id, url: url.href, name, detail }];
    } catch (_) { return []; }
  });
  if (!rows.length) return null;
  const button = `<button id="machine-toggle-${id}" type="button" class="hp-machine-toggle" aria-controls="machine-links-${id}" aria-expanded="${machineServicesOpen.has(id)}">
    <span class="hp-machine-to-services">${icon('server', 14)} ${escHtml(t('machine_services'))}</span>
    <span class="hp-machine-to-status">${icon('activity', 14)} ${escHtml(t('machine_status_view'))}</span>
  </button>`;
  const panel = `<div class="hp-machine-services" id="machine-links-${id}">
    <div class="hp-machine-service-kicker">${icon('lock', 12)} ${escHtml(t('machine_tailscale_only'))}</div>
    <ul>${rows.map(({id: service, url, name, detail}) => `<li><a id="machine-link-${id}-${service}" href="${escAttr(url)}" target="_blank" rel="noopener noreferrer">
      <span class="hp-machine-service-icon">${icon(labels[service][1], 17)}</span><span class="hp-machine-service-label"><strong>${escHtml(name)}</strong><small>${escHtml(detail)}</small></span>${icon('ext', 14)}
    </a></li>`).join('')}</ul>
  </div>`;
  return { button, panel };
}
function renderMachines(data) {
  const el = $('hp-vms-grid');
  if (!el) return;
  const items = Array.isArray(data?.machines) ? data.machines : [];
  const valid = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const pct = n => valid(n) && n <= 100 ? `${n.toFixed(1)}%` : '—';
  const total = n => valid(n) && n > 0 ? fmtBytes(n) : '—';
  const THRESHOLDS = { cpu: [50, 80], mem: [70, 85], disk: [75, 88], swap: [50, 80] };
  const levelOf = (key, value) => {
    if (!valid(value) || value > 100) return '';
    const [warnAt, highAt] = THRESHOLDS[key] || [60, 85];
    return value >= highAt ? 'high' : value >= warnAt ? 'warn' : 'low';
  };
  const loadLevelOf = (load1, coreCount) => {
    if (!valid(load1)) return '';
    const ratio = load1 / (Number.isSafeInteger(coreCount) && coreCount > 0 ? coreCount : 1);
    return ratio >= 0.85 ? 'high' : ratio >= 0.5 ? 'warn' : 'low';
  };
  const levelText = lv => lv ? t('machine_level_' + lv) : '';
  const resource = (key, label, glyph, value, used, max) => {
    const percent = pct(value);
    const lv = levelOf(key, value);
    const cap = total(max) === '—' ? '' : `${total(used)} / ${total(max)}`;
    const freeBytes = valid(max) && max > 0 && valid(used) ? Math.max(0, max - used) : null;
    const [warnAt, highAt] = THRESHOLDS[key] || [60, 85];
    const lines = [lv ? `${label} · ${levelText(lv)}` : label, `${t('machine_tip_usage')}: ${percent}`];
    if (cap) lines.push(`${t('machine_tip_used_total')}: ${cap}`);
    if (freeBytes !== null) lines.push(`${t('machine_tip_free')}: ${fmtBytes(freeBytes)}`);
    if (lv) lines.push(`${t('machine_tip_threshold')}: <${warnAt}% / ${warnAt}–${highAt}% / ≥${highAt}%`);
    return `<div class="hp-machine-metric" data-resource="${key}"${lv ? ` data-level="${lv}" data-tip-level="${lv}"` : ''} title="${escAttr(lines.join('\n'))}">
      <span class="hp-machine-metric-label">${icon(glyph, 13)} ${escHtml(label)}</span>
      <span class="hp-machine-bar" aria-hidden="true"${percent === '—' ? ' data-unavailable' : ''}>${percent === '—' ? '' : `<i style="width:${value}%"></i>`}</span>
      <div class="hp-machine-reading"><strong>${escHtml(percent)}</strong>${cap ? `<small>${escHtml(cap)}</small>` : ''}</div>
    </div>`;
  };
  const donut = (m, loads, loadPerCore) => {
    const cpu = valid(m.cpu_percent) ? Math.min(100, m.cpu_percent) : 0;
    const mem = valid(m.memory_percent) ? Math.min(100, m.memory_percent) : 0;
    const disk = valid(m.disk_percent) ? Math.min(100, m.disk_percent) : 0;
    const lv = levelOf('cpu', m.cpu_percent);
    const tipLines = [
      lv ? `CPU · ${levelText(lv)}` : 'CPU',
      `${t('machine_tip_usage')}: ${pct(m.cpu_percent)}`,
      `${t('machine_tip_load')}: ${loads}`,
    ];
    if (loadPerCore) tipLines.push(`${t('machine_tip_load_per_core')}: ${loadPerCore}`);
    tipLines.push(`${t('machine_memory')}: ${pct(m.memory_percent)}`, `${t('machine_disk')}: ${pct(m.disk_percent)}`);
    return `<div class="hp-machine-donut"${lv ? ` data-level="${lv}" data-tip-level="${lv}"` : ''} title="${escAttr(tipLines.join('\n'))}" style="--cpu:${cpu}%;--mem:${mem}%;--disk:${disk}%" aria-label="CPU ${pct(m.cpu_percent)}, ${t('machine_memory')} ${pct(m.memory_percent)}, ${t('machine_disk')} ${pct(m.disk_percent)}"><span>${pct(m.cpu_percent)}</span><small>CPU</small></div>`;
  };
  const html = ['pve', 'grok-bot'].map(id => {
    const m = items.find(item => item && item.id === id) || {};
    const title = id === 'pve' ? `${t('machine_local')} · PVE` : 'grok-bot';
    const status = ['online', 'offline'].includes(m.status) ? m.status : 'unknown';
    const uptime = valid(m.uptime_seconds) ? (m.uptime_seconds === 0 ? '00:00:00' : fmtUptimeLang(Math.floor(m.uptime_seconds)) || '00:00:00') : '—';
    const model = typeof m.cpu_model === 'string' && m.cpu_model.trim() ? m.cpu_model.trim() : '—';
    const coreCount = Number.isSafeInteger(m.cpu_cores) && m.cpu_cores > 0 ? m.cpu_cores : null;
    const cores = coreCount ? `${coreCount} ${t('machine_cores')}` : '—';
    const date = valid(m.sampled_at) && m.sampled_at > 0 ? new Date(m.sampled_at * 1000) : null;
    const validDate = date && Number.isFinite(date.getTime());
    const sampled = validDate ? date.toLocaleString(LOCALE_TAG) : '—';
    const loadArr = Array.isArray(m.loadavg) ? m.loadavg : [];
    const load1 = loadArr.length ? loadArr[0] : null;
    const loads = loadArr.length ? loadArr.map(x => valid(x) ? x.toFixed(2) : '—').join(' / ') : '—';
    const loadLv = loadLevelOf(load1, coreCount);
    const loadPerCore = valid(load1) && coreCount ? (load1 / coreCount).toFixed(2) : '';
    const loadHtml = loadArr.length && valid(load1)
      ? `<span class="hp-machine-load"${loadLv ? ` data-level="${loadLv}"` : ''}><i class="hp-machine-dot" aria-hidden="true"></i> Load <b>${load1.toFixed(2)}</b>${loadArr.length > 1 ? ` / ${loadArr.slice(1).map(x => valid(x) ? x.toFixed(2) : '—').join(' / ')}` : ''}</span>`
      : `<span>${icon('activity',12)} Load ${escHtml(loads)}</span>`;
    const overviewTipLines = [
      model,
      `${t('machine_tip_model')}: ${cores}`,
      `${t('machine_tip_load')}: ${loads}`,
    ];
    if (loadPerCore) overviewTipLines.push(`${t('machine_tip_load_per_core')}: ${loadPerCore}${loadLv ? ` (${levelText(loadLv)})` : ''}`);
    const addressLine = (label, tipKey, value) => value
      ? `<span class="hp-machine-address" title="${escAttr(`${t(tipKey)}\n${label}: ${value}`)}"><b>${escHtml(label)}</b> ${escHtml(value)}</span>` : '';
    const region = typeof m.region === 'string' && m.region.trim() ? m.region.trim() : 'Region unknown';
    const flag = machineFlag(m.country_code);
    const regionTip = id === 'grok-bot' ? t('machine_egress_region_hint') : t('machine_region_hint');
    const sampledTip = validDate ? `${t('machine_sampled')}\n${sampled}\nISO: ${date.toISOString()}` : `${t('machine_sampled')}: —`;
    const serviceLinks = BOOT.static ? null : data?.serviceLinks?.[id];
    const panel = Array.isArray(serviceLinks) ? machineServicePanel(id, serviceLinks) : null;
    const grokWake = !BOOT.static && id === 'grok-bot' && data && typeof data.grokWake === 'object' ? data.grokWake : null;
    const wakeButtons = grokWake ? (
      `<button id="machine-wake-grok-bot" type="button" class="hp-machine-wake" data-grok-wake="${grokWake.configured ? 'trigger' : 'config'}" data-offline="${status !== 'online' ? '1' : '0'}" title="${escAttr(t('grok_wake_btn_tip'))}">${icon('bolt', 13)}<span>${escHtml(t('grok_wake_btn'))}</span></button>` +
      (grokWake.configured ? `<button id="machine-wake-cfg-grok-bot" type="button" class="hp-machine-wake-cfg" data-grok-wake="config" aria-label="${escAttr(t('grok_wake_cfg_tip'))}" title="${escAttr(t('grok_wake_cfg_tip'))}">${icon('tool', 13)}</button>` : '')
    ) : '';
    return `<div class="gpanel hp-vm-card hp-machine-card" data-machine="${id}" data-view="${panel && machineServicesOpen.has(id) ? 'services' : 'status'}"><div class="hp-vm-head"><div class="hp-vm-title-wrap" title="${escAttr(`${title}\n${region}`)}"><span class="hp-machine-avatar"><img src="/static/icons/machine-${id === 'pve' ? 'pve' : 'grok-bot'}.png" alt="${escAttr(title)}"></span><span class="hp-vm-name">${escHtml(title)}</span></div><div class="hp-machine-head-actions"><span class="hp-vm-status-badge ${status === 'online' ? 'running' : 'stopped'}" title="${escAttr(`${title}\n${t('machine_tip_status')}: ${t('machine_' + status)}`)}">${escHtml(t('machine_' + status))}</span>${wakeButtons}${panel?.button || ''}</div></div><div class="hp-machine-views"><div class="hp-machine-status"><div class="hp-machine-location"><span title="${escAttr(regionTip)}">${flag ? `<span class="hp-machine-flag" aria-label="${escAttr(m.country_code.trim().toUpperCase())}">${flag}</span>` : '◉'} ${escHtml(region)}</span>${addressLine('LAN', 'machine_tip_lan', m.lan_ip)}${addressLine('TS', 'machine_tip_ts', m.tailscale_ip)}</div><div class="hp-machine-overview">${donut(m, loads, loadPerCore)}<div class="hp-machine-overview-copy"${loadLv ? ` data-tip-level="${loadLv}"` : ''} title="${escAttr(overviewTipLines.join('\n'))}"><strong>${escHtml(model)}</strong><span>${icon('cpu',12)} ${escHtml(cores)}</span>${loadHtml}</div></div>
      <div class="hp-machine-values">
        ${resource('cpu', t('machine_cpu'), 'cpu', m.cpu_percent, null, null)}
        ${resource('mem', t('machine_memory'), 'mem', m.memory_percent, m.memory_used, m.memory_total)}
        ${resource('disk', t('machine_disk'), 'disk', m.disk_percent, m.disk_used, m.disk_total)}
        ${resource('swap', 'Swap', 'swap', m.swap_percent, m.swap_used, m.swap_total)}
      </div>
      <div class="hp-machine-timing">
        <div title="${escAttr(`${t('machine_uptime')}\n${uptime}`)}"><span>${icon('clock', 12)} ${escHtml(t('machine_uptime'))}</span><strong>${escHtml(uptime)}</strong></div>
        <div class="hp-machine-sampled" title="${escAttr(sampledTip)}"><span>${icon('activity', 12)} ${escHtml(t('machine_sampled'))}</span>${validDate ? `<time datetime="${date.toISOString()}">${escHtml(sampled)}</time>` : '<span>—</span>'}</div>
      </div></div>${panel?.panel || ''}</div></div>`;
  }).join('');
  if (machineRenderedHtml === html && el.children.length) return;
  machineRenderedHtml = html;
  if (machineTooltip) machineTooltip.hidden = true;
  const previousAvatars = new Map([...el.querySelectorAll('.hp-machine-avatar img')].map((img, i) => [i, img]));
  const staging = document.createElement('div');
  staging.innerHTML = html;
  [...staging.querySelectorAll('.hp-machine-avatar img')].forEach((img, i) => {
    const previous = previousAvatars.get(i);
    if (previous && previous.getAttribute('src') === img.getAttribute('src')) { previous.alt = img.alt; img.replaceWith(previous); }
  });
  staging.querySelectorAll('[title]').forEach(node => {
    node.dataset.machineTip = node.getAttribute('title');
    node.removeAttribute('title');
    node.setAttribute('aria-describedby', 'hp-machine-tooltip');
  });
  const focused = document.activeElement?.id;
  el.replaceChildren(...staging.childNodes);
  if (focused?.startsWith('machine-toggle-') || focused?.startsWith('machine-link-') || focused?.startsWith('machine-wake-')) {
    $(focused)?.focus({preventScroll: true});
  }
  ensureMachineTooltip(el);
}

let machineTooltip;
function ensureMachineTooltip(grid) {
  if (machineTooltip) return;
  machineTooltip = document.createElement('div');
  machineTooltip.id = 'hp-machine-tooltip';
  machineTooltip.className = 'hp-machine-tooltip';
  machineTooltip.setAttribute('role', 'tooltip');
  machineTooltip.hidden = true;
  document.body.append(machineTooltip);
  let active = null;
  const renderTipContent = (text, level) => {
    const lines = String(text).split('\n').map(s => s.trim()).filter(Boolean);
    if (lines.length <= 1) {
      machineTooltip.textContent = text;
      delete machineTooltip.dataset.level;
      return;
    }
    if (level) machineTooltip.dataset.level = level;
    else delete machineTooltip.dataset.level;
    const frag = document.createDocumentFragment();
    const head = document.createElement('div');
    head.className = 'hp-tip-head';
    if (level) {
      const dot = document.createElement('i');
      dot.className = 'hp-tip-dot';
      head.append(dot);
    }
    const titleSpan = document.createElement('span');
    titleSpan.textContent = lines[0];
    head.append(titleSpan);
    frag.append(head);
    const body = document.createElement('div');
    body.className = 'hp-tip-body';
    for (const line of lines.slice(1)) {
      const idx = line.indexOf(': ');
      if (idx > 0 && idx < 28) {
        const row = document.createElement('div');
        row.className = 'hp-tip-row';
        const k = document.createElement('span');
        k.textContent = line.slice(0, idx);
        const v = document.createElement('strong');
        v.textContent = line.slice(idx + 2);
        row.append(k, v);
        body.append(row);
      } else {
        const p = document.createElement('div');
        p.className = 'hp-tip-note';
        p.textContent = line;
        body.append(p);
      }
    }
    frag.append(body);
    machineTooltip.replaceChildren(frag);
  };
  const show = node => {
    const text = node?.dataset.machineTip;
    if (!text) return;
    active = node;
    renderTipContent(text, node.dataset.tipLevel || '');
    machineTooltip.hidden = false;
    const rect = node.getBoundingClientRect();
    const tip = machineTooltip.getBoundingClientRect();
    const bottomPad = innerWidth <= 700 ? 92 : 12;
    const maxTop = Math.max(8, innerHeight - tip.height - bottomPad);
    const left = Math.max(8, Math.min(innerWidth - tip.width - 8, rect.left + rect.width / 2 - tip.width / 2));
    const rawTop = rect.top - tip.height - 10 >= 8 ? rect.top - tip.height - 10 : rect.bottom + 10;
    machineTooltip.style.left = `${left}px`;
    machineTooltip.style.top = `${Math.max(8, Math.min(maxTop, rawTop))}px`;
  };
  const hide = node => { if (active === node) { active = null; machineTooltip.hidden = true; } };
  if (typeof window !== 'undefined') {
    window.addEventListener('scroll', () => { if (active) { active = null; machineTooltip.hidden = true; } }, { passive: true, capture: true });
    document.addEventListener('pointerdown', event => { if (active && !event.target.closest('[data-machine-tip]')) { active = null; machineTooltip.hidden = true; } });
  }
  grid.addEventListener('click', event => {
    const wakeBtn = event.target.closest('[data-grok-wake]');
    if (wakeBtn) {
      active = null;
      machineTooltip.hidden = true;
      if (typeof handleGrokWakeAction === 'function') handleGrokWakeAction(wakeBtn.dataset.grokWake, wakeBtn);
      return;
    }
    const button = event.target.closest('.hp-machine-toggle');
    const card = button?.closest('[data-machine]');
    if (!card) return;
    const show = card.dataset.view !== 'services';
    if (show) machineServicesOpen.add(card.dataset.machine);
    else machineServicesOpen.delete(card.dataset.machine);
    card.dataset.view = show ? 'services' : 'status';
    button.setAttribute('aria-expanded', String(show));
  });
  grid.addEventListener('pointerover', event => { const node = event.target.closest('[data-machine-tip]'); if (node && !node.contains(event.relatedTarget)) show(node); });
  grid.addEventListener('pointerout', event => { const node = event.target.closest('[data-machine-tip]'); if (node && !node.contains(event.relatedTarget)) hide(node); });
  grid.addEventListener('focusin', event => show(event.target.closest('[data-machine-tip]')));
  grid.addEventListener('focusout', event => { const node = event.target.closest('[data-machine-tip]'); if (node && !node.contains(event.relatedTarget)) hide(node); });
  grid.addEventListener('click', event => { if (event.target.closest('[data-grok-wake]')) return; const node = event.target.closest('[data-machine-tip]'); if (node) show(node); });
}
let vmsCache = { t: 0, data: null };
async function loadVms(force) {
  if (BOOT.static) {
    if (BOOT.vmsData) { vmsCache.data = BOOT.vmsData; vmsCache.t = Date.now(); renderVms(BOOT.vmsData); }
    return BOOT.vmsData || null;
  }
  const now = Date.now();
  if (!force && vmsCache.data && now - vmsCache.t < 15000) {
    renderVms(vmsCache.data);
    return vmsCache.data;
  }
  const snap = snapGet("vms");
  if (!force && snap && snap.data && !vmsCache.data) {
    vmsCache = { t: now, data: snap.data };
    renderVms(snap.data);
  }
  try {
    const r = await fetch("/api/vms", { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    vmsCache = { t: Date.now(), data: d };
    snapSet("vms", { data: d });
    renderVms(d);
    return d;
  } catch (err) {
    if (!snap) console.error("vms load failed", err);
    return vmsCache.data;
  }
}

function fmtGib(b) {
  if (!b || b <= 0) return "0 B";
  const gib = b / 1073741824;
  if (gib >= 1) return gib.toFixed(2) + " GiB";
  const mib = b / 1048576;
  if (mib >= 1) return mib.toFixed(2) + " MiB";
  return b + " B";
}

function fmtUptimeLang(sec) {
  if (!sec || sec <= 0) return "";
  const days = Math.floor(sec / 86400);
  const rem = sec % 86400;
  const hours = String(Math.floor(rem / 3600)).padStart(2, "0");
  const mins = String(Math.floor((rem % 3600) / 60)).padStart(2, "0");
  const secs = String(rem % 60).padStart(2, "0");
  if (days > 0) {
    return t("vm_uptime_days", { d: days, h: hours, m: mins, s: secs });
  }
  return `${hours}:${mins}:${secs}`;
}

function renderVms(d) {
  const el = $("hp-vms-grid");
  if (!el) return;
  const list = (d && d.vms) || [];
  if (!list.length) {
    if (d && d.error) {
      el.innerHTML = `<div class="gempty" style="grid-column:1/-1;">${escHtml(d.error)}</div>`;
    }
    return;
  }

  el.innerHTML = list.map(v => {
    const isRun = v.status === "running";
    const upStr = isRun && v.uptime ? `(${t("vm_uptime_prefix")}: ${fmtUptimeLang(v.uptime)})` : "";
    const cpuPct = Number(v.cpu_usage || 0).toFixed(2);
    const memPct = Number(v.mem_percent || 0).toFixed(2);
    const cpuStr = `${cpuPct}% of ${v.cpus || 1} CPUs`;
    const memStr = t("vm_mem_of", { pct: memPct, total: fmtGib(v.mem_total), used: fmtGib(v.mem_used) });
    const memHostStr = fmtGib(v.mem_host);
    const diskStr = fmtGib(v.boot_disk);
    const haStr = (!v.ha || v.ha === "none") ? t("vm_ha_none") : (v.ha || t("vm_ha_none"));

    // CPU bar & Mem bar
    const memFillCls = v.mem_percent > 90 ? " bad" : v.mem_percent >= 75 ? " warn" : "";

    // IPs
    let ipsHtml = "";
    if (v.ips && v.ips.length) {
      ipsHtml = `<div class="hp-vm-ips-wrap">` + v.ips.map(ip => {
        return `<span class="hp-vm-ip-tag" title="${escAttr(ip)}">${escHtml(ip)}</span>`;
      }).join("") + `</div>`;
    } else {
      ipsHtml = `<span class="hp-vm-v" style="color:var(--text-muted);font-weight:400;">${escHtml(t("vm_no_agent"))}</span>`;
    }

    return `<div class="gpanel hp-vm-card" id="hp-vm-${escAttr(v.vmid)}" data-vmid="${escAttr(v.vmid)}" role="button" tabindex="0">
      <div class="hp-vm-head">
        <div class="hp-vm-title-wrap">
          <span class="hp-vm-ico ${isRun ? "running" : "stopped"}">${icon("server", 15)}</span>
          <span class="hp-vm-name">${escHtml(v.name)}</span>
          ${upStr ? `<span class="hp-vm-uptime">${escHtml(upStr)}</span>` : ""}
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="hp-vm-status-badge ${isRun ? "running" : "stopped"}">
            ${icon("dot", 8)} ${isRun ? "running" : "stopped"}
          </span>
          <span class="hp-vm-link" data-openvm="${escAttr(v.vmid)}" title="${escAttr(t("vmd_title"))}">
            ${escHtml(t("al_detail"))} ${icon("chev", 11)}
          </span>
        </div>
      </div>
      <div class="hp-vm-rows">
        <div class="hp-vm-row">
          <div class="hp-vm-row-kv">
            <span class="hp-vm-k">${icon("doc", 13)} ${escHtml(t("vm_status"))}</span>
            <span class="hp-vm-v">${isRun ? "running" : "stopped"}</span>
          </div>
        </div>
        <div class="hp-vm-row">
          <div class="hp-vm-row-kv">
            <span class="hp-vm-k">${icon("heart", 13)} ${escHtml(t("vm_ha"))}</span>
            <span class="hp-vm-v">${escHtml(haStr)}</span>
          </div>
        </div>
        ${!BOOT.static ? `<div class="hp-vm-row">
          <div class="hp-vm-row-kv">
            <span class="hp-vm-k">${icon("box", 13)} ${escHtml(t("vm_node"))}</span>
            <span class="hp-vm-v">${escHtml(v.node || "—")}</span>
          </div>
        </div>` : ""}
        <div class="hp-vm-row">
          <div class="hp-vm-row-kv">
            <span class="hp-vm-k">${icon("cpu", 13)} ${escHtml(t("vm_cpu"))}</span>
            <span class="hp-vm-v">${escHtml(cpuStr)}</span>
          </div>
          <div class="hp-vm-bar-track">
            <div class="hp-vm-bar-fill cpu" style="width:${Math.min(Math.max(v.cpu_usage || 0, isRun ? 1 : 0), 100)}%;"></div>
          </div>
        </div>
        <div class="hp-vm-row">
          <div class="hp-vm-row-kv">
            <span class="hp-vm-k">${icon("mem", 13)} ${escHtml(t("vm_mem"))}</span>
            <span class="hp-vm-v">${escHtml(memStr)}</span>
          </div>
          <div class="hp-vm-bar-track">
            <div class="hp-vm-bar-fill mem${memFillCls}" style="width:${Math.min(Math.max(v.mem_percent || 0, isRun ? 1 : 0), 100)}%;"></div>
          </div>
        </div>
        <div class="hp-vm-row">
          <div class="hp-vm-row-kv">
            <span class="hp-vm-k">${icon("mem", 13)} ${escHtml(t("vm_host_mem"))}</span>
            <span class="hp-vm-v">${escHtml(memHostStr)}</span>
          </div>
        </div>
        <div class="hp-vm-row">
          <div class="hp-vm-row-kv">
            <span class="hp-vm-k">${icon("disk", 13)} ${escHtml(t("vm_boot_disk"))}</span>
            <span class="hp-vm-v">${escHtml(diskStr)}</span>
          </div>
        </div>
        ${!BOOT.static ? `<div class="hp-vm-row">
          <div class="hp-vm-row-kv" style="align-items:flex-start;">
            <span class="hp-vm-k" style="margin-top:2px;">${icon("network", 13)} ${escHtml(t("vm_ips"))}</span>
            ${ipsHtml}
          </div>
        </div>` : ""}
      </div>
    </div>`;
  }).join("");
}

// --- PVE 虚拟机详情面板 ---
let curVmDetailId = null;
let curVmTab = "summary";
let vmDetailCache = {};

const VM_PERIODS = { hour: "1h", day: "24h", week: "7d" };
const VM_CHARTS = {
  cpu: ["cpu", "vmd_chart_cpu", [["cpu", "vm_cpu", "cpu"]]],
  mem: ["mem", "vmd_chart_mem", [["mem", "vm_mem", "load"]]],
  net: ["network", "vmd_chart_net", [["netin", "vmd_net_in", "cpu"], ["netout", "vmd_net_out", "load"]]],
  disk: ["disk", "vmd_chart_disk", [["diskread", "vmd_disk_read", "mem"], ["diskwrite", "vmd_disk_write", "swap"]]],
};
let vmPeriod = "hour", vmExpanded = null, vmHistory = Object.create(null);

const SAMPLE_INFO_SVG = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.5"/><path d="M8 7.2V11"/><circle cx="8" cy="4.8" r=".5" fill="currentColor" stroke="none"/></svg>';
function sampledInfoText(el, text) {
  if (!el) return;
  el.hidden = !text;
  if (!text) { el.replaceChildren(); return; }
  el.replaceChildren();
  const details = document.createElement('details');
  details.className = 'sample-info';
  const summary = document.createElement('summary');
  summary.innerHTML = SAMPLE_INFO_SVG;
  summary.title = text;
  summary.setAttribute('aria-label', text);
  const pop = document.createElement('span');
  pop.className = 'sample-info-pop';
  pop.textContent = text;
  details.append(summary, pop);
  el.append(document.createTextNode(text + ' '), details);
}
function sampledInfo(el, label, body, time) {
  if (!el) return;
  el.hidden = !time || !Number.isFinite(+time);
  if (el.hidden) { el.replaceChildren(); return; }
  el.replaceChildren();
  const details = document.createElement('details');
  details.className = 'sample-info';
  const summary = document.createElement('summary');
  summary.setAttribute('aria-label', label);
  summary.title = label;
  summary.innerHTML = SAMPLE_INFO_SVG;
  const pop = document.createElement('span');
  pop.className = 'sample-info-pop';
  pop.textContent = body;
  const inline = document.createElement('span');
  inline.className = 'sample-info-text';
  inline.textContent = label;
  if (time) {
    const value = document.createElement('time');
    value.dateTime = time.toISOString();
    value.textContent = time.toLocaleString(LOCALE_TAG);
    pop.append(' ', value.cloneNode(true));
    inline.append(' ', value);
  }
  details.append(summary, pop);
  el.append(inline, document.createTextNode(' '), details);
}

function monitorTime(ts) {
  return Number.isFinite(ts) && ts > 0 && Number.isFinite(new Date(ts * 1000).getTime())
    ? `<time datetime="${new Date(ts * 1000).toISOString()}">${escHtml(new Date(ts * 1000).toLocaleString(LOCALE_TAG))}</time>` : "";
}
function vmMetric(key, value, axis = false) {
  if (!Number.isFinite(value)) return "—";
  if (key === "cpu") return `${axis ? Math.round(value) : value.toFixed(1)}%`;
  const bytes = value > 0 && value < 1 ? `${value.toFixed(1)} B` : fmtBytes(value);
  return key === "mem" ? bytes : `${bytes}/s`;
}
function renderVmHistory(d, restore) {
  const region = $("vm-history");
  if (!region || !d) return;
  const hasSamples = payload => payload?.rrd?.some(p => Object.values(VM_CHARTS).some(([, , metrics]) => metrics.some(([key]) => Number.isFinite(p[key]))));
  const ranges = BOOT.static ? Object.keys(VM_PERIODS).filter(p => hasSamples(d.history?.[p] || (p === "hour" ? d : null))) : Object.keys(VM_PERIODS);
  if (ranges.length && !ranges.includes(vmPeriod)) vmPeriod = ranges[0];
  const data = BOOT.static ? d.history?.[vmPeriod] || (vmPeriod === "hour" && { ok: d.ok !== false, rrd: d.rrd, stale: d.stale })
    : vmPeriod === "hour" ? { ok: d.ok !== false, rrd: d.rrd, stale: d.stale } : vmHistory[vmPeriod]?.data;
  const points = (data?.rrd || []).filter(p => Number.isFinite(p.time));
  const last = points.findLast(p => Object.values(VM_CHARTS).some(([, , metrics]) => metrics.some(([key]) => Number.isFinite(p[key]))));
  const time = monitorTime(last?.time);
  region.innerHTML = `<div class="vmd-history-head"><div class="filters vmd-periods" role="group" aria-label="${escAttr(t("vmd_history"))}">${ranges.map(p => `<button type="button" class="chip${p === vmPeriod ? " active" : ""}" data-vm-period="${p}" aria-pressed="${p === vmPeriod}">${VM_PERIODS[p]}</button>`).join("")}</div>
    <small>${time ? `${escHtml(t(BOOT.static ? "monitor_snapshot" : "monitor_sample"))} ${time}` : ""}${data?.stale ? ` · ${escHtml(t("pr_stale"))}` : ""}</small></div>`;
  if (!last) {
    const key = data?.ok === false && !BOOT.static ? "vmd_history_error" : !data && !BOOT.static ? "st_loading" : "vmd_history_empty";
    region.insertAdjacentHTML("beforeend", `<div class="gempty" role="status">${escHtml(t(key))}</div>`);
  } else {
    const keys = vmExpanded ? [vmExpanded] : Object.keys(VM_CHARTS);
    region.insertAdjacentHTML("beforeend", `<div class="vmd-charts-grid${vmExpanded ? " is-expanded" : ""}">${keys.map(id => {
      const [ico, title, metrics] = VM_CHARTS[id];
      return `<section class="vmd-chart-card" data-vm-chart="${id}"><div class="vmd-chart-head"><h3 class="vmd-chart-title">${icon(ico, 14)} ${escHtml(t(title))}</h3><button type="button" class="btn vmd-chart-toggle" data-vm-expand="${id}" aria-expanded="${vmExpanded === id}">${escHtml(t(vmExpanded ? "vmd_chart_reduce" : "vmd_chart_expand"))}</button></div>
        <div class="vmd-chart-readout"><time></time>${metrics.map(([key, label, color]) => `<span><i style="--series:var(--ch-${color})"></i>${escHtml(t(label))} <b data-metric="${key}"></b></span>`).join("")}</div><div class="vmd-chart-box"></div></section>`;
    }).join("")}</div>`);
    region.querySelectorAll("[data-vm-chart]").forEach(card => mountVmPlot(card, points, d.mem_total));
  }
  if (restore) region.querySelector(restore)?.focus({ preventScroll: true });
}
function mountVmPlot(card, points, memTotal) {
  const id = card.dataset.vmChart;
  const [, title, metrics] = VM_CHARTS[id];
  const box = card.querySelector(".vmd-chart-box"), time = card.querySelector(".vmd-chart-readout time");
  const values = metrics.map(([key]) => card.querySelector(`[data-metric="${key}"]`));
  const readings = points.map((p, i) => metrics.some(([key]) => Number.isFinite(p[key])) ? i : -1).filter(i => i >= 0);
  if (!readings.length) { box.textContent = t("vmd_history_empty"); box.classList.add("gempty"); return; }
  const top = 10, bottom = 90, start = points[0].time, end = points.at(-1).time;
  const x = p => 1 + 98 * (p.time - start) / (end - start || 1);
  const max = Math.max(id === "cpu" ? 100 : id === "mem" ? memTotal || 1 : 1,
    ...points.flatMap(p => metrics.map(([key]) => Number.isFinite(p[key]) ? p[key] : 0)));
  const y = value => bottom - (bottom - top) * value / max;
  const axisFormat = new Intl.DateTimeFormat(LOCALE_TAG, vmPeriod === "hour" ? { hour: "2-digit", minute: "2-digit" }
    : { month: "short", day: "numeric", ...(vmPeriod === "day" ? { hour: "2-digit" } : {}) });
  const readoutFormat = new Intl.DateTimeFormat(LOCALE_TAG, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  box.innerHTML = `<div class="vmd-plot-axis"><span>${escHtml(vmMetric(metrics[0][0], max, true))}</span><span>0</span></div>
    <div class="vmd-plot" tabindex="0" role="group" aria-label="${escAttr(t(title))}"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
    <path class="vmd-chart-gridline" d="M0,10H100 M0,50H100 M0,90H100"/>${metrics.map(([key, , color]) => {
      let path = "", single = "", run = 0, previous;
      const finish = () => { if (run === 1) single += `M${x(previous).toFixed(3)},${y(previous[key]).toFixed(3)}h0.001 `; run = 0; };
      for (const point of points) {
        if (!Number.isFinite(point[key])) { finish(); continue; }
        path += `${run++ ? "L" : "M"}${x(point).toFixed(3)},${y(point[key]).toFixed(3)} `;
        previous = point;
      }
      finish();
      return `<path class="vmd-chart-line" style="--series:var(--ch-${color})" d="${path}${single}"/>`;
    }).join("")}<line class="vmd-chart-cursor" x1="0" x2="0" y1="${top}" y2="${bottom}" hidden/></svg>
    ${metrics.map(([, , color]) => `<i class="vmd-chart-dot" style="--series:var(--ch-${color})" hidden></i>`).join("")}</div>
    <div class="vmd-plot-times"><span>${escHtml(axisFormat.format(start * 1000))}</span><span>${end !== start ? escHtml(axisFormat.format(end * 1000)) : ""}</span></div>`;
  const plot = box.querySelector(".vmd-plot"), guide = box.querySelector(".vmd-chart-cursor"), dots = [...box.querySelectorAll(".vmd-chart-dot")];
  let selected = -1;
  const show = (i, highlight = true) => {
    if (selected === i && !guide.hasAttribute("hidden") && highlight) return;
    const point = points[selected = i], pos = x(point);
    time.dateTime = new Date(point.time * 1000).toISOString();
    time.textContent = readoutFormat.format(point.time * 1000);
    guide.setAttribute("x1", pos); guide.setAttribute("x2", pos); guide.toggleAttribute("hidden", !highlight);
    metrics.forEach(([key], j) => {
      values[j].textContent = vmMetric(key, point[key]);
      const visible = highlight && Number.isFinite(point[key]);
      dots[j].hidden = !visible;
      if (visible) { dots[j].style.left = `${pos}%`; dots[j].style.top = `${y(point[key])}%`; }
    });
  };
  const latest = readings.at(-1);
  show(latest, false);
  const inspect = e => {
    const rect = plot.getBoundingClientRect();
    const target = start + ((e.clientX - rect.left) / rect.width * 100 - 1) / 98 * (end - start);
    let low = 0, high = points.length - 1;
    while (low < high) { const mid = (low + high) >> 1; if (points[mid].time < target) low = mid + 1; else high = mid; }
    show(low > 0 && target - points[low - 1].time < points[low].time - target ? low - 1 : low);
  };
  plot.addEventListener("pointerdown", inspect);
  plot.addEventListener("pointermove", e => { if (e.pointerType !== "touch") inspect(e); });
  plot.addEventListener("pointerleave", e => { if (e.pointerType !== "touch" && document.activeElement !== plot) show(latest, false); });
  plot.addEventListener("blur", () => show(latest, false));
  plot.addEventListener("keydown", e => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    show(Math.max(0, Math.min(points.length - 1, selected + (e.key === "ArrowLeft" ? -1 : 1))));
  });
}

function renderVmDetailHeader(v) {
  const isRun = v.status === "running";
  const title = $("vm-sheet-title");
  const sub = $("vm-sheet-sub");
  const badge = $("vm-sheet-badge");
  const ico = $("vm-sheet-ico");
  const pveLink = $("vm-sheet-pve-link");

  if (title) title.textContent = v.name || ("VM-" + v.vmid);
  if (sub) sub.textContent = `${!BOOT.static && v.node ? `${v.node} · ` : ""}qemu/${v.vmid}` + (isRun && v.uptime ? ` · ${t("vm_uptime_prefix")}: ${fmtUptimeLang(v.uptime)}` : "");
  if (badge) {
    badge.className = "hp-vm-status-badge " + (isRun ? "running" : "stopped");
    badge.innerHTML = `${icon("dot", 8)} ${isRun ? "running" : "stopped"}`;
  }
  if (ico) {
    ico.className = "hp-vm-ico " + (isRun ? "running" : "stopped");
  }
  if (pveLink) {
    pveLink.hidden = BOOT.static || !v.pve_url;
    if (pveLink.hidden) pveLink.removeAttribute("href");
    else pveLink.href = linkHost(v.pve_url);
  }
}

function renderVmDetailTab(d, tab) {
  const body = $("vm-sheet-body");
  if (!body) return;
  const isRun = d.status === "running";
  const hw = d.hardware || {};
  const opt = d.options || {};
  if (tab === "summary") {
    const ipsHtml = (d.ips && d.ips.length)
      ? d.ips.map(ip => `<span class="hp-vm-ip-tag" title="${escAttr(ip)}">${escHtml(ip)}</span>`).join(" ")
      : `<span style="color:var(--text-muted);">${escHtml(t("vm_no_agent"))}</span>`;

    body.innerHTML = `
      <div class="vmd-metrics-grid">
        <div class="vmd-kpi">
          <span class="vmd-kpi-lbl">${icon("cpu", 13)} ${escHtml(t("vm_cpu"))}</span>
          <span class="vmd-kpi-val">${Number(d.cpu_usage || 0).toFixed(2)}%</span>
          <span class="vmd-kpi-sub">${d.cpus || hw.cores || 1} Cores · ${escHtml(hw.cpu_type || "kvm64")}</span>
        </div>
        <div class="vmd-kpi">
          <span class="vmd-kpi-lbl">${icon("mem", 13)} ${escHtml(t("vm_mem"))}</span>
          <span class="vmd-kpi-val">${fmtGib(d.mem_used)}</span>
          <span class="vmd-kpi-sub">${fmtGib(d.mem_total)}</span>
        </div>
        <div class="vmd-kpi">
          <span class="vmd-kpi-lbl">${icon("disk", 13)} ${escHtml(t("vm_boot_disk"))}</span>
          <span class="vmd-kpi-val">${fmtGib(d.boot_disk)}</span>
          ${!BOOT.static && d.node ? `<span class="vmd-kpi-sub">${escHtml(d.node)}</span>` : ""}
        </div>
        ${!BOOT.static ? `<div class="vmd-kpi">
          <span class="vmd-kpi-lbl">${icon("network", 13)} ${escHtml(t("vm_ips"))}</span>
          <div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:4px;">${ipsHtml}</div>
        </div>` : ""}
      </div>

      <div id="vm-history"></div>
      <div class="vmd-kv-item"><span class="vmd-kv-k">${escHtml(t("vm_host_mem"))}</span><span class="vmd-kv-v">${fmtGib(d.mem_host)}</span></div>
    `;
    renderVmHistory(d);
    return;
  }

  if (tab === "hardware") {
    const disksHtml = (hw.disks || []).map(dk => `
      <div class="vmd-kv-item">
        <span class="vmd-kv-k" style="font-family:var(--font-mono);font-weight:600;color:#38bdf8;">${escHtml(dk.key)}</span>
        <span class="vmd-kv-v">${escHtml(dk.value)}</span>
      </div>
    `).join("") || `<div class="gempty">${escHtml(t("es_sub"))}</div>`;

    const nicsHtml = (hw.nics || []).map(nc => `
      <div class="vmd-kv-item">
        <span class="vmd-kv-k" style="font-family:var(--font-mono);font-weight:600;color:#4ade80;">${escHtml(nc.key)}</span>
        <span class="vmd-kv-v">${escHtml(nc.value)}</span>
      </div>
    `).join("") || `<div class="gempty">${escHtml(t("es_sub"))}</div>`;

    body.innerHTML = `
      <div class="vmd-table-card">
        <h3>${icon("cpu", 15)} ${escHtml(t("vmd_hw_processors"))}</h3>
        <div class="vmd-kv-list">
          <div class="vmd-kv-item">
            <span class="vmd-kv-k">Cores</span>
            <span class="vmd-kv-v">${hw.cores || 1}</span>
          </div>
          <div class="vmd-kv-item">
            <span class="vmd-kv-k">Sockets</span>
            <span class="vmd-kv-v">${hw.sockets || 1}</span>
          </div>
          <div class="vmd-kv-item">
            <span class="vmd-kv-k">Type</span>
            <span class="vmd-kv-v">${escHtml(hw.cpu_type || "kvm64")}</span>
          </div>
        </div>
      </div>

      <div class="vmd-table-card">
        <h3>${icon("mem", 15)} ${escHtml(t("vmd_hw_memory"))}</h3>
        <div class="vmd-kv-list">
          <div class="vmd-kv-item">
            <span class="vmd-kv-k">${escHtml(t("vmd_hw_memory"))}</span>
            <span class="vmd-kv-v">${hw.memory_mb || 0} MB (${fmtGib(d.mem_total)})</span>
          </div>
          <div class="vmd-kv-item">
            <span class="vmd-kv-k">Ballooning</span>
            <span class="vmd-kv-v">${hw.balloon ? hw.balloon + " MB" : escHtml(t("vm_ha_none"))}</span>
          </div>
        </div>
      </div>

      <div class="vmd-table-card">
        <h3>${icon("disk", 15)} ${escHtml(t("vmd_hw_disks"))}</h3>
        <div class="vmd-kv-list">${disksHtml}</div>
      </div>

      <div class="vmd-table-card">
        <h3>${icon("network", 15)} ${escHtml(t("vmd_hw_network"))}</h3>
        <div class="vmd-kv-list">${nicsHtml}</div>
      </div>

      <div class="vmd-table-card">
        <h3>${icon("server", 15)} ${escHtml(t("vmd_hw_bios"))} & ${escHtml(t("vmd_hw_machine"))}</h3>
        <div class="vmd-kv-list">
          <div class="vmd-kv-item">
            <span class="vmd-kv-k">${escHtml(t("vmd_hw_bios"))}</span>
            <span class="vmd-kv-v">${escHtml(hw.bios || "seabios")}</span>
          </div>
          <div class="vmd-kv-item">
            <span class="vmd-kv-k">${escHtml(t("vmd_hw_machine"))}</span>
            <span class="vmd-kv-v">${escHtml(hw.machine || "pc")}</span>
          </div>
        </div>
      </div>
    `;
    return;
  }

  if (tab === "options") {
    body.innerHTML = `
      <div class="vmd-table-card">
        <h3>${icon("tool", 15)} ${escHtml(t("vmd_tab_options"))}</h3>
        <div class="vmd-kv-list">
          <div class="vmd-kv-item">
            <span class="vmd-kv-k">${escHtml(t("vmd_opt_onboot"))}</span>
            <span class="vmd-kv-v">${opt.onboot ? `<span style="color:#4ade80;">${icon("ok", 12)} YES</span>` : escHtml(t("vm_ha_none"))}</span>
          </div>
          <div class="vmd-kv-item">
            <span class="vmd-kv-k">${escHtml(t("vmd_opt_bootorder"))}</span>
            <span class="vmd-kv-v">${escHtml(opt.boot_order || "—")}</span>
          </div>
          <div class="vmd-kv-item">
            <span class="vmd-kv-k">${escHtml(t("vmd_opt_ostype"))}</span>
            <span class="vmd-kv-v">${escHtml(opt.ostype || "—")}</span>
          </div>
          <div class="vmd-kv-item">
            <span class="vmd-kv-k">${escHtml(t("vmd_opt_agent"))}</span>
            <span class="vmd-kv-v">${d.has_guest_agent ? `<span style="color:#4ade80;">${icon("ok", 12)} enabled</span>` : escHtml(t("vm_no_agent"))}</span>
          </div>
          <div class="vmd-kv-item">
            <span class="vmd-kv-k">${escHtml(t("vm_ha"))}</span>
            <span class="vmd-kv-v">${escHtml(d.ha === "none" ? t("vm_ha_none") : d.ha)}</span>
          </div>
          ${!BOOT.static ? `<div class="vmd-kv-item">
            <span class="vmd-kv-k">${escHtml(t("vm_node"))}</span>
            <span class="vmd-kv-v">${escHtml(d.node || "—")}</span>
          </div>` : ""}
        </div>
      </div>
    `;
    return;
  }

  if (tab === "tasks") {
    const snaps = d.snapshots || [];
    const snapsHtml = snaps.length ? snaps.map(s => `
      <div class="vmd-snap-card">
        <div class="vmd-snap-info">
          <span class="vmd-snap-name">${icon("file", 13)} ${escHtml(s.name)}</span>
          ${s.description ? `<span class="vmd-snap-desc">${escHtml(s.description)}</span>` : ""}
        </div>
        <span class="vmd-task-time">${s.snaptime ? escHtml(agoFromTs(s.snaptime)) : "—"}</span>
      </div>
    `).join("") : `<div class="gempty">${escHtml(t("vmd_snaps_none"))}</div>`;

    const tasks = d.tasks || [];
    const tasksHtml = tasks.length ? tasks.map(tk => {
      const isOk = tk.status === "OK";
      return `
        <div class="vmd-task-row">
          <div class="vmd-task-main">
            <span class="vmd-task-badge">${escHtml(tk.type)}</span>
            <span style="color:${isOk ? '#4ade80' : '#ef4444'};font-weight:600;">${escHtml(tk.status)}</span>
            <span style="color:var(--text-dim);font-size:11px;">by ${escHtml(tk.user)}</span>
          </div>
          <span class="vmd-task-time">${tk.starttime ? escHtml(agoFromTs(tk.starttime)) : "—"}</span>
        </div>
      `;
    }).join("") : `<div class="gempty">${escHtml(t("vmd_tasks_none"))}</div>`;

    body.innerHTML = `
      <div class="vmd-table-card">
        <h3>${icon("file", 15)} ${escHtml(t("vmd_snaps_title"))}</h3>
        <div style="display:flex;flex-direction:column;gap:8px;">${snapsHtml}</div>
      </div>

      <div class="vmd-table-card">
        <h3>${icon("clock", 15)} ${escHtml(t("vmd_tasks_title"))}</h3>
        <div style="display:flex;flex-direction:column;gap:6px;">${tasksHtml}</div>
      </div>
    `;
  }
}

let vmDetailInFlight = null;
async function openVmDetail(vmid) {
  const idStr = String(vmid);
  const sheet = $("vm-detail-sheet");
  if (!sheet) return;

  sheet.hidden = false;
  sheet.classList.add("opening");
  document.documentElement.classList.add("traj-noscroll");

  if (location.hash !== "#vm=" + idStr) {
    location.hash = "#vm=" + idStr;
  }

  // Pre-fill from vmsCache if available
  const vmBasics = (vmsCache.data && vmsCache.data.vms || []).find(v => String(v.vmid) === idStr);
  if (vmBasics) {
    renderVmDetailHeader(vmBasics);
  }

  if (curVmDetailId !== idStr) {
    vmPeriod = "hour";
    vmExpanded = null;
    vmHistory = Object.create(null);
    curVmTab = "summary";
  }
  curVmDetailId = idStr;
  document.querySelectorAll("#vm-sheet-nav [data-vmtab]").forEach(c => {
    c.classList.toggle("active", c.getAttribute("data-vmtab") === curVmTab);
  });

  // Check static / cache
  if (BOOT.static) {
    const detail = BOOT.vmsDetail?.[idStr];
    const body = $("vm-sheet-body");
    if (detail?.ok !== false && detail) {
      renderVmDetailHeader(detail);
      renderVmDetailTab(detail, curVmTab);
    } else if (body) body.innerHTML = `<div class="gempty">${escHtml(t("vmd_history_empty"))}</div>`;
    return;
  }

  if (vmDetailCache[idStr] && (Date.now() - vmDetailCache[idStr].t < 15000)) {
    renderVmDetailHeader(vmDetailCache[idStr].data);
    renderVmDetailTab(vmDetailCache[idStr].data, curVmTab);
    return;
  }

  if (vmDetailInFlight === idStr) return;
  vmDetailInFlight = idStr;

  const body = $("vm-sheet-body");
  if (body) body.innerHTML = `<div class="gempty">${escHtml(t("st_loading"))}</div>`;

  try {
    const r = await fetch(`/api/vms/detail?vmid=${encodeURIComponent(idStr)}`, { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    if (d.ok === false) throw new Error(t("vmd_history_error"));
    vmDetailCache[idStr] = { t: Date.now(), data: d };
    if (curVmDetailId === idStr) {
      renderVmDetailHeader(d);
      renderVmDetailTab(d, curVmTab);
    }
  } catch (err) {
    if (body && curVmDetailId === idStr) body.innerHTML = `<div class="gempty">${escHtml(err.message)}</div>`;
  } finally {
    if (vmDetailInFlight === idStr) vmDetailInFlight = null;
  }
}

function closeVmDetail(updateRoute = true) {
  curVmDetailId = null;
  const sheet = $("vm-detail-sheet");
  if (sheet) sheet.hidden = true;
  document.documentElement.classList.remove("traj-noscroll");
  if (updateRoute && location.hash.startsWith("#vm=")) {
    saveDashboardRoute('home');
  }
}

// 事件监听: VM 卡片点击、详情抽屉关闭与切卡
$("hp-vms-grid")?.addEventListener("click", (e) => {
  const card = e.target.closest("[data-vmid]");
  if (card) {
    const vmid = card.getAttribute("data-vmid");
    if (vmid) openVmDetail(vmid);
  }
});

$("vm-sheet-back")?.addEventListener("click", closeVmDetail);
$("vm-detail-sheet")?.addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeVmDetail();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !curVmDetailId) return;
  if (vmExpanded && $("vm-history")) {
    const selector = `[data-vm-expand="${vmExpanded}"]`;
    vmExpanded = null;
    renderVmHistory(currentVmDetail(), selector);
  } else closeVmDetail();
});

$("vm-sheet-nav")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-vmtab]");
  if (!btn) return;
  const tab = btn.getAttribute("data-vmtab");
  curVmTab = tab;
  document.querySelectorAll("#vm-sheet-nav [data-vmtab]").forEach(c => c.classList.toggle("active", c === btn));
  const d = currentVmDetail();
  if (d && d.ok !== false) renderVmDetailTab(d, tab);
});

function currentVmDetail() {
  return BOOT.static ? BOOT.vmsDetail?.[curVmDetailId] : vmDetailCache[curVmDetailId]?.data;
}
$("vm-sheet-body")?.addEventListener("click", async e => {
  const period = e.target.closest("[data-vm-period]")?.dataset.vmPeriod;
  const chartId = e.target.closest("[data-vm-expand]")?.dataset.vmExpand;
  const detail = currentVmDetail();
  if (!detail || !$("vm-history")) return;
  if (chartId && Object.hasOwn(VM_CHARTS, chartId)) {
    vmExpanded = vmExpanded === chartId ? null : chartId;
    const selector = `[data-vm-expand="${chartId}"]`;
    renderVmHistory(detail, selector);
    $("vm-history").querySelector(selector)?.scrollIntoView({ block: "nearest" });
    return;
  }
  if (!period || !Object.hasOwn(VM_PERIODS, period)) return;
  vmPeriod = period;
  const selector = `[data-vm-period="${period}"]`;
  const id = curVmDetailId, cache = vmHistory;
  if (BOOT.static || period === "hour" || cache[period]?.pending || (cache[period]?.data?.ok && Date.now() - cache[period].at < 15000)) {
    renderVmHistory(detail, selector);
    return;
  }
  cache[period] = { pending: true };
  renderVmHistory(detail, selector);
  try {
    const response = await fetch(`/api/vms/history?vmid=${encodeURIComponent(id)}&period=${period}`, { cache: "no-store" });
    if (!response.ok) throw new Error(response.status);
    cache[period] = { data: await response.json(), at: Date.now() };
  } catch (_) {
    cache[period] = { data: { ok: false } };
  }
  if (curVmDetailId === id && vmHistory === cache && vmPeriod === period && curVmTab === "summary") {
    renderVmHistory(currentVmDetail(), document.activeElement?.matches(selector) ? selector : null);
  }
});

window.addEventListener("hashchange", () => {
  const m = location.hash.match(/^#vm=(\d+)/);
  if (m) {
    openVmDetail(m[1]);
  } else if (curVmDetailId) {
    closeVmDetail();
  }
});
const initVmM = location.hash.match(/^#vm=(\d+)/);
if (initVmM) {
  openVmDetail(initVmM[1]);
}

let lastSvc = { ok: 0, total: 0 };
async function renderOverview(apiData) {
  if (apiData && apiData.services) {
    lastSvc = { ok: apiData.services.filter(s => !s.paused).length, total: apiData.services.length };
  }
  const d = BOOT.static ? BOOT.goalsData : await fetchGoalsData();
  const goals = (d && d.goals) || [];
  const events = (d && d.events) || [];
  if (!BOOT.static) loadRecentRepositories();
  const alerts = goalAlerts(goals).filter(a => !ignoredSet().has(a.key));
  const nRun = goals.filter(g => g.light === "active" || g.light === "retry").length;
  const nBad = goals.filter(g => g.light === "paused" || g.light === "lost" || g.stalled).length;
  const nAlert = alerts.length;

  const mSvc = $("m-svc"), mRun = $("m-run"), mBad = $("m-bad"), mAlert = $("m-alert");
  if (mSvc) mSvc.textContent = lastSvc.ok + "/" + lastSvc.total;
  if (mRun) mRun.textContent = nRun;
  if (mBad) { mBad.textContent = nBad; mBad.classList.toggle("alert", nBad > 0); }
  if (mAlert) { mAlert.textContent = nAlert; mAlert.classList.toggle("alert", nAlert > 0); }

  renderAlerts(alerts);
  updateBadge(nAlert);

  // 渲染首页工作台活动流与机器状态
  loadMachines();
  if (!BOOT.static) renderHomeActivityLog(events, goals);
}
function renderHomeTiles(services) {
  const el = $("hp-tiles");
  if (!el) return;
  const panel = el.closest(".hp-web");
  const svcs = services || [];
  const web = svcs.filter(e => {
    const ip = e.ip || "";
    const loop = ip.startsWith("127.") || ip === "::1" || ip.startsWith("::ffff:127.");
    return e.scope !== "system" && !e.paused && !loop && ![22000, 5355].includes(+e.port);
  });
  // 同端口去重(docker v4/v6 双行)
  const seen = new Set(), uniq = [];
  web.forEach(e => { const k = e.port + ":" + (e.name || ""); if (!seen.has(k)) { seen.add(k); uniq.push(e); } });
  if (panel) panel.hidden = !uniq.length;
  el.innerHTML = uniq.length ? uniq.map(e => {
    const link = `http://${linkHost(location.hostname)}:${e.port}/`;
    const id = svcIdentity(e);
    const svp = !!e.svcctl_paused;
    const btn = (e.manageable && !e.is_self)
      ? `<span class="svctl-btn hp-sv${svp ? " paused" : ""}" data-svmini="1" data-svcp="${e.port}" data-svca="${svp ? "resume" : "pause"}" data-svcn="${escAttr(id.main)}" role="button" tabindex="-1" title="${svp ? t("ctl_resume") : t("ctl_pause")}">${icon(svp ? "play" : "pause", 11)}</span>` : "";
    // 资源行: 一眼看出大户 —— cpu≥80%/mem≥1G 红, ≥30%/≥300M 橙
    const r = e.res;
    let resLine = "";
    if (r) {
      const hot = r.cpu >= 30 || r.mem_mb >= 300, crit = r.cpu >= 80 || r.mem_mb >= 1024;
      resLine = `<span class="hp-tile-res${crit ? " crit" : hot ? " hot" : ""}">`
        + `${r.cpu.toFixed(1)}% · ${r.mem_mb >= 1024 ? (r.mem_mb / 1024).toFixed(1) + "G" : Math.round(r.mem_mb) + "M"} · ${fmtUp(r.up_sec)}</span>`;
    }
    const tip = [id.tip, r ? `${t("svc_res_title")}: ${r.cpu.toFixed(1)}% · ${Math.round(r.mem_mb)}M · ${fmtUp(r.up_sec)}` : ""].filter(Boolean).join("\n");
    return `<a class="hp-tile${svp ? " sv-paused" : ""}" href="${escAttr(link)}" target="_blank" rel="noopener" title="${escAttr(tip)}">`
      + `<span class="hp-tile-main"><span class="hp-tile-name">${escHtml(id.main)}</span>`
      + `<span class="hp-tile-main-r"><span class="hp-tile-port">:${e.port}</span>${btn}</span></span>`
      + resLine
      + `<span class="hp-tile-sub">${escHtml(id.sub)}</span></a>`;
  }).join("") : "";
}
// Web 磁贴身份识别: 主标签选"最能认出这是啥"的名字, 副行给程序/路径上下文。
// docker → 容器名; systemd 真单元 → 单元名; 否则脚本名(解释器/dashboard 这类泛化名
// 退回 cwd 目录名, 如 python3 -m http.server + cwd=yomu → 主标签 yomu)。
function svcIdentity(e) {
  const interp = new Set(["python", "python3", "python", "node", "bun", "npm", "npx",
    "uv", "dotnet", "java", "ruby", "perl", "php", "sh", "bash", "sudo", "nohup"]);
  const cmdline = (e.cmdline || "").trim();
  const cwd = e.cwd || "";
  const parts = cmdline.split(/\s+/).filter(Boolean);
  let script = "", isModule = false;
  for (const p of parts.slice(1)) {          // 跳过 argv0, 取首个非 flag 参数
    if (p === "-m") { isModule = true; continue; }
    if (p.startsWith("-")) continue;
    script = p; break;
  }
  const scriptBase = script ? script.split("/").pop().replace(/\.(py|js|ts)$/, "") : "";
  const cwdBase = cwd && cwd !== "/" ? cwd.replace(/\/+$/, "").split("/").pop() : "";
  const dockerName = (e.name || "").includes("(docker)") ? e.name.replace(/\s*\(docker\)/, "") : "";
  const unit = e.unit || "";
  const realUnit = unit && !unit.endsWith(".scope") ? unit.replace(/\.service$/, "") : "";
  const cmdShort = (() => {
    const p = cmdline.split(/\s+/).filter(Boolean);
    if (p.length > 1) p[0] = p[0].split("/").pop();
    let s = p.join(" ");
    return s.length > 46 ? s.slice(0, 45) + "…" : s;
  })();
  let main = "", sub = "";
  if (dockerName && e.type === "docker") { main = dockerName; sub = "Docker"; }
  else if (realUnit) { main = realUnit; sub = unit; }
  else {
    const generic = isModule || !scriptBase || interp.has(scriptBase) || scriptBase === "dashboard";
    if (!generic && scriptBase !== cwdBase && cwdBase !== SERVICE_USER) { main = scriptBase; sub = cwd; }
    else if (cwdBase && cwdBase !== SERVICE_USER) { main = cwdBase; sub = cmdShort; }
    else { main = (e.name || "?").replace(/\s*\(docker\)/, ""); sub = cmdShort; }
  }
  const tip = [cmdline, cwd ? `cwd: ${cwd}` : "", unit ? `unit: ${unit}` : ""].filter(Boolean).join("\n");
  return { main, sub, tip };
}
function renderHomeGoals(goals, nRun, nBad) {
  const el = $("hp-goal-body");
  if (!el) return;
  const panel = el.closest(".hp-goals");
  if (panel) panel.hidden = !(goals || []).length;
  const act = (goals || []).filter(g => g.light === "active" || g.light === "retry")
    .sort((a, b) => (b.idle_sec || 0) - (a.idle_sec || 0)).slice(0, 4);
  el.innerHTML = `<div class="hp-goal-line"><b>${nRun}</b> ${t("g_active")} · <b class="${nBad ? "t-red" : ""}">${nBad}</b> ${t("g_paused")}</div>`
    + (act.length ? act.map(g => `<div class="hp-goal-row"><span class="glight t-green">${icon("dot", 10)}</span>`
       + `<span class="hp-goal-name">${escHtml(g.name)}</span><span class="hp-goal-ctx">${escHtml(g.ctx_raw || "")}</span>`
       + `<span class="hp-goal-ago">${g.idle_sec != null ? escHtml(agoStr(g.idle_sec)) : ""}</span></div>`).join("")
      : `<div class="gempty">${t("g_none")}</div>`);
}
function updateBadge(n) {
  const b = $("tab-alert-badge");
  if (!b) return;
  b.hidden = !n;
  b.textContent = n > 99 ? "99+" : String(n);
}

// 概要页交互: 四大中枢 Portal 跳转
document.addEventListener("click", (e) => {
  const jump = e.target.closest("[data-nav]");
  if (jump) {
    if(jump.dataset.nav === "usage"){e.preventDefault();curUsageTab="magpie-usage";isMobile()?setPage(3):setCat("usage");scrollTo({top:0,behavior:"smooth"});return;}
    if (e.target.closest("a[href]") || e.target.closest(".gcopy") || e.target.closest(".svctl-btn")) return;
    const nav = jump.dataset.nav;
    if (nav === "activity") { isMobile() ? setPage(1) : setCat("activity"); }
    else if (nav === "tmux") { isMobile() ? openActivityTasks() : setCat("tmux"); }
    else if (nav === "agent") { isMobile() ? setPage(2) : setCat("agent"); }
    else if (nav === "usage") { curUsageTab="magpie-usage"; isMobile() ? setPage(3) : setCat("usage"); }
    else if (nav === "svc") { isMobile() ? setPage(4) : setCat("svc"); }
    else if (nav === "network" || nav === "ts") {
      if (isMobile()) setPage(4); else setCat("svc");
      filter = "tailscale"; applyFilter();
    }
    scrollTo({ top: 0, behavior: "smooth" });
  }
});

const statuslineEl = $("statusline");   // header 状态栏已移除(85102dc), 此处判空防崩
if (statuslineEl) statuslineEl.addEventListener("click", () => {
  setPage(0);
  const m = document.querySelector("main");
  if (m) m.scrollTo({ top: 0 });
});
const rcMore = document.querySelector(".rc-more");
if (rcMore) rcMore.addEventListener("click", () => {
  if (typeof mqMobile !== "undefined" && mqMobile.matches) setPage(1);
  else setCat("activity");
});
const hpMore = document.querySelector(".hp-more");
if (hpMore) hpMore.addEventListener("click", () => {
  if (typeof mqMobile !== "undefined" && mqMobile.matches) openActivityTasks();
  else setCat("tmux");
});
const recentBodyEl = $("recent-body");
if (recentBodyEl) {
  recentBodyEl.addEventListener("click", (evt) => {
    const row = evt.target.closest(".rc-row");
    if (row && row.dataset.url) {
      window.open(row.dataset.url, "_blank", "noopener,noreferrer");
      return;
    }
    if (typeof mqMobile !== "undefined" && mqMobile.matches) setPage(1);
    else setCat("activity");
  });
}
document.addEventListener("click", (e) => {
  const it = e.target.closest(".alert-item");
  if (!it) return;
  if (e.target.closest(".gcopy")) return;            // 复制 resume 命令: 交给全局 gcopy
  if (e.target.closest(".ignore")) {                 // 忽略: localStorage 记住, 同 goal+类型不再提醒
    addIgnore(it.dataset.key);
    haptic(8);
    renderOverview(null);
    return;
  }
  if (e.target.closest(".detail")) openActivityTasks();
});

// --- 活动流 (Activity Stream: Git 提交 + 远程同步 + Goal/Watchdog) ---
let curActivityFilter = "all";
let showStaticPublishCommits = false;

function formatDiff(raw) {
  return raw.split("\n").map(line => {
    const esc = escHtml(line);
    if (line.startsWith("+++") || line.startsWith("---")) {
      return `<span class="diff-line diff-meta">${esc}</span>`;
    } else if (line.startsWith("+")) {
      return `<span class="diff-line diff-add">${esc}</span>`;
    } else if (line.startsWith("-")) {
      return `<span class="diff-line diff-del">${esc}</span>`;
    } else if (line.startsWith("@@")) {
      return `<span class="diff-line diff-hunk">${esc}</span>`;
    } else if (line.includes(" | ") && (line.includes("+") || line.includes("-"))) {
      return `<span class="diff-line diff-stat">${esc}</span>`;
    }
    return `<span class="diff-line">${esc}</span>`;
  }).join("");
}

function formatBroadDate(ts) {
  const d = new Date(ts * 1000);
  const now = new Date();
  const y = d.getFullYear(), m = d.getMonth() + 1, day = d.getDate();
  const todayStr = `${now.getFullYear()}-${now.getMonth()+1}-${now.getDate()}`;
  const yest = new Date(now.getTime() - 86400000);
  const yestStr = `${yest.getFullYear()}-${yest.getMonth()+1}-${yest.getDate()}`;
  const curStr = `${y}-${m}-${day}`;
  const dt = (LANG === "en")
    ? `${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getMonth()]} ${day}, ${y}`
    : `${y}-${m}-${day}`;
  const title = (LANG === "en") ? t("act_commits_on", { d: dt }) : dt;
  if (curStr === todayStr) return title + " · " + t("act_date_today");
  if (curStr === yestStr) return title + " · " + t("act_date_yest");
  return title;
}

const GITHUB_NODE_SVG = `<svg class="act-node-svg" width="24" height="18" viewBox="0 0 24 18" fill="none" aria-hidden="true"><path d="M0 9h7M17 9h7" stroke="var(--border-subtle, rgba(128,128,128,.45))" stroke-width="2"/><circle cx="12" cy="9" r="4.5" fill="var(--bg, #0a0a0a)" stroke="var(--border-subtle, rgba(128,128,128,.7))" stroke-width="2"/><circle cx="12" cy="9" r="1.8" fill="currentColor"/></svg>`;

const CURATED_PALETTE = [
  "#a371f7", // 紫色 (Mir3-Research)
  "#388bfd", // 蓝色 (zircon)
  "#3fb950", // 绿色 (svc-dashboard)
  "#f0883e", // 暖橙
  "#22d3ee", // 青蓝
  "#f43f5e", // 玫红
  "#eab308", // 黄金
  "#14b8a6", // 蓝绿
  "#fb7185", // 珊瑚红
  "#818cf8", // 靛蓝
  "#84cc16", // 黄绿
  "#d946ef", // 洋红
  "#0ea5e9", // 天蓝
  "#fb923c", // 杏橙
  "#2dd4bf", // 薄荷
  "#e11d48", // 宝石红
  "#6366f1", // 鸢尾紫
  "#10b981", // 翡翠绿
  "#f97316", // 橘红
  "#06b6d4"  // 深青
];

function hexToRgba(hex, alpha) {
  let c = hex.replace("#", "");
  if (c.length === 3) c = c.split("").map(x => x + x).join("");
  const num = parseInt(c, 16);
  return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${alpha})`;
}

let repoColorMap = null;
function getRepoColorMap() {
  if (repoColorMap) return repoColorMap;
  try {
    repoColorMap = JSON.parse(localStorage.getItem("svc_repo_colors") || "{}");
  } catch (e) {
    repoColorMap = {};
  }
  if (!repoColorMap["Mir3-Research"]) repoColorMap["Mir3-Research"] = "#a371f7";
  if (!repoColorMap["zircon"]) repoColorMap["zircon"] = "#388bfd";
  if (!repoColorMap["svc-dashboard"]) repoColorMap["svc-dashboard"] = "#3fb950";
  return repoColorMap;
}

function getRepoTheme(repo) {
  if (!repo) repo = "other";
  const map = getRepoColorMap();
  let hex = map[repo];
  if (!hex) {
    const used = new Set(Object.values(map));
    const unused = CURATED_PALETTE.filter(c => !used.has(c));
    let h = 0;
    for (let i = 0; i < repo.length; i++) h = (h * 31 + repo.charCodeAt(i)) >>> 0;
    if (unused.length > 0) {
      hex = unused[h % unused.length];
    } else {
      hex = CURATED_PALETTE[h % CURATED_PALETTE.length];
    }
    map[repo] = hex;
    try { localStorage.setItem("svc_repo_colors", JSON.stringify(map)); } catch (e) {}
  }
  return {
    color: hex,
    bg: hexToRgba(hex, 0.12),
    border: hexToRgba(hex, 0.35)
  };
}

let recentRepositoryRequest = null;
let recentRepositoryCheckedAt = 0;
function renderRecentRepositories(data) {
  const host = $('act-repo-updates-list');
  if (!host) return;
  const rows = (Array.isArray(data?.repositories) ? data.repositories : []).filter(repo =>
    repo?.name && activityLink(repo.html_url, '').startsWith('https:') && Number.isFinite(new Date(repo.pushed_at ?? NaN).getTime())
  ).slice(0, 8);
  host.innerHTML = rows.length ? rows.map(repo => {
    const date = new Date(repo.pushed_at);
    return `<li><a class="act-repo-entry" href="${escAttr(activityLink(repo.html_url))}" target="_blank" rel="noopener">
      <span class="act-repo-entry-icon" aria-hidden="true">${icon('folder', 15)}</span>
      <span class="act-repo-entry-copy"><strong>${escHtml(repo.name)}</strong>${repo.description || repo.language ? `<small title="${escAttr(repo.description || repo.language)}">${escHtml(repo.description || repo.language)}</small>` : ''}</span>
      <time datetime="${date.toISOString()}" title="${escAttr(date.toLocaleString(LOCALE_TAG))}">${escHtml(agoFromTs(date.getTime() / 1000))}</time>
      <span class="act-repo-entry-arrow" aria-hidden="true">${icon('ext', 12)}</span>
    </a></li>`;
  }).join('') : `<li class="gempty">${escHtml(t(data?.ok ? 'act_no_recent_repositories' : 'act_recent_repositories_unavailable'))}</li>`;
}

function loadRecentRepositories() {
  if (recentRepositoryRequest || Date.now() - recentRepositoryCheckedAt < 60_000) return;
  recentRepositoryRequest = tlGet('/api/github/repositories')
    .then(renderRecentRepositories, () => renderRecentRepositories(null))
    .finally(() => {
      recentRepositoryCheckedAt = Date.now();
      recentRepositoryRequest = null;
    });
}

function renderSnapshotRepositories(events) {
  const repos = new Map();
  for (const event of events) {
    const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/commit\/[a-f0-9]{40}$/.exec(event.url || '');
    if (!isGithubCommit(event) || !match || !event.repo || !Number.isFinite(event.ts)) continue;
    const previous = repos.get(match[1]);
    if (!previous || event.ts > previous.ts) repos.set(match[1], {
      name: event.repo, html_url: `https://github.com/${match[1]}`, ts: event.ts, pushed_at: event.ts * 1000,
    });
  }
  renderRecentRepositories({ok: true, repositories: [...repos.values()].sort((a, b) => b.ts - a.ts)});
}

async function renderActivityPage() {
  bindActivityTabs();
  if (prState().tab === 'prs') { loadPullRequests(); return; }
  if (prState().tab === 'tasks') { tmuxInitSubnav(); renderTmuxPage(); return; }
  const ap = $("activity-page");
  if (ap) ap.hidden = false;
  if (BOOT.static) { renderPublicFeed(true); return; }
  renderActivityFeed(await fetchGoalsData());
}
function activityImageFiles(event) {
  const rows = Array.isArray(event.image_files) ? event.image_files : event.files;
  return Array.isArray(rows) ? rows.filter(f => typeof f?.path === 'string' && IMG_EXT_RE.test(f.path) &&
    f.path.split('/').every(part => part && part !== '.' && part !== '..')) : [];
}

function activityCommitTarget(url) {
  const match = /^https:\/\/github\.com\/([a-z0-9-]+\/[\w.-]+)\/commit\/([a-f0-9]{40})$/i.exec(url || '');
  return match && !/\/\.{1,2}$/.test(match[1]) ? {full: match[1], sha: match[2]} : null;
}

function activityImageUrls(target, file) {
  const revision = /^[a-f0-9]{40}$/.test(file.ref || '') ? file.ref : target.sha;
  const path = file.path.split('/').map(encodeURIComponent).join('/');
  return { href:`https://github.com/${target.full}/blob/${revision}/${path}`,
    raw:`https://raw.githubusercontent.com/${target.full}/${revision}/${path}` };
}
function openActImageDialog(button) {
  const dialog = $('act-img-dialog'), strip = $('act-img-grid');
  const target = activityCommitTarget(button.dataset.imgCommit);
  if (!dialog || dialog.open || !strip || !target) return;
  let files;
  try { files = activityImageFiles({image_files:JSON.parse(button.dataset.imgFiles || '[]')}); }
  catch (_) { return; }
  if (!files.length) return;
  const main = $('act-img-main'), caption = $('act-img-caption'), link = $('act-img-file');
  strip.replaceChildren();
  strip.hidden = files.length === 1;
  let selected = 0;
  const choose = index => {
    selected = (index + files.length) % files.length;
    const file = files[selected], urls = activityImageUrls(target, file);
    main.hidden = false;
    main.alt = file.path;
    main.src = urls.raw;
    main.referrerPolicy = 'no-referrer';
    caption.textContent = file.path;
    link.href = urls.href;
    $('act-img-main-link').href = urls.href;
    $('act-img-position').textContent = files.length > 1 ? `${selected + 1} / ${files.length}` : '';
    for (const [i, item] of [...strip.children].entries()) {
      item.setAttribute('aria-pressed', String(i === selected));
      if (i === selected) item.scrollIntoView({block:'nearest',inline:'nearest'});
    }
  };
  dialog.actChoose = choose;
  main.onerror = () => { main.hidden = true; caption.textContent = `${files[selected].path} · ${t('act_img_unavailable')}`; };
  if (files.length > 1) files.forEach((file, index) => {
    const item = document.createElement('button');
    item.type = 'button'; item.className = 'act-img-item'; item.title = file.path;
    item.setAttribute('aria-label', `${index + 1}: ${file.path}`);
    const thumb = document.createElement('img');
    thumb.alt = ''; thumb.loading = 'eager'; thumb.referrerPolicy = 'no-referrer';
    thumb.src = activityImageUrls(target, file).raw;
    item.append(thumb);
    item.addEventListener('click', () => choose(index));
    strip.append(item);
  });
  $('act-img-repo').href = `https://github.com/${target.full}`;
  $('act-img-commit').href = `https://github.com/${target.full}/commit/${target.sha}`;
  dialog.showModal();
  choose(0);
}

function bindActImageDialog(container) {
  if (!container || container.dataset.imgBound) return;
  container.dataset.imgBound = "1";
  container.addEventListener("click", event => {
    const button = event.target.closest('button.act-img-open');
    if (!button) return;
    event.preventDefault();
    openActImageDialog(button);
  });
  const dialog = $("act-img-dialog");
  if (!dialog || dialog.dataset.bound) return;
  dialog.dataset.bound = "1";
  $("act-img-close")?.addEventListener("click", () => dialog.close());
  dialog.addEventListener('close', () => {
    $('act-img-grid')?.replaceChildren();
    $('act-img-main')?.removeAttribute('src');
    dialog.actChoose = null;
  });
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const current = [...$('act-img-grid').children].findIndex(item => item.getAttribute('aria-pressed') === 'true');
    dialog.actChoose?.(current + (event.key === 'ArrowRight' ? 1 : -1));
  });
  dialog.addEventListener("click", event => {
    if (event.target !== dialog) return;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    if (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom) dialog.close();
  });
}

function renderActivityFeed(d) {
  const container = $("activity-body");
  if (!container) return;
  if (!d) {
    container.innerHTML = `<div class="gempty t-red">${escHtml(t("act_load_failed"))}<button class="btn" type="button" id="act-retry">${escHtml(t("refresh"))}</button></div>`;
    $("act-retry")?.addEventListener("click", async () => {
      if (BOOT.static) return schedulePublicGithub(true);
      container.innerHTML = `<div class="gempty">${escHtml(t("a_loading"))}</div>`;
      await fetchGoalsData(true);
      renderActivityPage();
    }, { once: true });
    return;
  }
  const events = (d.events || []).filter(e => !isGoalCompletion(e));
  const eligibleEvents = showStaticPublishCommits ? events : withLatestStaticPublishCommit(events);
  const latestTs = eligibleEvents.reduce((latest, e) => Math.max(latest, Number(e.ts) || 0), 0);
  const start = latestTs ? new Date(latestTs * 1000) : null;
  if (start) { start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - 6); }
  const activityEvents = start ? eligibleEvents.filter(e => Number(e.ts) * 1000 >= start.getTime()) : eligibleEvents;
  // 计数更新
  const nAll = activityEvents.length;
  const nCommit = activityEvents.filter(e => e.kind === "commit").length;
  const nImg = activityEvents.filter(e => e.kind === "commit" && activityImageFiles(e).length).length;
  const nGithub = activityEvents.filter(isGithubCommit).length;
  const nLocal = activityEvents.filter(e => e.kind === "commit" && e.origin === "local").length;
  const nWd = activityEvents.filter(e => e.src === "watchdog").length;

  const setCnt = (id, n) => { const el = $(id); if (el) el.textContent = n ? `(${n})` : ""; };
  setCnt("n-act-all", nAll);
  setCnt("n-act-commit", nCommit);
  setCnt("n-act-img", nImg);
  setCnt("n-act-github", nGithub);
  setCnt("n-act-local", nLocal);
  setCnt("n-act-watchdog", nWd);
  const autoToggle = $("act-auto-publish-toggle");
  if (autoToggle) {
    autoToggle.classList.toggle("active", showStaticPublishCommits);
    const hiddenCount = Math.max(0, events.filter(isStaticPublishCommit).length - 1);
    autoToggle.textContent = `${t(showStaticPublishCommits ? "act_hide_auto" : "act_show_auto")}${hiddenCount && !showStaticPublishCommits ? ` (${hiddenCount})` : ""}`;
  }

  // 筛选过滤 (类型筛选)
  const filtered = activityEvents.filter(e => {
    if (curActivityFilter === "commit") { if (e.kind !== "commit") return false; }
    else if (curActivityFilter === "img") { if (e.kind !== "commit" || !activityImageFiles(e).length) return false; }
    else if (curActivityFilter === "github") { if (!isGithubCommit(e)) return false; }
    else if (curActivityFilter === "local") { if (e.kind !== "commit" || e.origin !== "local") return false; }
    else if (curActivityFilter === "watchdog") { if (e.src !== "watchdog" && e.kind !== "watchdog") return false; }
    return true;
  });

  if (!filtered.length) {
    container.innerHTML = `<div class="gempty">${escHtml(t("act_empty"))}</div>`;
    return;
  }

  // 保持时间倒序, 按连续相同日期对条目分组(类似 GitHub Commit Timeline)
  const dateGroups = [];
  filtered.forEach(e => {
    const d = new Date(e.ts * 1000);
    const dKey = `${d.getFullYear()}-${d.getMonth()+1}-${d.getDate()}`;
    const last = dateGroups[dateGroups.length - 1];
    if (last && last.key === dKey) {
      last.items.push(e);
    } else {
      dateGroups.push({
        key: dKey,
        title: formatBroadDate(e.ts),
        items: [e]
      });
    }
  });

  const renderCard = (e, pos, theme) => {
    let spineEl = "";
    if (pos === "first") {
      spineEl = `<div class="act-spine spine-bot"></div>`;
    } else if (pos === "mid") {
      spineEl = `<div class="act-spine spine-full"></div>`;
    } else if (pos === "last") {
      spineEl = `<div class="act-spine spine-top"></div>`;
    }
    const nodeEl = `<div class="act-node" data-pos="${pos}"></div>`;

    if (e.kind === "commit") {
      const repo = e.repo || e.name || "git";
      const sha = e.short_sha || e.gid || "";
      const branch = e.branch ? `<span class="act-branch">${icon("branch", 11)} ${escHtml(e.branch)}</span>` : "";
      let originBadge = "";
      if (e.origin === "both") {
        originBadge = `<span class="rc-tag rc-synced">${icon("check", 10)} ${escHtml(t("gh_synced"))}</span>`;
      } else if (e.origin === "local") {
        originBadge = `<span class="rc-tag rc-local">${escHtml(t("gh_local"))}</span>`;
      } else if (e.origin === "github") {
        originBadge = `<span class="rc-tag rc-gh">${icon("git", 10)} GitHub</span>`;
      }

      const files = Array.isArray(e.files) ? e.files : [];
      const imgFiles = activityImageFiles(e);
      let imgBadge = "";
      if (imgFiles.length) {
        const label = `${icon("img", 14)} <span>${imgFiles.length}</span>`;
        const title = escAttr(t("act_image_count", { n: imgFiles.length }));
        const target = activityCommitTarget(e.url);
        imgBadge = target
          ? `<button type="button" class="rc-tag rc-img act-img-open" aria-haspopup="dialog" aria-controls="act-img-dialog" aria-label="${escAttr(t('act_img_title'))}: ${title}" title="${title}" data-img-commit="${escAttr(e.url)}" data-img-files="${escAttr(JSON.stringify(imgFiles))}">${label}</button>`
          : `<span class="rc-tag rc-img" title="${title}">${label}</span>`;
      }

      let filesHtml = "";
      if (files.length > 0) {
        const fileRows = files.slice(0, 8).map(f => {
          const st = (f.status || "M").toUpperCase();
          const cls = st === "A" ? "fbadge-a" : (st === "D" ? "fbadge-d" : (st === "R" ? "fbadge-r" : "fbadge-m"));
          const isImgFile = IMG_EXT_RE.test(f.path);
          const imgMark = isImgFile ? ` <span class="act-img-dot" title="${escAttr(t("act_image_title"))}">${icon("img", 10)}</span>` : "";
          return `<div class="act-f-row ${isImgFile ? 'is-img' : ''}"><span class="fbadge ${cls}">${escHtml(st)}</span><span class="act-f-path" title="${escAttr(f.path)}">${escHtml(f.path)}</span>${imgMark}</div>`;
        }).join("");
        const moreTxt = files.length > 8 ? `<div class="act-f-row act-f-more" style="color:var(--text-ghost); font-size:10.5px;">... ${t("act_more")} (${files.length - 8})</div>` : "";
        filesHtml = `<div class="act-files-summary">${icon("diff", 12)} <span>${files.length} ${escHtml(t("act_files_changed"))}</span></div>` +
                    `<div class="act-files-box">${fileRows}${moreTxt}</div>`;
      }

      let ghBtn = "";
      if (e.url) {
        ghBtn = `<a class="btn-act btn-act-gh" href="${escAttr(e.url)}" target="_blank" rel="noopener">${icon("git", 13)} ${escHtml(t("act_diff_gh"))} ↗</a>`;
      } else if (sha) {
        ghBtn = `<a class="btn-act btn-act-gh" href="https://github.com/${PUBLIC_GITHUB_OWNER}/${encodeURIComponent(repo)}/commit/${encodeURIComponent(sha)}" target="_blank" rel="noopener">${icon("git", 13)} ${escHtml(t("act_diff_gh"))} ↗</a>`;
      }

      let diffBtn = "";
      if (!BOOT.static && sha && e.origin !== "github") {
        diffBtn = `<button class="btn-act btn-act-diff" data-repo="${escAttr(repo)}" data-sha="${escAttr(sha)}">${icon("diff", 13)} <span class="act-diff-text">${escHtml(t("act_diff_local"))}</span></button>`;
      }

      const subj = e.subject || e.text || "—";
      const timeStr = e.time || (e.ts ? new Date(e.ts * 1000).toLocaleString(LOCALE_TAG) : '');
      const author = e.author || PUBLIC_GITHUB_OWNER;
      const initial = (author.slice(0, 1) || "C").toUpperCase();
      const metaRow = `<div class="act-meta-row">
        <span class="act-author-wrap"><span class="act-avatar-badge">${escHtml(initial)}</span> <span class="act-author">${escHtml(author)}</span></span>
        <span class="act-dot-sep">·</span>
        <span class="act-time-full">${icon("clock", 11)} ${escHtml(timeStr)}</span>
        <span class="act-dot-sep">·</span>
        <span class="act-time-ago">${escHtml(agoFromTs(e.ts))}</span>
      </div>`;

      return `<div class="act-card" data-repo="${escAttr(repo)}" data-sha="${escAttr(sha)}" data-pos="${pos}">
        ${nodeEl}
        ${spineEl}
        <div class="act-top">
          <span class="act-badge-repo" style="color:${theme.color};background:${theme.bg};border:1px solid ${theme.border};">${escHtml(repo)}</span>
          ${branch}
          ${sha ? `<span class="act-sha">${escHtml(sha)}</span>` : ""}
          ${originBadge}
          ${imgBadge}
          <span class="act-time" title="${escAttr(timeStr)}">${escHtml(agoFromTs(e.ts))}</span>
        </div>
        <div class="act-body">
          <div class="act-subj">${escHtml(subj)}</div>
          ${metaRow}
          ${filesHtml}
        </div>
        <div class="act-actions">
          ${ghBtn}
          ${diffBtn}
        </div>
        <div class="act-diff-box" hidden><pre class="act-diff-pre"><code></code></pre></div>
      </div>`;
    } else {
      const m = EV_META[e.kind] || EV_META.other;
      const isDone = e.src === "done" || e.kind === "complete";
      const ico = isDone ? "ok" : (m.ico || "branch");
      const kindLabel = t(m.key);
      const timeStr = e.time || (e.ts ? new Date(e.ts * 1000).toLocaleString(LOCALE_TAG) : '');
      const resumeBtn = !BOOT.readonly && e.resume_cmd ? `<button class="btn-act-resume gcopy" data-copy="${escAttr(e.resume_cmd)}" title="${escAttr(t("act_copy_resume"))}">${icon("copy", 11)} <span>${t("g_resume")}</span></button>` : "";
      return `<div class="act-card act-card-event" data-pos="${pos}">
        ${nodeEl}
        ${spineEl}
        <div class="act-top">
          <span class="rc-ico" style="display:inline-flex;align-items:center;">${icon(ico, 14)}</span>
          <span class="act-badge-repo" style="color:${theme.color};background:${theme.bg};border:1px solid ${theme.border};">${escHtml(e.name || e.gid || '')}</span>
          <span class="rc-tag ${isDone ? 'rc-synced' : 'rc-local'}">${escHtml(kindLabel)}</span>
          <span class="act-time" title="${escAttr(timeStr)}">${escHtml(agoFromTs(e.ts))}</span>
        </div>
        <div class="act-body">
          <div class="act-subj" style="font-weight: normal; color: var(--text-soft); font-size: 12.5px;">${escHtml(e.text || '—')}</div>
          <div class="act-meta-row">
            <span class="act-time-full">${icon("clock", 11)} ${escHtml(timeStr)}</span>
            ${resumeBtn}
          </div>
        </div>
      </div>`;
    }
  };

  container.innerHTML = `<div class="act-timeline">` + dateGroups.map(grp => {
    // 连续属于同一仓库/目标的事件聚合成一个 cluster (共享小柱子并归入同一卡片)
    const clusters = [];
    let curCluster = null;
    grp.items.forEach(e => {
      let key = "";
      let name = "";
      if (e.kind === "commit") {
        name = e.repo || e.name || "git";
        key = "repo:" + name;
      } else if (e.src === "done" || e.kind === "complete") {
        name = e.name || e.gid || "goal";
        key = "goal:" + name;
      } else {
        name = e.kind || "event";
        key = "ev:" + name;
      }

      if (!curCluster || curCluster.key !== key) {
        curCluster = { key, name, kind: e.kind, theme: getRepoTheme(name), items: [] };
        clusters.push(curCluster);
      }
      curCluster.items.push(e);
    });

    const clustersHtml = clusters.map(c => {
      const count = c.items.length;
      const cardsHtml = c.items.map((e, idx) => {
        let pos = "single";
        if (count > 1) {
          if (idx === 0) pos = "first";
          else if (idx === count - 1) pos = "last";
          else pos = "mid";
        }
        return renderCard(e, pos, c.theme);
      }).join("");

      return `<div class="act-repo-cluster" style="--rc-col:${c.theme.color};--rc-bg:${c.theme.bg};--rc-bd:${c.theme.border};" data-repo="${escAttr(c.name)}" data-count="${count}">
        <div class="act-group-card">
          ${cardsHtml}
        </div>
      </div>`;
    }).join("");

    const cntTxt = grp.items.length > 1 ? `<span class="act-date-count">(${t("act_changes_cnt", { n: grp.items.length })})</span>` : "";
    return `<div class="act-date-group">
      <div class="act-date-header">
        <span class="act-node-icon">${GITHUB_NODE_SVG}</span>
        <span class="act-date-title">${escHtml(grp.title)} ${cntTxt}</span>
      </div>
      ${clustersHtml}
    </div>`;
  }).join("") + `</div>`;
  bindActImageDialog(container);
  if (typeof applyPagesX === "function" && isMobile()) {
    requestAnimationFrame(() => applyPagesX(false));
  }
}

// 委托监听活动页 Diff 按钮与筛选过滤
document.addEventListener("click", async (e) => {
  const chip = e.target.closest("#act-filters .chip");
  if (chip) {
    if (chip.id === "act-auto-publish-toggle") {
      showStaticPublishCommits = !showStaticPublishCommits;
      renderActivityPage();
      return;
    }
    document.querySelectorAll("#act-filters .chip").forEach(c => c.classList.toggle("active", c === chip));
    curActivityFilter = chip.dataset.af;
    renderActivityPage();
    return;
  }
  const diffBtn = e.target.closest(".btn-act-diff");
  if (diffBtn) {
    const card = diffBtn.closest(".act-card");
    if (!card) return;
    const diffBox = card.querySelector(".act-diff-box");
    const textSpan = diffBtn.querySelector(".act-diff-text");
    if (!diffBox) return;

    if (!diffBox.hidden) {
      diffBox.hidden = true;
      diffBtn.classList.remove("active");
      if (textSpan) textSpan.textContent = t("act_diff_local");
      return;
    }

    diffBox.hidden = false;
    diffBtn.classList.add("active");
    if (textSpan) textSpan.textContent = t("act_diff_close");
    const codeEl = diffBox.querySelector("code");
    if (codeEl && !codeEl.textContent) {
      codeEl.textContent = t("act_diff_loading");
      const repo = diffBtn.dataset.repo;
      const sha = diffBtn.dataset.sha;
      try {
        const resp = await fetch(`/api/commitdiff?repo=${encodeURIComponent(repo)}&sha=${encodeURIComponent(sha)}`);
        const data = await resp.json();
        if (data && data.ok && data.diff) {
          codeEl.innerHTML = formatDiff(data.diff);
        } else {
          codeEl.textContent = (data && data.error) || "Failed to load diff";
        }
      } catch (err) {
        codeEl.textContent = "Error fetching diff: " + err.message;
      }
    }
    return;
  }
});

// ==========================================================================
// --- Tmux 会话中枢与全屏/沉浸式终端 ---
// ==========================================================================
let tmuxHubCache = { t: 0, data: null };
let curTmuxFilter = "all";
const tmuxActiveWins = {};  // session -> active window index
const tmuxShowTerm = {};    // session -> boolean (default true)

// 沉浸式终端状态
let curTmuxSheet = {
  sname: "",
  target: "",
  lines: 300,
  live: true,
  timer: null,
  userScrolledUp: false
};

// 极轻量级 ANSI 终端转义序列解析器 (带状态重置与基础 16 色高保真还原)
function parseAnsiToHtml(raw) {
  if (!raw) return "";
  const esc = escHtml(raw);
  const re = /\x1b\[([0-9;]*)m/g;
  let activeClasses = [];
  let out = "";
  let lastIdx = 0;
  let match;

  const codeMap = {
    1: "ansi-bold", 2: "ansi-dim", 3: "ansi-italic", 4: "ansi-underline",
    30: "ansi-fg-black", 31: "ansi-fg-red", 32: "ansi-fg-green", 33: "ansi-fg-yellow",
    34: "ansi-fg-blue", 35: "ansi-fg-magenta", 36: "ansi-fg-cyan", 37: "ansi-fg-white",
    90: "ansi-fg-bright-black", 91: "ansi-fg-bright-red", 92: "ansi-fg-bright-green", 93: "ansi-fg-bright-yellow",
    94: "ansi-fg-bright-blue", 95: "ansi-fg-bright-magenta", 96: "ansi-fg-bright-cyan", 97: "ansi-fg-bright-white",
    40: "ansi-bg-black", 41: "ansi-bg-red", 42: "ansi-bg-green", 43: "ansi-bg-yellow",
    44: "ansi-bg-blue", 45: "ansi-bg-magenta", 46: "ansi-bg-cyan", 47: "ansi-bg-white"
  };

  while ((match = re.exec(esc)) !== null) {
    const textChunk = esc.slice(lastIdx, match.index);
    if (textChunk) {
      if (activeClasses.length > 0) {
        out += `<span class="${activeClasses.join(" ")}">${textChunk}</span>`;
      } else {
        out += textChunk;
      }
    }
    lastIdx = re.lastIndex;

    const codes = match[1] ? match[1].split(";").map(c => parseInt(c, 10)) : [0];
    for (const code of codes) {
      if (code === 0 || isNaN(code)) {
        activeClasses = [];
      } else if (code === 22) {
        activeClasses = activeClasses.filter(c => c !== "ansi-bold" && c !== "ansi-dim");
      } else if (code === 23) {
        activeClasses = activeClasses.filter(c => c !== "ansi-italic");
      } else if (code === 24) {
        activeClasses = activeClasses.filter(c => c !== "ansi-underline");
      } else if (code === 39) {
        activeClasses = activeClasses.filter(c => !c.startsWith("ansi-fg-"));
      } else if (code === 49) {
        activeClasses = activeClasses.filter(c => !c.startsWith("ansi-bg-"));
      } else if (codeMap[code]) {
        if (code >= 30 && code <= 37 || code >= 90 && code <= 97) {
          activeClasses = activeClasses.filter(c => !c.startsWith("ansi-fg-"));
        } else if (code >= 40 && code <= 47) {
          activeClasses = activeClasses.filter(c => !c.startsWith("ansi-bg-"));
        }
        activeClasses.push(codeMap[code]);
      }
    }
  }

  const remaining = esc.slice(lastIdx);
  if (remaining) {
    if (activeClasses.length > 0) {
      out += `<span class="${activeClasses.join(" ")}">${remaining}</span>`;
    } else {
      out += remaining;
    }
  }

  // 清除其他非常见控制序列如光标跳转等
  return out.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

async function fetchTmuxPaneCapture(target, lines) {
  if (BOOT.static) {
    return { ok: true, raw: t("static_term_blocked"), total_lines: 1 };
  }
  try {
    const url = `/api/tmux/capture?target=${encodeURIComponent(target)}&lines=${encodeURIComponent(lines || 300)}&ansi=1`;
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } catch (err) {
    return { ok: false, msg: err.message };
  }
}

// --- Tailscale 组网与服务中枢 (Tailscale Network & Services Hub) ---
let tsCache = { t: 0, data: null };
const tsMeasurements = new Map();

function showPeerMeasurement(element, result) {
  element.hidden = !result;
  if (!result) return;
  element.classList.toggle("err", !!result.error);
  element.innerHTML = `<b>${escHtml(result.text)}</b>${result.at ? `<small>${escHtml(t("ts_measured"))} ${monitorTime(result.at)}</small>` : ""}`;
}

async function fetchTailscaleData(force) {
  if (BOOT.static) return { ok: false, static: true };
  const now = Date.now();
  if (!force && tsCache.data && now - tsCache.t < 6000) return tsCache.data;
  try {
    const r = await fetch("/api/tailscale", { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    tsCache = { t: now, data: d };
    return d;
  } catch (err) {
    console.error("tailscale fetch failed", err);
    return tsCache.data || { ok: false, error: err.message };
  }
}

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return (bytes / Math.pow(1024, i)).toFixed(1) + " " + units[i];
}

async function renderNetworkPage(force) {
  const np = $("network-page");
  if (!np) return;

  const data = await fetchTailscaleData(force);
  if (!data || !data.ok) {
    const list = $("ts-peers-list");
    const msg = (data && data.static)
      ? t("static_ts_blocked")
      : `${t("a_none")}: ${escHtml(data?.error || "Tailscale not running")}`;
    if (list) list.innerHTML = `<div class="gempty">${msg}</div>`;
    return;
  }

  // 1. 本机 Self 卡片
  const selfCard = $("ts-self-card");
  if (selfCard && data.self) {
    const s = data.self;
    const isRunning = data.backend_state === "Running";
    const ipsHtml = (s.ips || []).map(ip =>
      `<span class="ts-ip-chip gcopy" data-copy="${escAttr(ip)}" title="${t("ts_copy_ip")}">
         ${escHtml(ip)} ${icon("copy", 10)}
       </span>`
    ).join("");

    selfCard.innerHTML = `
      <div class="ts-self-top">
        <div class="ts-self-title">
          <span>${icon("home", 15)}</span>
          <span>${escHtml(s.hostname)}</span>
          <span class="ts-os-badge">${escHtml(s.os)}</span>
          <span class="ts-badge ${isRunning ? 'running' : ''}">${isRunning ? icon("ok", 11) + " " + t("ts_status_running") : t("ts_status_stopped")}</span>
        </div>
        ${data.version ? `<span class="ghint">v${escHtml(data.version.split('-')[0])}</span>` : ''}
      </div>
      <div class="ts-self-ips">${ipsHtml}</div>
      ${s.dns_name ? `
        <div class="ts-dns-text">
          <span>${icon("ext", 11)}</span>
          <span class="gcopy" data-copy="https://${escAttr(s.dns_name)}" title="${t("g_copy")}">${escHtml(s.dns_name)}</span>
        </div>` : ''}
    `;
  }

  // 2. Serve 代理服务
  const srvGrid = $("ts-serve-grid");
  const srvCount = $("ts-serve-count");
  const srvServices = data.serve?.services || [];
  if (srvCount) srvCount.textContent = `(${srvServices.length})`;
  if (srvGrid) {
    if (!srvServices.length) {
      srvGrid.innerHTML = `<div class="gempty" style="grid-column: 1/-1;">${t("a_none")}</div>`;
    } else {
      srvGrid.innerHTML = srvServices.map(srv => {
        return `
          <div class="ts-serve-card">
            <div class="ts-serve-info">
              <div class="ts-serve-path" title="${escAttr(srv.url)}">${escHtml(srv.path || "/")}</div>
              <div class="ts-serve-proxy">${t("ts_serve_proxy_to")} <code>${escHtml(srv.target)}</code> (${escHtml(srv.host_port || '')})</div>
            </div>
            <div class="ts-serve-btns">
              <a href="${escAttr(srv.url)}" target="_blank" rel="noopener noreferrer" class="btn-ts-mini">
                ${icon("ext", 11)} <span>${t("ts_open")}</span>
              </a>
              <button type="button" class="btn-ts-mini gcopy" data-copy="${escAttr(srv.url)}" title="${t("g_copy")}">
                ${icon("copy", 11)}
              </button>
            </div>
          </div>
        `;
      }).join("");
    }
  }

  // 3. 已连 Peers 设备列表
  const peersList = $("ts-peers-list");
  const peersCount = $("ts-peers-count");
  const peers = data.peers || [];
  if (peersCount) peersCount.textContent = `(${peers.length})`;
  if (peersList) {
    if (!peers.length) {
      peersList.innerHTML = `<div class="gempty">${t("a_none")}</div>`;
    } else {
      peersList.innerHTML = peers.map(p => {
        const ip = (p.ips && p.ips[0]) || "";
        const online = p.online;
        const direct = p.direct;

        let connBadge = "";
        if (direct && p.cur_addr) {
          connBadge = `<span class="ts-conn-pill direct">${icon("bolt", 10)} ${t("ts_direct")} · ${escHtml(p.cur_addr)}</span>`;
        } else if (p.relay) {
          connBadge = `<span class="ts-conn-pill relay">🌐 ${t("ts_relay")} (${escHtml(p.relay)})</span>`;
        } else if (online) {
          connBadge = `<span class="ts-conn-pill direct">${t("ts_online")}</span>`;
        } else {
          connBadge = `<span class="ts-conn-pill offline">${t("ts_offline")}</span>`;
        }

        const trafficText = (p.tx_bytes || p.rx_bytes) ?
          `↑ ${fmtBytes(p.tx_bytes)} · ↓ ${fmtBytes(p.rx_bytes)}` : "";

        return `
          <div class="ts-peer-card" data-peer-ip="${escAttr(ip)}" data-peer-host="${escAttr(p.hostname)}">
            <div class="ts-peer-header">
              <div class="ts-peer-name">
                <span>${escHtml(p.hostname)}</span>
                <span class="ts-os-badge">${escHtml(p.os)}</span>
              </div>
              <div>${connBadge}</div>
            </div>
            <div class="ts-peer-detail">
              <div class="ts-peer-ip">${escHtml(ip)}</div>
              ${trafficText ? `<div class="ts-peer-traffic">${trafficText}</div>` : ''}
            </div>
            <div class="ts-ping-res" role="status" hidden></div>
            ${BOOT.readonly ? '' : `<div class="ts-peer-actions">
              <button type="button" class="btn-ts-mini btn-peer-ping" data-peer="${escAttr(ip || p.hostname)}">
                ${icon("bolt", 11)} <span>${t("ts_ping")}</span>
              </button>

              <button type="button" class="btn-ts-mini gcopy" data-copy="${escAttr(ip)}" title="${t("ts_copy_ip")}">
                ${icon("copy", 11)} <span>${t("ts_copy_ip")}</span>
              </button>
              <button type="button" class="btn-ts-mini gcopy" data-copy="ssh ${escAttr(SERVICE_USER)}@${escAttr(ip)}" title="${t("ts_copy_ssh")}">
                ${icon("term", 11)} <span>${t("ts_copy_ssh")}</span>
              </button>
            </div>`}
          </div>
        `;
      }).join("");
      peersList.querySelectorAll(".ts-peer-card").forEach(card => {
        const peer = card.querySelector(".btn-peer-ping").dataset.peer;
        const result = tsMeasurements.get(peer);
        showPeerMeasurement(card.querySelector(".ts-ping-res"), result);
        card.querySelector(".btn-peer-ping").disabled = result?.pending === true;
      });
    }
  }
}

// --- Tailscale 事件委托 (Netcheck, Ping, Refresh) ---
document.addEventListener("click", async (e) => {
  // 刷新网络面板
  const refBtn = e.target.closest("#btn-ts-refresh");
  if (refBtn) {
    haptic(8);
    refBtn.disabled = true;
    try { await renderNetworkPage(true); } finally { setTimeout(() => refBtn.disabled = false, 800); }
    return;
  }

  // 运行 Netcheck 网络穿透诊断
  if (e.target.closest("#btn-ts-netcheck")) {
    const card = $("ts-netcheck-card");
    if (!card) return;
    card.hidden = false;
    if (BOOT.static) {
      card.innerHTML = `<div class="gempty">${icon("wait", 14)} ${t("static_ts_blocked")}</div>`;
      return;
    }
    card.innerHTML = `<div class="gempty">${icon("wait", 14)} ${t("ts_diag_loading")}</div>`;
    haptic(8);
    try {
      const r = await tlPost("/api/tailscale/netcheck", {});
      if (r && r.ok) {
        card.innerHTML = `
          <div class="ts-self-title" style="margin-bottom:8px;">
            <span>${icon("activity", 14)}</span> <span>${t("ts_diag_title")}</span>
          </div>
          <div class="ts-diag-grid">
            <div class="ts-diag-item">
              <div class="ts-diag-label">${t("ts_diag_udp")}</div>
              <div class="ts-diag-val ${r.udp ? 'ok' : 'warn'}">${r.udp ? t("ts_diag_ok") : t("ts_diag_limited")}</div>
            </div>
            <div class="ts-diag-item">
              <div class="ts-diag-label">IPv4 / IPv6</div>
              <div class="ts-diag-val ok">${r.ipv4 ? 'v4' : ''} ${r.ipv6 ? '· v6' : ''}</div>
            </div>
            <div class="ts-diag-item">
              <div class="ts-diag-label">${t("ts_diag_upnp")}</div>
              <div class="ts-diag-val ${r.upnp ? 'ok' : ''}">${r.upnp ? t("ts_diag_yes") : t("ts_diag_no")}</div>
            </div>
            <div class="ts-diag-item">
              <div class="ts-diag-label">${t("ts_diag_derp")}</div>
              <div class="ts-diag-val ok">Region ${r.preferred_derp || '-'} (${r.preferred_derp_latency_ms || '-'} ms)</div>
            </div>
          </div>
        `;
      } else {
        card.innerHTML = `<div class="gempty" style="color:var(--c-red);">${t("ts_diag_fail", { e: escHtml(r?.error || "Netcheck error") })}</div>`;
      }
    } catch (err) {
      card.innerHTML = `<div class="gempty" style="color:var(--c-red);">${t("ts_diag_fail", { e: escHtml(err.message) })}</div>`;
    }
    return;
  }

  // Peer 节点 Ping 测速
  const pingBtn = e.target.closest(".btn-peer-ping");
  if (pingBtn) {
    const peer = pingBtn.dataset.peer;
    const card = pingBtn.closest(".ts-peer-card");
    const resEl = card ? card.querySelector(".ts-ping-res") : null;
    if (BOOT.static || !peer || !resEl || tsMeasurements.get(peer)?.pending) return;
    pingBtn.disabled = true;
    const pending = { text: t("ts_pinging"), pending: true };
    tsMeasurements.set(peer, pending);
    showPeerMeasurement(resEl, pending);
    haptic(6);
    let result;
    try {
      const r = await tlPost("/api/tailscale/ping", { peer });
      if (r?.ok && Number.isFinite(r.rtt_ms)) {
        const mode = r.direct ? t("ts_direct") : t("ts_relay");
        result = { text: `${r.rtt_ms} ms · ${mode}`, at: r.measured_at };
      } else result = { text: t("ts_ping_timeout"), at: r?.measured_at, error: true };
    } catch (_) {
      result = { text: t("ts_ping_error"), error: true };
    }
    tsMeasurements.set(peer, result);
    const current = [...document.querySelectorAll(".btn-peer-ping")].find(button => button.dataset.peer === peer);
    if (current) {
      showPeerMeasurement(current.closest(".ts-peer-card").querySelector(".ts-ping-res"), result);
      current.disabled = false;
    }
    return;
  }
});

async function fetchTmuxData(force) {
  const now = Date.now();
  if (BOOT.static) return BOOT.tmuxData || { sessions: [], panes: [] };
  if (!force && tmuxHubCache.data && now - tmuxHubCache.t < 4000) return tmuxHubCache.data;
  try {
    const r = await fetch("/api/tmux", { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    tmuxHubCache = { t: now, data: d };
  } catch (err) {
    console.error("tmux refresh failed", err);
    tmuxHubCache = { t: 0, data: null };
  }
  return tmuxHubCache.data;
}

async function renderTmuxPage() {
  const tp = $("tmux-panel");
  if (!tp) return;
  const body = $("tmux-body");
  if (!body) return;

  const data = await fetchTmuxData();
  if (!data || !data.sessions) {
    body.innerHTML = `<div class="gempty">${escHtml(t("tmux_empty"))}</div>`;
    return;
  }

  const { sessions, summary } = data;

  // 1. 顶部汇总卡片
  const statsEl = $("tmux-stats");
  if (statsEl && summary) {
    const totalWins = sessions.reduce((acc, s) => acc + (s.windows_count || (s.windows ? s.windows.length : 1)), 0);
    statsEl.innerHTML = `
      <div class="tmux-stat-card">
        <div class="tmux-stat-val">${summary.total || sessions.length}</div>
        <div class="tmux-stat-lbl">${escHtml(t("tmux_total_sessions"))}</div>
      </div>
      <div class="tmux-stat-card">
        <div class="tmux-stat-val" style="color:#38bdf8;">${totalWins}</div>
        <div class="tmux-stat-lbl">${escHtml(t("tmux_total_windows"))}</div>
      </div>
      <div class="tmux-stat-card">
        <div class="tmux-stat-val" style="color:#a78bfa;">${summary.panes_total || 0}</div>
        <div class="tmux-stat-lbl">${escHtml(t("tmux_total_panes"))}</div>
      </div>
      <div class="tmux-stat-card">
        <div class="tmux-stat-val" style="color:#4ade80;">${summary.attached} <small>/ ${summary.detached}</small></div>
        <div class="tmux-stat-lbl">${escHtml(t("tmux_attached"))} / ${escHtml(t("tmux_detached"))}</div>
      </div>
      <div class="tmux-stat-card">
        <div class="tmux-stat-val" style="color:#fbbf24;">${summary.agents}</div>
        <div class="tmux-stat-lbl">${escHtml(t("tmux_agents"))}</div>
      </div>
    `;
  }

  // 2. 筛选条计数
  const nAll = $("n-tf-all"), nAgent = $("n-tf-agent"), nAtt = $("n-tf-attached"), nDet = $("n-tf-detached");
  if (nAll) nAll.textContent = `(${sessions.length})`;
  if (nAgent) nAgent.textContent = `(${sessions.filter(s => s.is_agent).length})`;
  if (nAtt) nAtt.textContent = `(${sessions.filter(s => s.attached).length})`;
  if (nDet) nDet.textContent = `(${sessions.filter(s => !s.attached).length})`;
  const nRes = $("n-tf-resumable"), nSt = $("n-tf-standalone");
  if (nRes) nRes.textContent = `(${sessions.filter(s => s.goal && s.goal.resume_cmd).length})`;
  if (nSt) nSt.textContent = `(${sessions.filter(s => !s.is_agent).length})`;

  // 3. 过滤 sessions
  const filtered = sessions.filter(s => {
    if (curTmuxFilter === "agent" && !s.is_agent) return false;
    if (curTmuxFilter === "resumable" && !(s.goal && s.goal.resume_cmd)) return false;
    if (curTmuxFilter === "standalone" && s.is_agent) return false;
    if (curTmuxFilter === "attached" && !s.attached) return false;
    if (curTmuxFilter === "detached" && s.attached) return false;
    return true;
  });

  if (!filtered.length) {
    body.innerHTML = `<div class="gempty">${escHtml(t("tmux_empty"))}</div>`;
    return;
  }

  // 4. 渲染会话卡片
  body.innerHTML = filtered.map(s => {
    const isAtt = s.attached;
    const isAgent = s.is_agent;
    const dotClass = isAtt ? "attached" : (isAgent ? "agent" : "detached");
    const attBadge = isAtt ?
      `<span class="tmux-badge tmux-badge-att">${escHtml(t("tmux_attached"))}</span>` :
      `<span class="tmux-badge tmux-badge-det">${escHtml(t("tmux_detached"))}</span>`;
    const agentBadge = isAgent ?
      `<span class="tmux-badge tmux-badge-agent">${icon("bot", 11)} ${escHtml(t("tmux_filter_agent"))}</span>` : "";

    let repoBadge = "";
    if (s.repo && s.repo !== "—") {
      const theme = getRepoTheme(s.repo);
      repoBadge = `<span class="tmux-badge tmux-badge-repo" style="background:${theme.color};">${escHtml(s.repo)}</span>`;
    }

    const wins = s.windows || [];
    let curWinIdx = tmuxActiveWins[s.name];
    if (curWinIdx === undefined) {
      const activeWin = wins.find(w => w.active) || wins[0];
      curWinIdx = activeWin ? activeWin.index : 1;
      tmuxActiveWins[s.name] = curWinIdx;
    }
    const curWin = wins.find(w => w.index === curWinIdx) || wins[0] || { panes: [] };

    const tabsHtml = wins.length > 0 ? `
      <div class="tmux-tabs-bar">
        ${wins.map(w => {
          const isSelected = w.index === curWinIdx;
          const star = w.active ? `<span class="tmux-tab-star" title="${t("tmux_active_win")}">*</span>` : "";
          return `<span class="tmux-tab-chip ${isSelected ? 'active' : ''}" data-sname="${escAttr(s.name)}" data-widx="${w.index}">
            ${w.index}: ${escHtml(w.name)}${star}
          </span>`;
        }).join("")}
      </div>` : "";

    const panes = curWin.panes || [];
    const activePane = panes.find(p => p.active) || panes[0] || {};

    const panesHtml = panes.map(p => {
      const pcmd = (p.command || "term").toLowerCase();
      return `
        <div class="tmux-pane-row">
          <div class="tmux-pane-left">
            <span class="tmux-cmd-badge ${escAttr(pcmd)}">${escHtml(p.command || '—')}</span>
            <span class="tmux-pane-title" title="${escAttr(p.title || '')}">${escHtml(p.title || '—')}</span>
          </div>
          <div class="tmux-pane-meta">
            <span>PID ${escHtml(p.pid || '—')}</span> · <span>${escHtml(p.size || '—')}</span>
          </div>
        </div>
      `;
    }).join("");

    const showTerm = tmuxShowTerm[s.name] !== false;
    const termLines = (activePane.preview || []).slice(-12);
    const termText = termLines.length ? termLines.join("\n") : t("tmux_no_output");
    const termHtml = showTerm ? `
      <div class="tmux-term-preview">
        <div class="tmux-term-topbar">
          <div class="tmux-term-dots"><span></span><span></span><span></span></div>
          <span>${escHtml(s.name)} : ${curWin.index}.${activePane.index || 1} · ${escHtml(activePane.command || '')}</span>
          <span>${escHtml(activePane.size || '')}</span>
        </div>
        <pre class="tmux-term-pre"><code>${escHtml(termText)}</code></pre>
      </div>
    ` : "";

    let goalBanner = "";
    if (s.goal) {
      const g = s.goal;
      goalBanner = `
        <div class="tmux-goal-banner">
          <div class="tmux-goal-banner-left">
            ${icon("target", 13)} <b>${escHtml(t("tmux_linked_goal"))}</b>
            <span class="tmux-goal-banner-obj">${escHtml(g.objective || g.label || g.gid)}</span>
          </div>
          ${!BOOT.readonly && g.resume_cmd ? `
            <div class="tmux-goal-banner-acts">
              <button class="btn-tmux-act g-resume-btn" data-resume-cmd="${escAttr(g.resume_cmd)}" title="${t("tmux_resume_bg_title")}">
                ${icon("play", 11)} <span>${escHtml(t("g_resume_run"))}</span>
              </button>
              <button class="btn-tmux-act gcopy" data-copy="${escAttr(g.resume_cmd)}" title="${escAttr(t("g_copy"))}">
                ${icon("copy", 11)} <span>${escHtml(t("g_copy"))}</span>
              </button>
            </div>
          ` : ""}
        </div>
      `;
    }

    const agoTxt = agoStr(s.activity_ago);

    return `
      <article class="tmux-session-card" data-sname="${escAttr(s.name)}">
        <div class="tmux-card-top">
          <div class="tmux-card-title-wrap">
            <span class="tmux-status-dot ${dotClass}" title="${isAtt ? 'Attached' : 'Detached'}"></span>
            <span class="tmux-sname">${escHtml(s.name)}</span>
            ${attBadge}
            ${agentBadge}
            ${repoBadge}
            <span class="tmux-badge tmux-badge-det">${s.windows_count} ${escHtml(t("tmux_total_windows"))}</span>
          </div>
          <div class="tmux-card-actions">
            ${BOOT.readonly ? '' : `<button class="btn-tmux-act btn-tmux-wake" data-sname="${escAttr(s.name)}" data-target="${escAttr(activePane.pane ? `${s.name}:${activePane.pane}` : s.name)}" title="${escAttr(t("tmux_wake_title"))}">
              ${icon("bolt", 12)} <span>${escHtml(t("tmux_wake"))}</span>
            </button>`}
            <button class="btn-tmux-act btn-tmux-fullscreen" data-sname="${escAttr(s.name)}" data-target="${escAttr(activePane.pane ? `${s.name}:${activePane.pane}` : s.name)}" title="${escAttr(t('tmux_fullscreen'))}">
              ${icon("expand", 12)} <span>${escHtml(t("tmux_fullscreen"))}</span>
            </button>
            <button class="btn-tmux-act btn-tmux-term-toggle ${showTerm ? 'active' : ''}" data-sname="${escAttr(s.name)}" title="${escAttr(t('tmux_term_toggle'))}">
              ${icon("term", 12)} <span>${escHtml(showTerm ? t("tmux_term_hide") : t("tmux_term_toggle"))}</span>
            </button>
            ${BOOT.readonly ? '' : `<button class="btn-tmux-act btn-tmux-copy-attach gcopy" data-copy="${escAttr(s.attach_cmd)}" title="${escAttr(t('tmux_copy_attach'))}">
              ${icon("copy", 12)} <span>attach</span>
            </button>
            <button class="btn-tmux-act btn-tmux-kill danger" data-sname="${escAttr(s.name)}" title="${escAttr(t('tmux_kill_session'))}">
              ${icon("close", 12)} <span>${escHtml(t("tmux_kill"))}</span>
            </button>`}
          </div>
        </div>
        <div class="tmux-meta-bar">
          <span class="tmux-meta-item">${icon("clock", 12)} <span>${escHtml(s.created_str)} (${agoTxt})</span></span>
          <span class="tmux-meta-item">${icon("folder", 12)} <code>${escHtml(s.main_cwd)}</code></span>
        </div>
        ${tabsHtml}
        ${panesHtml}
        ${termHtml}
        ${goalBanner}
      </article>
    `;
  }).join("");
}

// 全屏沉浸式终端控制器
async function openTmuxSheet(sname, target) {
  const sheet = $("tmux-term-sheet");
  if (!sheet) return;

  // 优先用已有缓存立即开窗(内容本身由 capture 接口拉取), 无缓存才阻塞请求, 避免并发扫描卡顿
  const data = (tmuxHubCache.data && tmuxHubCache.data.sessions) ? tmuxHubCache.data : await fetchTmuxData();
  const session = (data && data.sessions) ? data.sessions.find(s => s.name === sname) : null;
  const initialTarget = target || (session ? `${session.name}:${session.windows?.[0]?.index || 1}` : sname);

  curTmuxSheet.sname = sname;
  curTmuxSheet.target = initialTarget;
  curTmuxSheet.userScrolledUp = false;

  const titleEl = $("tmux-sheet-title");
  const subEl = $("tmux-sheet-sub");
  const dotEl = $("tmux-sheet-dot");
  const badgeEl = $("tmux-sheet-pane-badge");
  const tabsEl = $("tmux-sheet-tabs");
  const linesSel = $("tmux-sheet-lines");

  if (titleEl) titleEl.textContent = sname;
  if (subEl && session) subEl.textContent = `${session.main_cwd || ''} · ${session.main_command || ''}`;
  if (dotEl) {
    dotEl.className = "tmux-status-dot " + (session?.attached ? "attached" : (session?.is_agent ? "agent" : "detached"));
  }
  if (badgeEl) badgeEl.textContent = initialTarget;
  if (linesSel) { linesSel.value = String(curTmuxSheet.lines || 300); svcSelectSync(linesSel); }

  // 渲染多窗口快速切换 Tabs
  if (tabsEl && session && session.windows && session.windows.length > 0) {
    tabsEl.innerHTML = session.windows.map(w => {
      const wTarget = `${session.name}:${w.index}`;
      const isActive = curTmuxSheet.target.startsWith(wTarget) || (curTmuxSheet.target === session.name && w.index === 1);
      return `<span class="tmux-sheet-tab ${isActive ? 'active' : ''}" data-target="${escAttr(wTarget)}">
        ${icon("term", 11)} <span>${w.index}: ${escHtml(w.name || 'win')}</span>
      </span>`;
    }).join("");
  } else if (tabsEl) {
    tabsEl.innerHTML = "";
  }

  sheet.hidden = false;
  sheet.classList.add("opening");
  document.documentElement.classList.add("traj-noscroll");

  // 初始拉取并启动轮询
  await refreshTmuxSheetOutput();
  startTmuxSheetLive();
}

function closeTmuxSheet() {
  const sheet = $("tmux-term-sheet");
  if (!sheet) return;
  sheet.hidden = true;
  document.documentElement.classList.remove("traj-noscroll");
  stopTmuxSheetLive();
}

async function refreshTmuxSheetOutput() {
  if (!curTmuxSheet.target) return;
  const pre = $("tmux-fullscreen-pre");
  if (!pre) return;
  const codeEl = pre.querySelector("code");

  const res = await fetchTmuxPaneCapture(curTmuxSheet.target, curTmuxSheet.lines);
  if (!res || !res.ok) {
    if (codeEl) codeEl.innerHTML = `<span style="color:#f87171;">${escHtml(res?.msg || "Failed to capture terminal")}</span>`;
    return;
  }

  const html = parseAnsiToHtml(res.raw || "");
  if (codeEl) codeEl.innerHTML = html || `<span style="color:#6e7681;">(no output)</span>`;

  const body = $("tmux-sheet-body");
  if (body && !curTmuxSheet.userScrolledUp) {
    body.scrollTop = body.scrollHeight;
  }
}

function startTmuxSheetLive() {
  stopTmuxSheetLive();
  if (BOOT.readonly || !curTmuxSheet.live) return;
  curTmuxSheet.timer = setInterval(async () => {
    const sheet = $("tmux-term-sheet");
    if (!sheet || sheet.hidden || document.hidden) return;
    await refreshTmuxSheetOutput();
  }, 2500);
}

function stopTmuxSheetLive() {
  if (curTmuxSheet.timer) {
    clearInterval(curTmuxSheet.timer);
    curTmuxSheet.timer = null;
  }
}

// Tmux Hub 事件监听绑定 (一处绑定)
(function initTmuxPageEvents() {
  const tp = $("tmux-panel");
  if (!tp) return;

  const filterWrap = $("tmux-filters");
  if (filterWrap) {
    filterWrap.addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip || !chip.dataset.tf) return;
      filterWrap.querySelectorAll(".chip").forEach(c => c.classList.remove("active"));
      chip.classList.add("active");
      curTmuxFilter = chip.dataset.tf;
      renderTmuxPage();
    });
  }

  tp.addEventListener("click", (e) => {
    const fsBtn = e.target.closest(".btn-tmux-fullscreen");
    if (fsBtn && fsBtn.dataset.sname) {
      openTmuxSheet(fsBtn.dataset.sname, fsBtn.dataset.target);
      return;
    }

    const tabChip = e.target.closest(".tmux-tab-chip");
    if (tabChip && tabChip.dataset.sname && tabChip.dataset.widx) {
      tmuxActiveWins[tabChip.dataset.sname] = parseInt(tabChip.dataset.widx, 10);
      renderTmuxPage();
      return;
    }

    const termBtn = e.target.closest(".btn-tmux-term-toggle");
    if (termBtn && termBtn.dataset.sname) {
      const sname = termBtn.dataset.sname;
      tmuxShowTerm[sname] = tmuxShowTerm[sname] === false ? true : false;
      renderTmuxPage();
      return;
    }

    const copyBtn = e.target.closest(".btn-tmux-copy-attach");
    if (copyBtn && copyBtn.dataset.copy) {
      const cmd = copyBtn.dataset.copy;
      copyText(cmd, copyBtn);
      uiNotice(t("tmux_copied", { cmd }));
      return;
    }

    const killBtn = e.target.closest(".btn-tmux-kill");
    if (killBtn && killBtn.dataset.sname) {
      const sname = killBtn.dataset.sname;
      uiConfirm(t("tmux_kill_confirm", { sname })).then(async ok => {
        if (!ok) return;
        try {
          const r = await apiPost("/api/tmux/kill", { session: sname });
          const res = await r.json();
          if (res.ok) {
            uiNotice(t("tmux_killed") || "Session terminated");
            await fetchTmuxData(true);
            renderTmuxPage();
          } else {
            uiNotice(res.msg || "Kill failed");
          }
        } catch (err) {
          uiNotice("Error: " + err.message);
        }
      });
      return;
    }
  });

  // 绑定 Tmux 全屏终端交互
  const sheet = $("tmux-term-sheet");
  if (sheet) {
    const backBtn = $("tmux-sheet-back");
    if (backBtn) backBtn.addEventListener("click", closeTmuxSheet);

    const sheetKillBtn = $("btn-tmux-sheet-kill");
    if (sheetKillBtn) {
      sheetKillBtn.addEventListener("click", () => {
        if (!curTmuxSheet.sname) return;
        const sname = curTmuxSheet.sname;
        uiConfirm(t("tmux_kill_confirm", { sname })).then(async ok => {
          if (!ok) return;
          try {
            const r = await apiPost("/api/tmux/kill", { session: sname });
            const res = await r.json();
            if (res.ok) {
              closeTmuxSheet();
              uiNotice(t("tmux_killed") || "Session terminated");
              await fetchTmuxData(true);
              renderTmuxPage();
            } else {
              uiNotice(res.msg || "Kill failed");
            }
          } catch (err) {
            uiNotice("Error: " + err.message);
          }
        });
      });
    }

    const liveBtn = $("btn-tmux-sheet-live");
    if (liveBtn) {
      liveBtn.addEventListener("click", () => {
        curTmuxSheet.live = !curTmuxSheet.live;
        const dot = liveBtn.querySelector(".tmux-live-dot");
        const txt = $("tmux-live-text");
        if (curTmuxSheet.live) {
          liveBtn.classList.remove("active");
          if (dot) dot.classList.add("on");
          if (txt) txt.textContent = t("tmux_live_on");
          startTmuxSheetLive();
          refreshTmuxSheetOutput();
        } else {
          liveBtn.classList.add("active");
          if (dot) dot.classList.remove("on");
          if (txt) txt.textContent = t("tmux_live_off");
          stopTmuxSheetLive();
        }
      });
    }

    const copyBtn = $("btn-tmux-sheet-copy");
    if (copyBtn) {
      copyBtn.addEventListener("click", () => {
        const pre = $("tmux-fullscreen-pre");
        if (pre) {
          copyText(pre.innerText || "", copyBtn);
          uiNotice(t("tmux_output_copied"));
        }
      });
    }

    const linesSel = $("tmux-sheet-lines");
    if (linesSel) {
      svcSelect(linesSel, true);
      linesSel.addEventListener("change", (e) => {
        curTmuxSheet.lines = parseInt(e.target.value, 10) || 300;
        refreshTmuxSheetOutput();
      });
    }

    const tabsEl = $("tmux-sheet-tabs");
    if (tabsEl) {
      tabsEl.addEventListener("click", (e) => {
        const tab = e.target.closest(".tmux-sheet-tab");
        if (!tab || !tab.dataset.target) return;
        tabsEl.querySelectorAll(".tmux-sheet-tab").forEach(t => t.classList.remove("active"));
        tab.classList.add("active");
        curTmuxSheet.target = tab.dataset.target;
        const badgeEl = $("tmux-sheet-pane-badge");
        if (badgeEl) badgeEl.textContent = curTmuxSheet.target;
        refreshTmuxSheetOutput();
      });
    }

    const bodyEl = $("tmux-sheet-body");
    const scrollBtn = $("btn-tmux-sheet-scroll");
    if (bodyEl) {
      bodyEl.addEventListener("scroll", () => {
        const isNearBottom = (bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight) < 60;
        curTmuxSheet.userScrolledUp = !isNearBottom;
        if (scrollBtn) {
          scrollBtn.hidden = isNearBottom;
        }
      });
    }

    if (scrollBtn && bodyEl) {
      scrollBtn.addEventListener("click", () => {
        bodyEl.scrollTop = bodyEl.scrollHeight;
        curTmuxSheet.userScrolledUp = false;
        scrollBtn.hidden = true;
      });
    }

    // 交互式终端输入与快速按键
    const termInput = $("tmux-term-input");
    const termSendBtn = $("btn-tmux-term-send");
    const sendTermInput = async () => {
      if (!termInput || !curTmuxSheet.target) return;
      const text = termInput.value;
      if (!text && text !== "") return;
      try {
        const r = await apiPost("/api/tmux/send", { target: curTmuxSheet.target, text, enter: true });
        if (!r.ok) return;
        if (termInput.value === text) termInput.value = "";
        await refreshTmuxSheetOutput();
      } catch (err) {
        console.error("send error:", err);
      }
    };

    if (termInput) {
      termInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          sendTermInput();
        }
      });
    }
    if (termSendBtn) {
      termSendBtn.addEventListener("click", sendTermInput);
    }

    const sheetBar = $("tmux-sheet-bar");
    if (sheetBar) {
      sheetBar.addEventListener("click", async (e) => {
        const keyBtn = e.target.closest(".btn-term-key");
        if (!keyBtn || !curTmuxSheet.target) return;
        const key = keyBtn.dataset.key;
        const cmd = keyBtn.dataset.cmd;
        try {
          if (!key && !cmd) return;
          const r = await apiPost("/api/tmux/send", key
            ? { target: curTmuxSheet.target, key }
            : { target: curTmuxSheet.target, text: cmd, enter: true });
          if (!r.ok) return;
          await refreshTmuxSheetOutput();
        } catch (err) {
          console.error("key send error:", err);
        }
      });
    }

    // ESC 关闭
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !sheet.hidden) {
        closeTmuxSheet();
      }
    });
  }


})();

// --- 日志页: 全局事件时间线(筛选 chips + 同goal循环折叠 + 详情默认折叠) ---
const logFilter = { st: "all", src: "all", hrs: 24 };
function filterEvents(evs) {
  const now = Date.now() / 1000;
  return (evs || []).filter(e => {
    if (isStaticPublishCommit(e)) return false;
    if (logFilter.hrs && e.ts < now - logFilter.hrs * 3600) return false;
    if (logFilter.src === "commit") { if (e.kind !== "commit") return false; }
    else if (logFilter.src !== "all" && e.src !== logFilter.src) return false;
    if (logFilter.st !== "all" && (EV_META[e.kind] || EV_META.other).grp !== logFilter.st) return false;
    return true;
  });
}
function lvHead(e, extra) {
  const m = EV_META[e.kind] || EV_META.other;
  return `<div class="lv-line1"><span class="lv-ico">${icon(m.ico, 14)}</span>` +
    `<span class="lv-kind">${escHtml(t(m.key))}</span>` +
    `<span class="rc-name">${escHtml(e.name)}</span>${extra || ""}` +
    `<span class="lv-ago">${escHtml(agoFromTs(e.ts))}</span></div>`;
}
function evSummary(e) { return e.src === "done" ? String(e.text).split("/").pop() : e.text; }
async function renderLogTimeline() {
  const body = $("logbody");
  if (!body) return;
  body.innerHTML = `<div class="gempty">${t("a_loading")}</div>`;
  const d = await fetchGoalsData();
  const evs = filterEvents(d && d.events);
  if (!evs.length) { body.innerHTML = esHtml("clock", t("ev_empty")); return; }
  // 同 goal 同类事件连续 >=3 条 → 折叠「循环 ×N」(019feb87 类刷屏降噪)
  const groups = [];
  evs.forEach(e => {
    const key = e.gid + "|" + e.kind;
    const g = groups[groups.length - 1];
    if (g && g.key === key) g.items.push(e);
    else groups.push({ key, items: [e] });
  });
  let html = "";
  groups.forEach(g => {
    const head = g.items[0];
    if (g.items.length >= 3) {
      html += `<div class="lv lv-${(EV_META[head.kind] || EV_META.other).grp}">${lvHead(head, `<span class="lv-loop">${t("ev_loop", { n: g.items.length })}</span>`)}` +
        `<div class="lv-line2">${escHtml(evSummary(head))}</div>` +
        `<span class="lv-fold" role="button" tabindex="0">${t("g_detail")}</span>` +
        `<div class="lv-meta">${g.items.map(x => escHtml(x.time + " · " + x.gid + " · " + x.text)).join("<br>")}</div>` +
        `<div class="lv-children">${g.items.slice(0, 12).map(x =>
          lvHead(x) + `<div class="lv-line2">${escHtml(evSummary(x))}</div>`).join("")}` +
        `${g.items.length > 12 ? `<div class="lv-more">… ${g.items.length - 12}</div>` : ""}</div></div>`;
    } else {
      html += g.items.map(e => `<div class="lv lv-${(EV_META[e.kind] || EV_META.other).grp}">${lvHead(e)}` +
        `<div class="lv-line2">${escHtml(evSummary(e))}</div>` +
        `<span class="lv-fold" role="button" tabindex="0">${t("g_detail")}</span>` +
        `<div class="lv-meta">${escHtml(e.time)} · ${escHtml(e.gid)} · ${escHtml(e.src)}<br>${escHtml(e.text)}</div></div>`).join("");
    }
  });
  body.innerHTML = html;
}
// 日志条目点按: 展开/收起折叠详情(PID/文件名/原始文本默认折叠)
document.addEventListener("click", (e) => {
  const lv = e.target.closest("#logbody .lv");
  if (lv) lv.classList.toggle("open");
});
// 日志筛选 chips: 状态 / 来源 / 时间(默认 24h)
document.querySelectorAll("#log-filters .chip").forEach(c => c.addEventListener("click", () => {
  const attr = c.dataset.lf !== undefined ? "lf" : c.dataset.ls !== undefined ? "ls" : "lt";
  if (attr === "lf") logFilter.st = c.dataset.lf;
  else if (attr === "ls") logFilter.src = c.dataset.ls;
  else logFilter.hrs = +c.dataset.lt;
  document.querySelectorAll(`#log-filters .chip[data-${attr}]`).forEach(x =>
    x.classList.toggle("active", x === c));
  haptic(6);
  renderLogTimeline();
}));

// --- 原生 App 级移动端下拉刷新控制器 (Pull-to-Refresh Controller) ---
const ptrController = (function setupPullToRefresh() {
  const touchCapable = ("ontouchstart" in window) || navigator.maxTouchPoints > 0;
  const indicator = $("ptr-indicator");
  const ring = indicator ? indicator.querySelector(".ptr-ring circle") : null;
  const core = indicator ? indicator.querySelector(".ptr-core") : null;
  const main = document.querySelector("main");

  if (!indicator || !ring || !core) return null;

  const CIRC = 2 * Math.PI * 16.5; // ~103.67
  const THRESHOLD = 56;
  const MAX_PULL = 78;
  const HOLD_Y = 46;

  // 状态机常量: 0=空闲, 1=判定死区, 2=下拉中, 3=刷新中
  const STATE_IDLE = 0;
  const STATE_PENDING = 1;
  const STATE_PULLING = 2;
  const STATE_REFRESHING = 3;

  let state = STATE_IDLE;
  let startX = 0, startY = 0;
  let pull = 0, rawDistance = 0;
  let hasHaptic = false;
  let resetTimer = null;

  const isAtTop = () => {
    const mainTop = main ? main.scrollTop : 0;
    return mainTop <= 0 && (window.scrollY || document.documentElement.scrollTop || 0) <= 0;
  };

  const isInteractiveTarget = (el) => {
    if (!el || !el.closest) return false;
    return !!el.closest("input, textarea, select, [contenteditable='true'], .ui-modal, .lightbox, pre, code");
  };

  const hasScrollableUpwardAncestor = (el) => {
    let cur = el;
    while (cur && cur !== main && cur !== document.body && cur !== document.documentElement) {
      if (cur.scrollTop > 0) {
        const style = window.getComputedStyle(cur);
        const oy = style.overflowY;
        if (oy === "auto" || oy === "scroll") return true;
      }
      cur = cur.parentElement;
    }
    return false;
  };

  const applyVisuals = (pullY) => {
    pull = pullY;
    const scale = Math.min(1, 0.72 + (pull / MAX_PULL) * 0.28);
    indicator.style.transform = `translate3d(-50%, ${pull}px, 0) scale(${scale})`;
    indicator.classList.toggle("on", pull > 4);

    const isReady = pull >= THRESHOLD;
    indicator.classList.toggle("ready", isReady);

    if (isReady && !hasHaptic) {
      haptic(10);
      hasHaptic = true;
    } else if (!isReady && hasHaptic) {
      hasHaptic = false;
    }

    const prog = Math.min(1, pull / THRESHOLD);
    ring.style.strokeDashoffset = String(CIRC * (1 - prog));
    core.style.transform = `rotate(${prog * 180}deg)`;
  };

  const resetVisuals = (immediate = false) => {
    clearTimeout(resetTimer);
    pull = 0;
    rawDistance = 0;
    hasHaptic = false;
    indicator.classList.remove("on", "pulling", "ready", "loading");

    if (immediate) {
      indicator.style.transition = "none";
      indicator.style.transform = "";
      ring.style.strokeDashoffset = String(CIRC);
      core.style.transform = "";
      state = STATE_IDLE;
    } else {
      indicator.style.transition = "transform .28s cubic-bezier(0.2, 0, 0, 1), opacity .2s ease";
      indicator.style.transform = "translate3d(-50%, -46px, 0) scale(0.72)";
      resetTimer = setTimeout(() => {
        indicator.style.transition = "";
        indicator.style.transform = "";
        ring.style.strokeDashoffset = String(CIRC);
        core.style.transform = "";
        state = STATE_IDLE;
      }, 300);
    }
  };

  const onTouchStart = (e) => {
    // 仅在触屏支持且视口为移动端时启用；桌面端完全放行
    if (!touchCapable || !isMobile()) return;
    if (state === STATE_REFRESHING || e.touches.length !== 1) return;
    if (!isAtTop() || isInteractiveTarget(e.target) || hasScrollableUpwardAncestor(e.target)) return;

    clearTimeout(resetTimer);
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    state = STATE_PENDING;
    hasHaptic = false;
  };

  const onTouchMove = (e) => {
    if (state !== STATE_PENDING && state !== STATE_PULLING) return;
    if (e.touches.length !== 1 || !isAtTop()) {
      resetVisuals(true);
      return;
    }

    const curX = e.touches[0].clientX;
    const curY = e.touches[0].clientY;
    const dx = curX - startX;
    const dy = curY - startY;

    if (state === STATE_PENDING) {
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);
      // 判定死区：微小位移不干预
      if (absX < 7 && absY < 7) return;

      // 明确垂直向下判定为下拉刷新；否则放行给横向切卡或原生滚动
      if (dy > 0 && dy > absX * 1.25) {
        state = STATE_PULLING;
        indicator.classList.add("pulling", "on");
      } else {
        state = STATE_IDLE;
        resetVisuals(true);
        return;
      }
    }

    if (state === STATE_PULLING) {
      if (e.cancelable) e.preventDefault();
      rawDistance = Math.max(0, dy - 7);
      // 真实对数阻尼公式
      const pullY = Math.min(MAX_PULL, Math.pow(rawDistance, 0.82) * 1.55);
      applyVisuals(pullY);
    }
  };

  const onTouchEnd = async () => {
    if (state !== STATE_PULLING) {
      if (state === STATE_PENDING) resetVisuals(true);
      return;
    }

    if (pull < THRESHOLD) {
      resetVisuals(false);
      return;
    }

    // 触发刷新
    state = STATE_REFRESHING;
    indicator.classList.remove("pulling", "ready");
    indicator.classList.add("loading");
    indicator.style.transition = "transform .28s cubic-bezier(0.2, 0, 0, 1)";
    indicator.style.transform = `translate3d(-50%, ${HOLD_Y}px, 0) scale(1)`;

    try {
      await triggerSharedRefresh({ isPull: true });
    } catch (_) {
    } finally {
      haptic(12);
      resetVisuals(false);
    }
  };

  const onTouchCancel = () => {
    if (state !== STATE_REFRESHING) {
      resetVisuals(false);
    }
  };

  document.addEventListener("touchstart", onTouchStart, { passive: true });
  document.addEventListener("touchmove", onTouchMove, { passive: false });
  document.addEventListener("touchend", onTouchEnd, { passive: true });
  document.addEventListener("touchcancel", onTouchCancel, { passive: true });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && state !== STATE_REFRESHING) resetVisuals(true);
  });

  return {
    getState: () => state,
    reset: resetVisuals,
    isAtTop,
  };
})();

document.querySelectorAll("#filters .chip").forEach(c =>
  c.addEventListener("click", () => { svcView.tab = "svc"; filter = c.dataset.f; applyFilter(); saveDashboardRoute('svc'); }));
document.querySelectorAll(".tcol").forEach(b =>
  b.addEventListener("click", () => {
    $("svc").dataset.col = b.dataset.col;
    document.querySelectorAll(".tcol").forEach(x =>
      x.classList.toggle("active", x === b));
  }));
// 刷新控件(topbar 圆钮): 点击=立即刷新, 长按(500ms)=锁定/解锁自动刷新
let refreshHoldTimer = null, refreshHoldDone = false;
function refreshBtns() { return [$("refresh")].filter(Boolean); }
function setAutoLocked(v) {
  autoLocked = v;
  refreshBtns().forEach(b => { b.classList.toggle("locked", v); b.setAttribute("aria-pressed", v); });
}
function bindRefreshCtl(btn) {
  btn.addEventListener("click", () => {
    if (refreshHoldDone) return;
    haptic(8);
    triggerSharedRefresh({ isPull: false });
  });
  ["pointerdown", "touchstart"].forEach(ev => btn.addEventListener(ev, () => {
    refreshHoldDone = false;
    clearTimeout(refreshHoldTimer);
    refreshHoldTimer = setTimeout(() => {
      refreshHoldDone = true;
      setAutoLocked(!autoLocked);
      haptic(15);
      themeToast(t(autoLocked ? "locked_toast" : "unlocked_toast"));
    }, 500);
  }, { passive: true }));
  ["pointerup", "pointercancel", "touchend", "touchcancel", "pointerleave"].forEach(ev =>
    btn.addEventListener(ev, () => clearTimeout(refreshHoldTimer), { passive: true }));
}
refreshBtns().forEach(bindRefreshCtl);
// 全局彻底停用浮动刷新圆钮
(function setupFab() {
  const fab = $("fab-refresh");
  if (fab) fab.hidden = true;
})();
// 全局键盘委托: 所有 span[role=button] 控件支持 Enter/Space 触发
document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const el = e.target.closest('[role="button"]');
  if (!el) return;
  e.preventDefault();
  el.click();
});

/* ================================================================
   移动 App 层(仅触摸设备): 底栏 / 列表手势 / 双击 /
   捏合图表 / 触觉反馈 / 轮询暂停。横向滑动不做切页, 交给原生滚动。
   桌面端不注册任何触摸事件,行为零变化。 */
const TOUCH = ("ontouchstart" in window) || navigator.maxTouchPoints > 0;
const mqMobile = window.matchMedia("(max-width: 768px)");
const isMobile = () => mqMobile.matches;
const mobileTabs = [0, 1, 2, 3, 4];
if (BOOT.static) {
  document.documentElement.classList.add('app-static');
  const extensionsTab = document.querySelector('#tabbar [data-p="4"]');
  extensionsTab?.setAttribute('aria-label', t('tab_workbench'));
  const label = extensionsTab?.querySelector('.tlabel');
  if (label) label.textContent = t('tab_workbench');
}
const haptic = (ms) => {
  try {
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
    navigator.vibrate && navigator.vibrate(ms);
  } catch (e) {}
};
// 移动端把各分区装进 5 个 .pg 页容器; 桌面端恢复原始 DOM 顺序(display:contents 布局)。
// 记住初始顺序, 窗口跨过 768px 断点时来回重组不丢内容。
const PAGE_GROUPS = [
  ["#hp-workbench", "#toolchips"],
  ["#activity-page"],
  ["#agents-page"],
  ["#usage-page"],
  ["#workbench-page"],
];
const mobileScroll = new Map();
let pagesHomeOrder = null, pgWrappers = null, trackEl = null, headerHome = null;
function placeHeader(mobile) {
  // 移动端: header 移入 main 顶部 → 随内容滚出视口(不固定); 桌面: 放回 body 原位(同为静态, 随文档滚动)。
  // 移动方向只在断点切换时执行一次, 载入时即按当前视口就位。
  const hdr = document.querySelector("header"), main = document.querySelector("main");
  if (!hdr || !main) return;
  if (mobile && hdr.parentElement !== main) {
    if (!headerHome) headerHome = { parent: hdr.parentElement, next: hdr.nextElementSibling };
    main.insertBefore(hdr, main.firstChild);
  } else if (!mobile && headerHome && hdr.parentElement !== headerHome.parent) {
    headerHome.parent.insertBefore(hdr, headerHome.next);
  }
}
function regroupPages() {
  placeHeader(mqMobile.matches);
  if (!mqMobile.matches) {
    if (trackEl && pagesHomeOrder) { // 桌面: 按原顺序放回 #pages, 撤掉轨道
      const more = $('mobile-public-more');
      if (more) more.hidden = true;
      pagesHomeOrder.forEach(el => pages.appendChild(el));
      if (trackEl) { trackEl.remove(); trackEl = null; }
      pgWrappers = null;
      watchPageHeights();   // P0-1: 桌面撤轨道, 解除高度观察
    }
    return;
  }
  if (trackEl) return; // 已分组
  pagesHomeOrder = [...pages.children];
  trackEl = document.createElement("div");
  trackEl.id = "track";
  pgWrappers = PAGE_GROUPS.map((sels, i) => {
    const w = document.createElement("div");
    w.className = "pg";
    w.dataset.p = i;
    sels.forEach(s => { const el = document.querySelector(s); if (el) w.appendChild(el); });
    trackEl.appendChild(w);
    return w;
  });
  pages.appendChild(trackEl);
  // homeOrder 里可能残留未入组的元素(如 toolchips 为空串被后端去掉), 追加回第 1 页防丢
  pagesHomeOrder.forEach(el => { if (!el.isConnected) pgWrappers[0].appendChild(el); });
  // 每页高度跟随自身内容; 轨道高=当前页(scrollHeight 含每页自己的 padding-bottom 预留)
  pgWrappers.forEach(w => { w.style.height = "auto"; });
  applyPagesX(false);
  watchPageHeights();   // P0-1: 内容尺寸变化自动重测
}
mqMobile.addEventListener("change", () => {
  regroupPages(); drawChart();
  // 桌面分类过滤与移动分页互斥: 切到移动清 .cat-off(分页自身就按页隔离内容)
  if (mqMobile.matches) {
    document.querySelectorAll(".cat-off").forEach(el => el.classList.remove("cat-off"));
    const currentIndex = CATS.findIndex(x => x[0] === curCat);
    setPage(currentIndex >= 0 ? currentIndex : page, { route: false, force: true });
  } else setCat(CATS[page]?.[0] || curCat, false);   // 切回桌面: 恢复选中分类的过滤
  applyThemeMeta();
});
// --- 分页(概览/活动/Tmux/Agent/服务) ---
const pages = $("pages");
const N_PAGES = PAGE_GROUPS.length;
const PAGE_W = 100 / N_PAGES;   // 轨道宽 500%, 每页位移 = 轨道的 1/5
var page = 0;   // var: 挂到 window, 便于外部调试/测试读取
function applyPagesX(withTransition) {
  const tr = trackEl; // 移动端才有轨道
  if (!tr) return;
  // 轨道宽 500%: 每页位移 = 轨道的 1/5
  tr.style.transform = `translate3d(${-page * PAGE_W}%,0,0)`;
  // 每页各自高度: 轨道高度跟随当前页内容(flex 容器默认拉伸到最高页 = 高页拖矮页)
  const cur = tr.children[page];
  // P0-1: rect 含 .pg padding-bottom(底栏预留)且无取整截断, 比 scrollHeight 精确
  if (cur) {
    const height = Math.ceil(cur.getBoundingClientRect().height) + 'px';
    if (tr.style.height !== height) tr.style.height = height;
  }
  if (!withTransition) requestAnimationFrame(() => tr.classList.remove("stick"));
}

// --- P0-1: 轨道高度重测 ---
// 当前页内容异步变化(骨架→数据/折叠展开/图片字体加载)都会改变 .pg 高度;
// ResizeObserver 盯住每页包裹容器, 一变就按当前页重设 #track 高度,
// 否则 #pages(overflow:hidden) 按旧高度裁掉底部内容(被悬浮底栏遮挡的根因)。
function remeasureTrack() { if (trackEl) applyPagesX(false); }
let trackRO = null;
function watchPageHeights() {
  if (trackRO) { trackRO.disconnect(); trackRO = null; }
  if (!trackEl || !pgWrappers || !("ResizeObserver" in window)) return;
  trackRO = new ResizeObserver(() => requestAnimationFrame(remeasureTrack));
  pgWrappers.forEach(w => trackRO.observe(w));
}
// 字体加载完成与整页资源 load 后各补测一次(RO 兜底其余异步时机)
if (document.fonts && document.fonts.ready) document.fonts.ready.then(remeasureTrack);
window.addEventListener("load", remeasureTrack);
function syncTabbarLiquid() {
  const bar = $('tabbar'), indicator = $('tabbar-liquid'), active = bar?.querySelector('.tab[aria-current="page"]');
  if (!bar || !indicator || !active) return;
  const bounds = bar.getBoundingClientRect(), tab = active.getBoundingClientRect();
  indicator.style.width = `${tab.width}px`;
  indicator.style.height = `${tab.height}px`;
  indicator.style.transform = `translate3d(${tab.left - bounds.left - bar.clientLeft}px,${tab.top - bounds.top - bar.clientTop}px,0)`;
}
window.addEventListener('resize', () => requestAnimationFrame(syncTabbarLiquid), {passive:true});
window.visualViewport?.addEventListener('resize', () => requestAnimationFrame(syncTabbarLiquid), {passive:true});
function setPage(i, opts = {}) {
  if (!mobileTabs.includes(i)) i = 0;
  const previous = page;
  const changed = i !== previous || opts.first || opts.force;
  const scroller = document.querySelector('main');
  if (i !== previous && !opts.first) mobileScroll.set(previous, scroller.scrollTop);
  if (i !== previous && !opts.first) haptic(8);
  page = i;
  curCat = CATS[i][0];
  if (opts.route !== false) saveDashboardRoute(curCat);
  syncConnbarVisibility();
  const title = $('mobile-page-title');
  if (title) title.textContent = t(CATS[i][1]);
  document.documentElement.dataset.mobilePage = curCat;
  pgWrappers?.forEach((wrapper, index) => { wrapper.inert = index !== i; });
  document.querySelectorAll('#tabbar .tab').forEach(button => {
    const active = Number(button.dataset.p) === i;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  requestAnimationFrame(syncTabbarLiquid);
  if (changed) activatePage(i);
  applyPagesX(true);
  if (i !== previous) scroller.scrollTop = opts.restoreScroll ? (mobileScroll.get(i) ?? 0) : 0;
  schedulePublicGithub();
}
function activatePage(i) {
  if (i === 0) { requestAnimationFrame(drawChart); refreshHomeUsage(); refreshGithubHeatmap(); }
  if (i === 1) { const ap = $("activity-page"); if (ap) ap.hidden = false; renderActivityPage(); }
  if (i === 2) {
    const ap = $("agents-page");
    if (ap) ap.hidden = false;
    initAgentsPage();
  }
  if (i === 3) initUsagePage();
  if (i === 4) { const wp = $('workbench-page'); if (wp) wp.hidden = false; renderWorkbench(); loadWorkbench(); }
}
$('tabbar')?.addEventListener('click', event => {
  const button = event.target.closest('.tab');
  if (!button) return;
  const bar = $('tabbar');
  if (bar?.classList.contains('tabbar-collapsed')) setTabbarCollapsed(false);
  const index = Number(button.dataset.p);
  if (page === index) document.querySelector('main').scrollTo({top: 0});
  else setPage(index, {restoreScroll: true});
});

function setTabbarCollapsed(collapsed) {
  const bar = $('tabbar');
  if (!bar || !isMobile()) return;
  bar.classList.toggle('tabbar-collapsed', collapsed);
  bar.setAttribute('aria-expanded', String(!collapsed));
  requestAnimationFrame(syncTabbarLiquid);
}
(function initTabbarVerticalGesture() {
  const bar = $('tabbar');
  if (!bar) return;
  let startY = null, startX = 0;
  bar.addEventListener('touchstart', event => {
    if (!isMobile() || event.touches.length !== 1) return;
    startY = event.touches[0].clientY;
    startX = event.touches[0].clientX;
  }, {passive:true});
  bar.addEventListener('touchend', event => {
    if (startY === null || !event.changedTouches.length) return;
    const dy = event.changedTouches[0].clientY - startY;
    const dx = event.changedTouches[0].clientX - startX;
    startY = null;
    startX = 0;
    if (Math.abs(dy) < 14 || Math.abs(dy) < Math.abs(dx) * 1.25) return;
    setTabbarCollapsed(dy < 0);
  }, {passive:true});
  bar.addEventListener('touchcancel', () => { startY = null; startX = 0; }, {passive:true});
})();

// --- 手机端左右滑动切换卡片 (Swipe to Switch Page / Tab) ---
(function initSwipeToChangePage() {
  const touchCapable = ("ontouchstart" in window) || navigator.maxTouchPoints > 0;
  // The published tab set is intentionally sparse. Keep swipes for the full
  // private app, but leave horizontal scroll and browser gestures to the public page.
  if (!touchCapable) return;

  let startX = 0, startY = 0, startTime = 0;
  let isSwiping = false, directionLocked = false;
  let scrollableParent = null;

  function findHorizontalScrollable(el) {
    while (el && el !== document.body && el !== trackEl && el !== pages) {
      if (el.classList && (el.classList.contains("filters") || el.classList.contains("nodel-code"))) {
        if (el.scrollWidth > el.clientWidth) return el;
      }
      const style = window.getComputedStyle(el);
      const ox = style.overflowX;
      if ((ox === "auto" || ox === "scroll") && el.scrollWidth > el.clientWidth) {
        return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  document.addEventListener("touchstart", (e) => {
    if (!isMobile() || !trackEl || e.touches.length !== 1) return;
    const target = e.target;
    // 忽略输入交互与弹窗
    if (!target.closest('#pages') || target.closest("input, textarea, select, [contenteditable='true'], button, a, dialog, [role=dialog], .modal-content, .lightbox")) return;

    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    startTime = Date.now();
    isSwiping = false;
    directionLocked = false;
    scrollableParent = findHorizontalScrollable(target);
  }, { passive: true });

  document.addEventListener("touchmove", (e) => {
    if (!isMobile() || !trackEl || !startX || e.touches.length !== 1) return;
    const curX = e.touches[0].clientX;
    const curY = e.touches[0].clientY;
    const dx = curX - startX;
    const dy = curY - startY;

    if (!directionLocked) {
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);
      if (absX >= 8 || absY >= 8) {
        directionLocked = true;
        if (absX > absY * 1.2) {
          // 判定为水平滑动。若触摸在内部横滚容器上且该容器在滑动方向尚有滚动余量，则让容器自己滚动
          if (scrollableParent) {
            const maxScroll = scrollableParent.scrollWidth - scrollableParent.clientWidth;
            const sl = scrollableParent.scrollLeft;
            if ((dx > 0 && sl > 2) || (dx < 0 && sl < maxScroll - 2)) {
              isSwiping = false;
              return;
            }
          }
          isSwiping = true;
        } else {
          isSwiping = false;
        }
      }
    }

    if (isSwiping) {
      if (e.cancelable) e.preventDefault();
      const vw = window.innerWidth || 360;
      let deltaPercent = (dx / vw) * PAGE_W;

      // 处于第 0 页向右拉或最后一页向左拉时，施加橡皮筋弹性阻尼
      if ((page === 0 && dx > 0) || (page === N_PAGES - 1 && dx < 0)) {
        deltaPercent *= 0.28;
      }

      trackEl.classList.add("stick");
      trackEl.style.transform = `translate3d(${-page * PAGE_W + deltaPercent}%, 0, 0)`;
    }
  }, { passive: false });

  const endSwipe = (e) => {
    if (!startX) return;
    const lastX = (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0].clientX : startX;
    const dx = lastX - startX;
    const dt = Date.now() - startTime;
    const wasSwiping = isSwiping;

    startX = 0;
    startY = 0;
    startTime = 0;
    isSwiping = false;
    directionLocked = false;
    scrollableParent = null;

    if (wasSwiping && trackEl) {
      trackEl.classList.remove("stick");
      const vw = window.innerWidth || 360;
      const vx = dx / Math.max(1, dt);
      const flick = dt < 350 && Math.abs(dx) > 28 && Math.abs(vx) > 0.22;
      const movedEnough = Math.abs(dx) > Math.min(vw * 0.18, 55);

      let targetPage = page;
      if (flick || movedEnough) {
        if (dx < 0 && page < N_PAGES - 1) {
          targetPage = page + 1;
        } else if (dx > 0 && page > 0) {
          targetPage = page - 1;
        }
      }

      if (targetPage !== page) {
        setPage(targetPage);
      } else {
        applyPagesX(true);
      }
    }
  };

  document.addEventListener("touchend", endSwipe, { passive: true });
  document.addEventListener("touchcancel", endSwipe, { passive: true });
})();

// --- 骨架屏 ---
function mobileSkel(n) {
  let h = "";
  for (let i = 0; i < n; i++)
    h += `<tr class='skel'><td><div class='skel-line' style='width:86%'></div><div class='skel-line' style='width:64%'></div><div class='skel-line' style='width:74%'></div></td></tr>`;
  return h;
}
function mobileSkelDiv(n) {
  let h = "";
  for (let i = 0; i < n; i++)
    h += `<div class='skel'><div class='skel-line' style='width:86%'></div><div class='skel-line' style='width:64%'></div></div>`;
  return h;
}

// --- 通用复制(http 非安全上下文走 execCommand 降级) ---
function copyText(txt, btn) {
  const done = () => {
    haptic(12);
    if (btn) { const old = btn.innerHTML; btn.innerHTML = icon("ok", 12) + " " + t("g_copied"); setTimeout(() => btn.innerHTML = old, 1600); }
  };
  if (navigator.clipboard && window.isSecureContext)
    navigator.clipboard.writeText(txt).then(done).catch(() => fallbackCopy(txt, done));
  else fallbackCopy(txt, done);
}

// --- svcSelect：自绘下拉，完全替代原生 <select> 弹层 ---
// 用法: svcSelect(nativeSel, [compactClass])
//   nativeSel  —— 页面上已存在的 <select> 元素（作为数据源和值容器，对用户不可见）
//   compact    —— true 时使用 .svc-select-compact（行内紧凑尺寸）
// 调用后 nativeSel 加 .svc-native-select，前面插入自绘触发器，菜单挂 body。
// 更新选项时调用 svcSelectSync(nativeSel) 刷新文本和选项列表。

function svcSelectSync(sel) {
  const r = _svcSelectMap.get(sel);
  if (!r) return;
  const { trigger, menuEl } = r;
  const selVal = sel.options[sel.selectedIndex];
  trigger.querySelector('.svc-select-value').textContent = selVal?.textContent || '';
  if (!menuEl.hidden) _svcSelectPopulate(sel, menuEl);
}
function _svcSelectPopulate(sel, menuEl) {
  menuEl.innerHTML = [...sel.options].map((o, i) => {
    const sel_i = i === sel.selectedIndex;
    const dis = o.disabled;
    return `<div class="svc-option${sel_i ? ' is-selected' : ''}${dis ? ' is-disabled' : ''}" data-idx="${i}" role="option" aria-selected="${sel_i}" tabindex="${dis ? -1 : 0}"><span class="svc-option-check${sel_i ? '' : ' is-empty'}">${sel_i ? SVG_CHECK : ''}</span><span class="svc-option-label">${escHtml(o.textContent)}</span></div>`;
  }).join('');
}
function _svcSelectOpen(sel, wrap, trigger, menuEl) {
  if (!menuEl.hidden) return;
  document.querySelectorAll('.svc-select.is-open').forEach(otherWrap => {
    if (otherWrap === wrap) return;
    const otherSel = otherWrap.querySelector('select');
    const other = otherSel && _svcSelectMap.get(otherSel);
    if (other) _svcSelectClose(other.wrap, other.trigger, other.menuEl);
  });
  _svcSelectPopulate(sel, menuEl);
  menuEl.hidden = false;
  wrap.classList.add('is-open');
  trigger.setAttribute('aria-expanded', 'true');
  document.body.appendChild(menuEl);
  const r = trigger.getBoundingClientRect();
  const menuW = Math.min(Math.max(Math.min(r.width, 360), 180), window.innerWidth - 8);
  const spaceBelow = window.innerHeight - r.bottom - 4;
  const spaceAbove = r.top - 4;
  const menuH = Math.min(280, Math.max(120, Math.max(spaceBelow, spaceAbove)));
  menuEl.style.maxHeight = menuH + 'px';
  menuEl.style.width = menuW + 'px';
  const openDown = spaceBelow >= menuH || spaceBelow >= spaceAbove;
  menuEl.style.top = (openDown ? Math.min(window.innerHeight - menuH - 4, r.bottom + 4) : Math.max(4, r.top - menuH - 4)) + 'px';
  menuEl.style.left = Math.min(Math.max(4, r.left), Math.max(4, window.innerWidth - menuW - 4)) + 'px';
  const active = menuEl.querySelector('.svc-option.is-selected') || menuEl.querySelector('.svc-option');
  active?.scrollIntoView({ block: 'nearest' });
}
function _svcSelectClose(wrap, trigger, menuEl) {
  if (menuEl.hidden) return;
  menuEl.hidden = true;
  wrap.classList.remove('is-open');
  trigger.setAttribute('aria-expanded', 'false');
  if (menuEl.parentNode === document.body) document.body.removeChild(menuEl);
}
function svcSelect(sel, compact = false) {
  if (!sel || _svcSelectMap.has(sel)) return;
  sel.classList.add('svc-native-select');
  const wrap = document.createElement('div');
  wrap.className = 'svc-select svc-select-btn' + (compact ? ' svc-select-compact' : '');
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'svc-select-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  if (sel.getAttribute('aria-label')) trigger.setAttribute('aria-label', sel.getAttribute('aria-label'));
  trigger.innerHTML = `<span class="svc-select-value">${escHtml(sel.options[sel.selectedIndex]?.textContent || '')}</span><span class="svc-select-chevron">${SVG_CHEV}</span>`;
  const menuEl = document.createElement('div');
  menuEl.className = 'svc-select-menu';
  menuEl.id = `svc-select-menu-${++_svcSelectSeq}`;
  menuEl.setAttribute('role', 'listbox');
  menuEl.hidden = true;
  trigger.setAttribute('aria-controls', menuEl.id);
  _svcSelectMap.set(sel, { wrap, trigger, menuEl });
  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (menuEl.hidden) _svcSelectOpen(sel, wrap, trigger, menuEl); else _svcSelectClose(wrap, trigger, menuEl);
  });
  menuEl.addEventListener('click', (e) => {
    const opt = e.target.closest('.svc-option:not(.is-disabled)');
    if (!opt) return;
    const idx = Number(opt.dataset.idx);
    sel.selectedIndex = idx;
    svcSelectSync(sel);
    _svcSelectClose(wrap, trigger, menuEl);
    trigger.focus();
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  menuEl.addEventListener('keydown', (e) => {
    const opts = [...menuEl.querySelectorAll('.svc-option:not(.is-disabled)')];
    const cur = document.activeElement;
    const ci = opts.indexOf(cur);
    if (e.key === 'ArrowDown') { e.preventDefault(); (opts[ci + 1] || opts[0])?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); (opts[ci - 1] || opts[opts.length - 1])?.focus(); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); cur?.click(); }
    else if (e.key === 'Escape') { _svcSelectClose(wrap, trigger, menuEl); trigger.focus(); }
  });
  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      _svcSelectOpen(sel, wrap, trigger, menuEl);
      requestAnimationFrame(() => (menuEl.querySelector('.svc-option.is-selected') || menuEl.querySelector('.svc-option:not(.is-disabled)'))?.focus());
    } else if (e.key === 'Escape' && !menuEl.hidden) {
      _svcSelectClose(wrap, trigger, menuEl);
    }
  });
  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target) && !menuEl.contains(e.target)) _svcSelectClose(wrap, trigger, menuEl);
  }, true);
  window.addEventListener('scroll', (e) => {
    const target = e.target;
    if (target && target.closest && target.closest('.svc-select-menu')) return;
    if (!menuEl.hidden) _svcSelectClose(wrap, trigger, menuEl);
  }, { passive: true, capture: true });
  window.addEventListener('resize', () => { if (!menuEl.hidden) _svcSelectClose(wrap, trigger, menuEl); }, { passive: true });
  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(sel);
  wrap.appendChild(trigger);
}
// --- 日志页: agent 选择 + 事件时间线(长按复制) ---
let logAgents = null;
function syncLogAgentPicker() {
  const sel = $("logagent-sel"), menu = $("logagent-menu"), value = $("logagent-value"), picker = $("logagent-picker");
  if (!sel || !menu || !value || !picker) return;
  menu.innerHTML = [...sel.options].map((o, i) => `<div class="ui-option${i === sel.selectedIndex ? " active" : ""}" data-index="${i}" role="option" tabindex="0">${escHtml(o.textContent)}</div>`).join("");
  value.textContent = sel.options[sel.selectedIndex]?.textContent || t("log_pick");
  menu.querySelectorAll(".ui-option").forEach(o => o.addEventListener("click", () => { sel.selectedIndex = +o.dataset.index; menu.hidden = true; syncLogAgentPicker(); sel.dispatchEvent(new Event("change")); }));
}
function initLogAgentPicker() {
  const picker = $("logagent-picker"), menu = $("logagent-menu");
  if (!picker || !menu) return;
  picker.addEventListener("click", e => { if (!e.target.closest(".ui-option")) menu.hidden = !menu.hidden; });
  document.addEventListener("click", e => { if (!picker.contains(e.target)) menu.hidden = true; });
  syncLogAgentPicker();
}

async function initLogPage(force) {
  const lp = $("logpage");
  if (lp) lp.hidden = false;   // 双端进入日志页即显示(移动页签 / 桌面 cat=log)
  const sel = $("logagent-sel"), body = $("logbody");
  if (!sel || !body) return;
  if (logAgents && !force) { if (!body.children.length) loadLogView(); return; }
  const agents = await loadAgents();
  logAgents = agents;
  let opts = `<option value="">${t("log_pick")}</option>`;
  agents.omp.forEach(x => { opts += `<option value='${escAttr(x.id)}' data-cwd='${escAttr(x.cwd)}' data-tmux='${escAttr(x.tmux)}'>OMP · ${escHtml(stripMd(x.goal || x.cwd).slice(0, 48))}</option>`; });
  agents.codex.forEach(x => { opts += `<option value='' data-cwd='${escAttr(x.cwd)}' data-tmux=''>Codex · ${escHtml(x.cwd.slice(-40))}</option>`; });
  sel.innerHTML = opts;
  syncLogAgentPicker();
  // 默认选中最近活跃的 agent(omp 已按 活跃→闲置 排序), 免得默认空选择
  const first = [...sel.options].find(o => o.value);
  if (first && !sel.selectedOptions[0]?.value) { sel.value = first.value; }
  if (!body.children.length) loadLogView();
}
async function loadLogView() {
  const body = $("logbody");
  const sel = $("logagent-sel");
  if (!body || !sel) return;
  const opt = sel.selectedOptions ? sel.selectedOptions[0] : null;
  const sid = sel.value, cwd = opt ? opt.dataset.cwd || "" : "", tmx = opt ? opt.dataset.tmux || "" : "";
  if (!sid && !cwd) { renderLogTimeline(); return; }  // 未选 agent → 全局事件时间线(默认视图)
  body.innerHTML = `<div class='agentlog'>${t("a_loading")}</div>`;
  try {
    const d = await fetchAgentLog(sid, cwd, tmx);
    body.innerHTML = agentLogHtml(d);
    // 长按复制日志全文
    bindLongPress(body, (el) => {
      const txt = el.innerText.trim();
      copyText(txt, null);
      haptic(15);
      console.log("[svc-dashboard] long-press copy " + txt.length + " chars");
      toastCopied(el);
    });
  } catch (err) {
    body.innerHTML = `<div class='agentlog aglog-empty'>${t("a_fail", { e: escHtml(err.message) })}</div>`;
  }
}
function toastCopied(anchor) {
  const d = document.createElement("div");
  d.className = "copy-toast";
  d.innerHTML = icon("ok", 13) + " " + t("g_copied");
  document.body.appendChild(d);
  setTimeout(() => { d.style.opacity = "0"; setTimeout(() => d.remove(), 350); }, 1400);
}
// (escHtml/escAttr 已上移到 syncLogAgentPicker 之前, 此处勿重复声明)

// --- Agent 运行时总览: 注册表 + 过滤分组 + 装卸 + 状态/进程/任务/额度 ---
let rtLoadPromise=null;
let agentsInit = false, rtCache = null, rtT = 0, rtTimer = null, rtFilter = null, rtModelTimer = null;
async function loadRuntimes(force) {
  if (BOOT.static) { rtCache = BOOT.runtimesData || null; return rtCache; }
  const n = Date.now();
  if (!force && rtCache && n - rtT < 15000) return rtCache;
  if(rtLoadPromise)return rtLoadPromise;
  rtLoadPromise=(async()=>{try {rtCache=await tlGet("/api/runtimes");rtT=Date.now();return rtCache;}finally{rtLoadPromise=null;}})();
  return rtLoadPromise;
}

const rtState = a => !a.installed ? "none" : a.procs > 0 ? "run" : "idle";
const rtHasQuota = a => !!(a.quota && a.quota.ok && a.quota.buckets && a.quota.buckets.length);
const rtHasTasks = a => a.installed && (a.task_count || 0) > 0;
function rtActivityRank(a, nowSec = Date.now() / 1000) {
  const tasks = a.tasks || [];
  const liveTasks = tasks.filter(x => x.health === "running" || x.health === "blocked").length;
  const ages = tasks.map(x => Number(x.idle_seconds ?? x.age_sec))
    .filter(n => Number.isFinite(n) && n >= 0);
  const newestAge = ages.length ? Math.min(...ages) : Infinity;
  const recentTasks = ages.filter(age => age <= 30 * 86400).length;
  const recentSessions = Number((a.meta || {}).sessions_24h) || 0;
  return [
    a.installed ? 1 : 0,
    (a.procs || 0) > 0 || liveTasks > 0 ? 1 : 0,
    liveTasks,
    a.procs || 0,
    recentTasks + recentSessions,
    -newestAge,
  ];
}
function sortAgentsByActivity(agents) {
  return (agents || []).map((agent, index) => ({ agent, index, rank: rtActivityRank(agent) }))
    .sort((a, b) => {
      for (let i = 0; i < a.rank.length; i++) {
        if (a.rank[i] !== b.rank[i]) return b.rank[i] - a.rank[i];
      }
      return a.index - b.index;
    })
    .map(x => x.agent);
}

function rtQuotaHtml(a) {
  const q = a.quota;
  if (!q) return "";
  if (!q.buckets || !q.buckets.length)
    return `<div class="rt-qnone">${t("rt_quotafail")}</div>`;
  return `<div class="agent-quota-box">
    <div class="agent-quota-title">
      <span>${icon("gauge", 12)} ${t("agent_quota_title")}</span>
      ${q.account ? `<span style="font-weight:normal;color:var(--text-ghost)">${escHtml(q.account)}${q.plan ? ' · ' + escHtml(q.plan) : ''}</span>` : ""}
    </div>
    ${q.buckets.map(b => {
      const p = b.remaining_pct;
      if (p == null) return "";
      const cls = p >= 50 ? "high" : p >= 15 ? "mid" : "low";
      const dead = p <= 0;
      return `<div class="agent-bucket-row">
        <div class="agent-bucket-meta">
          <span><b>${escHtml(b.label)}</b>: ${p}%</span>
          <span class="reset-txt">${b.reset ? (dead ? t("rt_exhausted") : t("rt_reset")) + " " + escHtml(b.reset) : (b.detail ? escHtml(b.detail) : "")}</span>
        </div>
        <div class="agent-bar-track">
          <div class="agent-bar-fill ${cls}" style="width:${Math.max(p, 2)}%"></div>
        </div>
      </div>`;
    }).join("")}
  </div>`;
}

function rtTasksHtml(a) {
  const rows = [];
  (a.tasks || []).forEach(x => {
    if (x.kind === "omp" || x.kind === "codex") rows.push(`<div class="rt-task" data-sid="${escAttr(x.id)}" data-cwd="${escAttr(x.cwd)}" data-tmux="${escAttr(x.tmux || "")}" role="button" tabindex="0">
      <span class="rt-dot2 ${x.health === "running" ? "run" : "warn"}"></span>
      <span class="rt-taskgoal">${escHtml(stripMd(x.goal || x.title || x.cwd).slice(0, 70))}</span>
      <span class="rt-taskmeta">${agoStr(x.idle_seconds)} · ${escHtml(x.tool || "session")}</span></div>`);
    else if (x.kind === "grok") rows.push(`<div class="rt-task"><span class="rt-dot2 run"></span>
      <span class="rt-taskgoal">${escHtml(x.cwd)}</span><span class="rt-taskmeta">pid ${escHtml(String(x.pid))}</span></div>`);
    else if (x.kind === "session") rows.push(`<div class="rt-task"><span class="rt-dot2 ${x.health === "running" ? "run" : "dim"}"></span>
      <span class="rt-taskgoal">${escHtml(x.title || x.cwd)}</span><span class="rt-taskmeta">${agoStr(x.age_sec)} · ${escHtml(x.cwd)}</span></div>`);
    else if (x.kind === "process") rows.push(`<div class="rt-task"><span class="rt-dot2 run"></span>
      <span class="rt-taskgoal">${escHtml(x.cwd)}</span><span class="rt-taskmeta">pid ${escHtml(String(x.pid))}</span></div>`);
    else if (x.kind === "file") rows.push(`<div class="rt-task"><span class="rt-dot2 dim"></span>
      <span class="rt-taskgoal">${escHtml(x.file)}</span><span class="rt-taskmeta">${agoStr(x.age_sec)}</span></div>`);
  });
  return rows.join("");
}

function rtCardHtml(a) {
  const st = rtState(a);
  const stDot = st === "run" ? "on" : st === "idle" ? "idle" : "";
  const stText = st === "run" ? `${t("rt_f_run")} (${a.procs})` : (a.installed ? t("rt_sec_idle") : t("rt_f_none"));

  let procsHtml = "";
  if (a.procs > 0 && a.proc_list && a.proc_list.length) {
    procsHtml = `<div class="agent-procs-list">
      ${a.proc_list.map(p => `
        <div class="agent-proc-item">
          <div><span class="agent-proc-pid">PID ${p.pid}</span> <span class="agent-proc-cwd" title="${escAttr(p.cwd || '')}">${escHtml(p.cwd || '—')}</span></div>
          <div class="agent-proc-res"><b>${p.cpu_pct}%</b> CPU · <b>${p.mem_mb}</b> MB</div>
        </div>
      `).join("")}
    </div>`;
  }

  const tasksHtml = rtTasksHtml(a);
  const detailBtn = `<button class="rt-btn ghost btn-agent-detail" data-agent-id="${escAttr(a.id)}">${t("agent_btn_detail")}</button>`;

  return `<article class="agent-card ${st}" data-aname="${escAttr(a.name)}">
    <div class="agent-card-top">
      <div class="agent-card-title-wrap">
        <span class="agent-status-dot ${stDot}"></span>
        <span class="agent-aname">${escHtml(a.name)}</span>
        <span class="agent-pill ${st}">${escHtml(stText)}</span>
        ${a.version ? `<span class="agent-acc-badge">${escHtml(a.version)}</span>` : ""}
      </div>
      <div class="agent-card-actions">
        ${detailBtn}
      </div>
    </div>
    ${procsHtml}
    ${tasksHtml ? `<div class="rt-tasks" style="margin-top:8px;">${tasksHtml}</div>` : ""}
  </article>`;
}

function rtMatch(a, f) {
  const st = rtState(a);
  if (f === "run") return st === "run";
  if (f === "idle") return st === "idle";
  if (f === "tasks") return rtHasTasks(a);
  if (f === "quota") return a.installed && rtHasQuota(a);
  if (f === "none") return st === "none";
  return true;
}

let curAgentTab = "routing";
let curMagpiePeriod = "today";
let curQuotaMode = "remain";
let curAccountMasked = true;
let curMagpieData = null;
let curMagpieRoutingData = null;
let curMagpieProvidersData = null;
let magpieRoutingCache = null;
let magpieProvidersCache = null;

function fmtTokens(n) {
  if (n == null || isNaN(n)) return "0";
  n = Number(n);
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(Math.round(n));
}

function fmtCost(n) {
  if (n == null || isNaN(n)) return "$0.00";
  n = Number(n);
  if (n >= 100) return "$" + n.toFixed(1);
  if (n >= 1) return "$" + n.toFixed(2);
  if (n > 0) return "$" + n.toFixed(3);
  return "$0.00";
}

function fmtSpeed(ms, out) {
  if (!ms || !out) return "—";
  const sec = ms / 1000;
  if (sec <= 0) return "—";
  const spd = out / sec;
  return spd >= 100 ? Math.round(spd) + " t/s" : spd.toFixed(1) + " t/s";
}

function fmtLatency(ms) {
  if (!ms) return "—";
  if (ms >= 1000) return (ms / 1000).toFixed(2) + "s";
  return Math.round(ms) + "ms";
}

function fmtMonthDayTime(isoStr) {
  if (!isoStr) return "";
  try {
    const d = new Date(isoStr);
    return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  } catch (e) {
    return isoStr;
  }
}

function fmtResetDate(isoStr) {
  if (!isoStr) return "";
  try {
    const d = new Date(isoStr);
    const now = new Date();
    const isTomorrow = (d.getDate() === now.getDate() + 1 && d.getMonth() === now.getMonth());
    const isToday = (d.getDate() === now.getDate() && d.getMonth() === now.getMonth());
    const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    if (isTomorrow) return `明天 ${timeStr}`;
    if (isToday) return `今天 ${timeStr}`;
    return `${d.getMonth() + 1}月${d.getDate()}日 ${timeStr}`;
  } catch (e) {
    return isoStr;
  }
}

function fmtRelTime(isoStr) {
  if (!isoStr) return "";
  try {
    const d = new Date(isoStr);
    const diffSec = Math.round((d.getTime() - Date.now()) / 1000);
    if (diffSec <= 0) return t("mp_reset_done");
    if (diffSec < 3600) return `${Math.ceil(diffSec / 60)} 分钟后`;
    if (diffSec < 86400) return `${Math.round(diffSec / 3600)} 小时后`;
    return `${Math.round(diffSec / 86400)} 天后`;
  } catch (e) {
    return "";
  }
}


function magpieKpisHtml(d) {
    const totalCalls = d.calls || 0;
    const estCost = fmtCost(d.cost);
    const totalTokens = (d.input || 0) + (d.output || 0) + (d.reasoning || 0) + (d.cache_read || 0);
    const inTokens = d.input || 0;
    const cacheTokens = d.cache_read || 0;
    const cacheHit = (inTokens + cacheTokens > 0)
      ? ((cacheTokens / (inTokens + cacheTokens)) * 100).toFixed(1) + "%"
      : "—";
    const avgTtft = (d.timed && d.timed > 0)
      ? fmtLatency(d.ttft_ms / d.timed)
      : "—";

    return `
      <div class="agent-kpi-card mp-kpi-card">
        <div class="agent-kpi-val mp-kpi-val" style="color:var(--c-blue);">${totalCalls.toLocaleString()}</div>
        <div class="agent-kpi-lbl">${escHtml(t("mp_kpi_calls"))}</div>
        <div class="mp-kpi-sub">${d.errors ? `<span style="color:var(--c-red);">${d.errors} ${escHtml(t("mp_errors"))}</span>` : `<span style="color:var(--c-green);">${totalCalls ? "100% OK" : "—"}</span>`}</div>
      </div>
      <div class="agent-kpi-card mp-kpi-card">
        <div class="agent-kpi-val mp-kpi-val" style="color:var(--c-green);">${estCost}</div>
        <div class="agent-kpi-lbl">${escHtml(t("mp_kpi_cost"))}</div>
        <div class="mp-kpi-sub">${d.unpriced ? `${d.unpriced} unpriced` : "USD"}</div>
      </div>
      <div class="agent-kpi-card mp-kpi-card">
        <div class="agent-kpi-val mp-kpi-val">${fmtTokens(totalTokens)}</div>
        <div class="agent-kpi-lbl">${escHtml(t("mp_kpi_tokens"))}</div>
        <div class="mp-kpi-sub" title="${escAttr(t("mp_tokens_sub", { inp: fmtTokens(d.input), out: fmtTokens(d.output), rea: fmtTokens(d.reasoning), cac: fmtTokens(d.cache_read) }))}">
          ↓${fmtTokens(d.input)} · ↑${fmtTokens(d.output)} · ⚡${fmtTokens(d.reasoning)}
        </div>
      </div>
      <div class="agent-kpi-card mp-kpi-card">
        <div class="agent-kpi-val mp-kpi-val" style="color:var(--c-violet);">${cacheHit}</div>
        <div class="agent-kpi-lbl">${escHtml(t("mp_kpi_cache_hit"))}</div>
        <div class="mp-kpi-sub">Hit ${fmtTokens(cacheTokens)}</div>
      </div>
      <div class="agent-kpi-card mp-kpi-card">
        <div class="agent-kpi-val mp-kpi-val" style="color:var(--c-orange);">${avgTtft}</div>
        <div class="agent-kpi-lbl">${escHtml(t("mp_kpi_ttft"))}</div>
        <div class="mp-kpi-sub">${d.timed || 0} samples</div>
      </div>
    `;
}

function trendMax(v) {
  if (!(v > 0)) return 1;
  const base = 10 ** Math.floor(Math.log10(v));
  const n = v / base;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * base;
}

let trendGeom = null;
let trendIndex = -1;

function trendAxisLabel(s, period) {
  return period === "today" ? `${String(s.label).padStart(2, "0")}:00` : s.label;
}

function trendTipLabel(s, period) {
  const date = new Date(s.time || Date.now());
  if (period === "today")
    return date.toLocaleString(LOCALE_TAG, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return date.toLocaleDateString(LOCALE_TAG, { year: "numeric", month: "short", day: "numeric" });
}

function renderUsageTrend(d) {
  const el = $("mp-timeline-chart");
  if (!el) return;
  const series = d.series || [];
  if (!series.length) {
    trendGeom = null;
    trendIndex = -1;
    el.innerHTML = `<div class="gempty">${escHtml(t("mp_empty"))}</div>`;
    return;
  }
  const W = Math.max(280, Math.round(el.clientWidth || 680));
  const H = Math.min(220, Math.max(170, Math.round(W * 0.26)));
  const L = 48, R = 14, T = 14, B = 26;
  const iw = W - L - R, ih = H - T - B;
  const costs = series.map(s => Math.max(0, Number(s.cost) || 0));
  const max = trendMax(Math.max(...costs, 0.01));
  const X = i => L + (series.length === 1 ? iw / 2 : i * iw / (series.length - 1));
  const Y = v => T + ih - (v / max) * ih;
  const money = v => v === 0 ? "$0" : v >= 10 ? `$${v.toFixed(0)}` : v >= 1 ? `$${v.toFixed(2)}` : `$${v.toFixed(3)}`;
  const pts = costs.map((v, i) => `${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(" ");
  const grid = [0, 0.5, 1].map(f => {
    const y = T + ih - f * ih;
    return `<line class="mp-trend-grid" x1="${L}" y1="${y}" x2="${W - R}" y2="${y}"></line>` +
      `<text class="mp-trend-axis" x="${L - 8}" y="${y + 3.5}" text-anchor="end">${money(max * f)}</text>`;
  }).join("");
  const step = Math.max(1, Math.ceil(series.length / 7));
  const xLabels = series.map((s, i) => i).filter(i => i % step === 0 || i === series.length - 1).map(i =>
    `<text class="mp-trend-axis" x="${X(i)}" y="${H - 6}" text-anchor="middle">${escHtml(trendAxisLabel(series[i], d.period))}</text>`
  ).join("");
  const dots = series.map((s, i) =>
    `<circle class="mp-trend-dot" cx="${X(i)}" cy="${Y(costs[i])}" r="2.4"></circle>`
  ).join("");
  el.innerHTML = `<svg class="mp-trend-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escAttr(t("mp_spend_trend"))}">
    <defs>
      <linearGradient id="mp-trend-area-grad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" style="stop-color:var(--ch-cpu);stop-opacity:.28"></stop>
        <stop offset="100%" style="stop-color:var(--ch-cpu);stop-opacity:.02"></stop>
      </linearGradient>
    </defs>
    ${grid}
    <polygon class="mp-trend-area" points="${L},${T + ih} ${pts} ${W - R},${T + ih}" fill="url(#mp-trend-area-grad)"></polygon>
    <polyline class="mp-trend-line" points="${pts}"></polyline>
    <line id="mp-trend-guide" class="mp-trend-guide" x1="0" y1="${T}" x2="0" y2="${T + ih}" visibility="hidden"></line>
    <circle id="mp-trend-focus" class="mp-trend-focus" cx="0" cy="0" r="4.2" visibility="hidden"></circle>
    ${dots}${xLabels}
  </svg>
  <div id="mp-trend-tip" class="mp-trend-tip" role="status" aria-live="polite" hidden></div>`;
  trendGeom = {
    W, H, series, period: d.period, index: -1,
    points: series.map((s, i) => ({ x: X(i), y: Y(costs[i]) }))
  };
  trendIndex = -1;
}

function trendShow(index) {
  if (!trendGeom) return;
  const n = trendGeom.series.length;
  index = Math.max(0, Math.min(n - 1, index));
  trendIndex = index;
  const s = trendGeom.series[index];
  const p = trendGeom.points[index];
  const guide = $("mp-trend-guide");
  const focus = $("mp-trend-focus");
  if (guide) {
    guide.setAttribute("x1", p.x);
    guide.setAttribute("x2", p.x);
    guide.setAttribute("visibility", "visible");
  }
  if (focus) {
    focus.setAttribute("cx", p.x);
    focus.setAttribute("cy", p.y);
    focus.setAttribute("visibility", "visible");
  }
  const tip = $("mp-trend-tip");
  if (!tip) return;
  const tokens = (s.input || 0) + (s.output || 0) + (s.reasoning || 0) + (s.cache_read || 0);
  const errors = Number(s.errors) || 0;
  const cache = Number(s.cache_read) || 0;
  tip.innerHTML = `<div class="mp-trend-tip-kicker">${escHtml(trendTipLabel(s, trendGeom.period))}</div>
    <div class="mp-trend-tip-cost">${fmtCost(s.cost)}</div>
    <div class="mp-trend-tip-rows">
      <span>${escHtml(t("mp_tip_req"))}</span><b>${(s.calls || 0).toLocaleString()}</b>
      <span>${escHtml(t("mp_tip_tok"))}</span><b>${fmtTokens(tokens)}</b>
      <span>${escHtml(t("mp_tip_io"))}</span><b>${fmtTokens(s.input)} / ${fmtTokens(s.output)}</b>
      ${cache ? `<span>${escHtml(t("mp_tip_cache"))}</span><b>${fmtTokens(cache)}</b>` : ""}
      ${errors ? `<span class="bad">${escHtml(t("mp_errors"))}</span><b class="bad">${errors}</b>` : ""}
    </div>`;
  tip.hidden = false;
  const tw = tip.offsetWidth || 180, th = tip.offsetHeight || 120;
  let left = Math.max(tw / 2 + 6, Math.min(trendGeom.W - tw / 2 - 6, p.x));
  let top, mode = "above";
  if (p.y - th - 12 >= 0) {
    top = p.y - 12;
  } else if (p.y + th + 12 <= trendGeom.H) {
    mode = "below";
    top = p.y + 12;
  } else {
    mode = "side";
    top = Math.max(6, Math.min(trendGeom.H - th - 6, p.y - th / 2));
    const right = p.x + 14, leftSide = p.x - tw - 14;
    left = right + tw <= trendGeom.W - 6 ? right : Math.max(6, leftSide);
  }
  tip.classList.toggle("below", mode === "below");
  tip.classList.toggle("side", mode === "side");
  tip.style.left = left + "px";
  tip.style.top = top + "px";
}

function trendHide() {
  trendIndex = -1;
  const guide = $("mp-trend-guide"), focus = $("mp-trend-focus"), tip = $("mp-trend-tip");
  if (guide) guide.setAttribute("visibility", "hidden");
  if (focus) focus.setAttribute("visibility", "hidden");
  if (tip) tip.hidden = true;
}

function trendIndexAt(clientX) {
  if (!trendGeom) return -1;
  const rect = $("mp-timeline-chart")?.getBoundingClientRect();
  if (!rect || !rect.width) return -1;
  const x = (clientX - rect.left) * (trendGeom.W / rect.width);
  let best = 0, dist = Infinity;
  trendGeom.points.forEach((p, i) => {
    const d = Math.abs(p.x - x);
    if (d < dist) { dist = d; best = i; }
  });
  return best;
}


function bindTrendInteraction() {
  const el = $("mp-timeline-chart");
  if (!el || el.dataset.trendBound) return;
  el.dataset.trendBound = "1";
  el.tabIndex = 0;
  el.setAttribute("role", "group");
  el.setAttribute("aria-label", t("mp_spend_trend"));
  el.addEventListener("pointermove", (e) => {
    if (!trendGeom || (e.pointerType === "touch" && !e.buttons)) return;
    const i = trendIndexAt(e.clientX);
    if (i >= 0 && i !== trendIndex) trendShow(i);
  });
  el.addEventListener("pointerdown", (e) => {
    const i = trendIndexAt(e.clientX);
    if (i >= 0) trendShow(i);
  });
  el.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "mouse") trendHide();
  });
  el.addEventListener("blur", trendHide);
  el.addEventListener("keydown", (e) => {
    if (!trendGeom) return;
    const n = trendGeom.series.length;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const cur = trendIndex < 0 ? n - 1 : trendIndex;
      trendShow(cur + (e.key === "ArrowRight" ? 1 : -1));
    } else if (e.key === "Home") {
      e.preventDefault(); trendShow(0);
    } else if (e.key === "End") {
      e.preventDefault(); trendShow(n - 1);
    } else if (e.key === "Escape") {
      trendHide();
    }
  });
  el.addEventListener("focus", () => {
    if (trendGeom && trendIndex < 0) trendShow(trendGeom.series.length - 1);
  });
}
function renderSparkline(points) {
  if (!points || points.length < 2) {
    return `
      <svg class="mp-sparkline-svg" viewBox="0 0 200 24" preserveAspectRatio="none">
        <line x1="0" y1="18" x2="200" y2="18" stroke="rgba(255,255,255,0.06)" stroke-width="1" />
        <line x1="0" y1="12" x2="200" y2="12" stroke="#38bdf8" stroke-width="1.5" stroke-dasharray="3,3" opacity="0.6" />
      </svg>
    `;
  }
  const values = points.map(p => Number(p.amount) || 0);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = (max - min) || 1;
  const W = 200, H = 24, padY = 3;
  const polyPoints = points.map((p, i) => {
    const x = Math.round((i / (points.length - 1)) * W);
    const y = Math.round(H - padY - ((p.amount - min) / range) * (H - padY * 2));
    return `${x},${y}`;
  }).join(" ");
  return `<svg class="mp-sparkline-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><line x1="0" y1="${H-1}" x2="${W}" y2="${H-1}" stroke="rgba(255,255,255,0.06)" stroke-width="1" /><polyline fill="none" stroke="#38bdf8" stroke-width="1.8" points="${polyPoints}" /></svg>`;
}

function renderAccountRow(acc, provider, isSec = false) {
  const isMaskedCls = curAccountMasked ? "is-masked" : "";
  const userDisp = acc.user || (acc.balance ? "" : "API key");
  const planDisp = acc.plan || "";

  let windowsHtml = "";
  if (acc.windows && acc.windows.length > 0) {
    const isMultiWin = acc.windows.length > 1;
    windowsHtml = `
      <div class="mp-win-container" style="${isMultiWin ? '' : 'flex-direction:column;'}">
        ${acc.windows.map(w => {
          const usedPct = Number(w.used) || 0;
          const remainPct = Math.max(0, Math.min(100, 100 - usedPct));
          let valText = "";
          let barPct = 0;

          if (w.name === "Credits" || (w.display && w.display.includes("/"))) {
            const parts = (w.display || "").split("/").map(s => parseFloat(s.trim()));
            const fmtNum = (n) => {
              if (n == null || isNaN(n)) return "0";
              const num = Number(n);
              return Number.isInteger(num) ? num.toLocaleString() : num.toFixed(2);
            };
            const totalLimit = fmtNum(w.limit || parts[1] || 50);
            if (curQuotaMode === "remain") {
              const remRaw = (w.runsOut != null) ? Number(w.runsOut) : ((parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) ? Math.max(0, parts[1] - parts[0]) : (w.limit && w.amount != null ? Math.max(0, w.limit - w.amount) : null));
              const rem = remRaw != null ? fmtNum(remRaw) : remainPct.toFixed(1);
              valText = `${rem} / ${totalLimit} ${t("mp_credits")} · ${t("mp_view_mode_remain")} ${remainPct.toFixed(1)}%`;
              barPct = remainPct;
            } else {
              valText = `${w.display || `${fmtNum(w.amount || parts[0] || 0)} / ${totalLimit}`} ${t("mp_credits")} · ${t("mp_view_mode_used")} ${usedPct.toFixed(1)}%`;
              barPct = usedPct;
            }
          } else {
            if (curQuotaMode === "remain") {
              valText = `${t("mp_view_mode_remain")} ${remainPct >= 10 ? remainPct.toFixed(0) : remainPct.toFixed(1)}%`;
              barPct = remainPct;
            } else {
              valText = `${t("mp_view_mode_used")} ${usedPct >= 10 ? usedPct.toFixed(0) : usedPct.toFixed(1)}%`;
              barPct = usedPct;
            }
          }

          let metaHtml = "";
          if (w.resetsAt) {
            const dateStr = fmtResetDate(w.resetsAt);
            const relStr = fmtRelTime(w.resetsAt);
            let paceStr = "";
            if (w.holds && w.holds.since) {
              const s = new Date(w.holds.since).getTime();
              const e = new Date(w.resetsAt).getTime();
              const n = Date.now();
              if (e > s && n >= s) {
                const elRatio = (n - s) / (e - s);
                const pace = Math.round((usedPct / 100 - elRatio) * 100);
                paceStr = ` · ${t("mp_pace", { n: (pace >= 0 ? "+" : "") + pace })}`;
              }
            }
            metaHtml += `<span>重置于 ${dateStr} · ${relStr}${paceStr}</span>`;
          }
          if (w.holds && w.holds.tokens) {
            const tokStr = t("mp_window_tokens", { n: fmtTokens(w.holds.tokens) });
            const costStr = w.holds.cost ? ` · ${t("mp_window_cost", { n: w.holds.cost.toFixed(2) })}` : "";
            metaHtml += `<span>${tokStr}${costStr}</span>`;
          }
          if (w.runsOutAt) {
            const daysLeft = Math.max(1, Math.round((new Date(w.runsOutAt).getTime() - Date.now()) / (86400 * 1000)));
            const roStr = (w.runsOut != null) ? (Number.isInteger(Number(w.runsOut)) ? Number(w.runsOut).toLocaleString() : Number(w.runsOut).toFixed(2)) : "";
            metaHtml += `<span>${roStr ? `${roStr} 积分 将于 ` : ""}${fmtMonthDayTime(w.runsOutAt)} 过期 · ${daysLeft} 天后</span>`;
          }

          // 与 Agent 概览额度条(hp-bucket)统一: 健康=绿, 警戒=橙, 危险=红
          const fillCls = (curQuotaMode === "remain")
            ? ((barPct <= 15) ? "low" : (barPct <= 50) ? "warn" : "")
            : ((barPct >= 85) ? "low" : (barPct >= 50) ? "warn" : "");
          const winNameDisp = (w.name === "5 hours" ? t("mp_win_5h") : w.name === "7 days" ? t("mp_win_7d") : w.name === "Credits" ? t("mp_credits") : w.name);

          return `
            <div class="mp-win-col">
              <div class="mp-win-top">
                <span class="mp-win-name">${escHtml(winNameDisp)}</span>
                <span class="mp-win-val ${fillCls}">${escHtml(valText)}</span>
              </div>
              <div class="mp-win-track">
                <div class="mp-win-fill ${fillCls}" style="width:${Math.max(2, Math.min(100, barPct))}%"><i class="mp-liquid-wave" aria-hidden="true"></i></div>
              </div>
              ${metaHtml ? `<div class="mp-win-meta">${metaHtml}</div>` : ""}
            </div>
          `;
        }).join("")}
      </div>
    `;
  }

  let dailyHtml = "";
  if (acc.daily && acc.daily.days && acc.daily.days.length > 0) {
    const dUsed = acc.daily.days[0].used;
    dailyHtml = `
      <div class="mp-daily-burn">
        <span>${t("mp_daily_used", { n: dUsed })}</span>
        <span style="color:var(--text-dim);font-size:10px;">刚刚更新</span>
      </div>
    `;
  }

  let balanceHtml = "";
  if (acc.balance != null) {
    let statHtml = "";
    if (acc.balanceTrend && acc.balanceTrend.runsOut) {
      const daysLeft = Math.max(1, Math.round((new Date(acc.balanceTrend.runsOut).getTime() - Date.now()) / (86400 * 1000)));
      statHtml = `按此速度，预计 ${daysLeft} 天后用完`;
    }
    balanceHtml = `
      <div class="mp-balance-box">
        <span class="mp-balance-lbl">${t("mp_balance")}</span>
        <span class="mp-balance-val">${escHtml(acc.balance)}</span>
      </div>
      <div class="mp-trend-stat">
        <span>${statHtml}</span>
        <span style="color:var(--text-dim);font-size:10.5px;">刚刚更新</span>
      </div>
      ${renderSparkline(acc.balanceTrend ? acc.balanceTrend.points : null)}
      <div class="mp-trend-stat" style="font-size:10.5px;color:var(--text-soft);">
        <span><span class="mp-trend-dot"></span>${t("mp_balance")} ${escHtml(acc.balance)} ${(acc.balanceTrend && acc.balanceTrend.perDay != null && !isNaN(acc.balanceTrend.perDay)) ? `· 约每天 $${Number(acc.balanceTrend.perDay).toFixed(2)}` : ""}</span>
      </div>
    `;
  }

  let resetsHtml = "";
  if (acc.resets && acc.resets.count > 0) {
    const untilStr = acc.resets.until ? fmtMonthDayTime(acc.resets.until) : "";
    resetsHtml = `
      <div class="mp-reset-card-badge">
        ${icon("retry", 12)}
        <span>${t("mp_resets_card", { n: acc.resets.count })} ${untilStr ? `· ${untilStr}前有效` : ""}</span>
      </div>
    `;
  }

  let errorHtml = "";
  if (acc.error) {
    errorHtml = `<div class="mp-acc-error">${escHtml(acc.error)}</div>`;
  }

  const sourceBadge = !BOOT.static && nativeMagpieSource === 'all' && acc.machineSource
    ? `<span class="mp-acc-source">${escHtml(magpieSourceLabel(acc.machineSource))}</span>` : "";

  return `
    <div class="mp-account-row">
      ${userDisp || planDisp || sourceBadge ? `
        <div class="mp-acc-head">
          <span class="mp-acc-email ${isMaskedCls}" title="${escAttr(userDisp)}">${escHtml(userDisp)}</span>
          ${sourceBadge}
          ${planDisp ? `<span class="mp-acc-plan">${escHtml(planDisp)}</span>` : ""}
        </div>
      ` : ""}
      ${windowsHtml}
      ${balanceHtml}
      ${dailyHtml}
      ${resetsHtml}
      ${errorHtml}
    </div>
  `;
}

function renderMagpieQuotas(quotas, container) {
  if (!container) return;
  if (!quotas || !quotas.length) {
    container.innerHTML = `<div class="gempty" style="grid-column:1/-1;">${escHtml(t("mp_empty"))}</div>`;
    return;
  }
  const groups = {};
  quotas.forEach(q => {
    const p = q.provider || "other";
    if (!groups[p]) {
      groups[p] = {
        provider: p,
        name: q.name || p,
        items: []
      };
    }
    groups[p].items.push(q);
  });

  const PROV_ORDER = ["antigravity", "agy", "dim", "codex", "grok", "kiro", "workbuddy-ai", "our-free-model", "openrouter", "deepseek"];
  const sortedKeys = Object.keys(groups).sort((a, b) => {
    const ia = PROV_ORDER.indexOf(a) !== -1 ? PROV_ORDER.indexOf(a) : 99;
    const ib = PROV_ORDER.indexOf(b) !== -1 ? PROV_ORDER.indexOf(b) : 99;
    return ia - ib;
  });

  const cardsHtml = sortedKeys.map(p => {
    const g = groups[p];
    const primary = g.items[0];
    const secondaries = g.items.slice(1);
    const hasSec = secondaries.length > 0;
    const provIcon = (p === "antigravity" || p === "agy" ? "spark" : p === "dim" ? "cpu" : p === "codex" ? "bolt" : p === "workbuddy-ai" ? "cpu" : p === "deepseek" ? "spark" : p === "kiro" ? "spark" : p === "grok" ? "bolt" : p === "openrouter" ? "network" : "box");
    const provCol = (p === "antigravity" || p === "agy" ? "#c084fc" : p === "dim" ? "#10b981" : p === "codex" ? "#10b981" : p === "workbuddy-ai" ? "#06b6d4" : p === "deepseek" ? "#3b82f6" : p === "kiro" ? "#8b5cf6" : p === "grok" ? "#e2e8f0" : p === "openrouter" ? "#f59e0b" : "#64748b");
    const pDisplayName = (p === "antigravity" || p === "agy" ? "Antigravity (Gemini & Claude)" : p === "dim" ? "dim" : p === "grok" ? "Grok (SuperGrok)" : g.name);

    // Show a real multiplier when the provider supplies one; otherwise use its plan tier.
    const planLabel = String(primary.plan || '');
    const multiplier = planLabel.match(/\b(\d+)\s*(?:x\b|×(?=\s|$))/i)?.[1];
    const badgeLabel = multiplier ? `${multiplier}×` : planLabel;
    const multiplierBadge = badgeLabel ? `<span class="mp-quota-multiplier" title="${escAttr(planLabel)}">${escHtml(badgeLabel)}</span>` : '';

    return `
      <div class="mp-quota-card" data-provider="${escAttr(p)}">
        <div class="mp-quota-head">
          <div class="mp-quota-provider" style="color:${provCol};">
            ${renderProviderIcon(primary.icon, pDisplayName[0] || '')} <span class="mp-quota-provider-name">${escHtml(pDisplayName)}</span>
            ${multiplierBadge}
          </div>
          ${hasSec ? `
            <button class="mp-expand-btn" data-target="mp-sec-${escAttr(p)}" type="button">
              ${escHtml(t("mp_expand_accounts", { n: secondaries.length }))}
            </button>
          ` : ""}
        </div>
        <div class="mp-primary-account">
          ${renderAccountRow(primary, p)}
        </div>
        ${hasSec ? `
          <div class="mp-secondary-accounts" id="mp-sec-${escAttr(p)}" hidden>
            ${secondaries.map(sec => renderAccountRow(sec, p, true)).join("")}
          </div>
        ` : ""}
      </div>
    `;
  }).join("");

  container.innerHTML = cardsHtml;
}

function renderMagpieUsage(d) {
  const el = $("agent-view-usage");
  if (!el || !d) return;
  curMagpieData = d;

  const kpisEl = $("mp-kpis");
  if (kpisEl && !d.ok) {
    kpisEl.innerHTML = `<div class="gempty">${escHtml(t("mp_not_running"))}</div>`;
  } else if (kpisEl) {
    const totalCalls = d.calls || 0;
    const estCost = fmtCost(d.cost);
    const totalTokens = (d.input || 0) + (d.output || 0) + (d.reasoning || 0) + (d.cache_read || 0);
    const inTokens = d.input || 0;
    const cacheTokens = d.cache_read || 0;
    const cacheHit = (inTokens + cacheTokens > 0)
      ? ((cacheTokens / (inTokens + cacheTokens)) * 100).toFixed(1) + "%"
      : "—";
    const avgTtft = (d.timed && d.timed > 0)
      ? fmtLatency(d.ttft_ms / d.timed)
      : "—";

    kpisEl.innerHTML = `
      <div class="agent-kpi-card mp-kpi-card">
        <div class="agent-kpi-val mp-kpi-val" style="color:var(--c-blue);">${totalCalls.toLocaleString()}</div>
        <div class="agent-kpi-lbl">${escHtml(t("mp_kpi_calls"))}</div>
        <div class="mp-kpi-sub">${d.errors ? `<span style="color:var(--c-red);">${d.errors} ${escHtml(t("mp_errors"))}</span>` : `<span style="color:var(--c-green);">100% OK</span>`}</div>
      </div>
      <div class="agent-kpi-card mp-kpi-card">
        <div class="agent-kpi-val mp-kpi-val" style="color:var(--c-green);">${estCost}</div>
        <div class="agent-kpi-lbl">${escHtml(t("mp_kpi_cost"))}</div>
        <div class="mp-kpi-sub">${d.unpriced ? `${d.unpriced} unpriced` : "USD"}</div>
      </div>
      <div class="agent-kpi-card mp-kpi-card">
        <div class="agent-kpi-val mp-kpi-val">${fmtTokens(totalTokens)}</div>
        <div class="agent-kpi-lbl">${escHtml(t("mp_kpi_tokens"))}</div>
        <div class="mp-kpi-sub" title="${escAttr(t("mp_tokens_sub", { inp: fmtTokens(d.input), out: fmtTokens(d.output), rea: fmtTokens(d.reasoning), cac: fmtTokens(d.cache_read) }))}">
          ↓${fmtTokens(d.input)} · ↑${fmtTokens(d.output)} · ⚡${fmtTokens(d.reasoning)}
        </div>
      </div>
      <div class="agent-kpi-card mp-kpi-card">
        <div class="agent-kpi-val mp-kpi-val" style="color:var(--c-violet);">${cacheHit}</div>
        <div class="agent-kpi-lbl">${escHtml(t("mp_kpi_cache_hit"))}</div>
        <div class="mp-kpi-sub">Hit ${fmtTokens(cacheTokens)}</div>
      </div>
      <div class="agent-kpi-card mp-kpi-card">
        <div class="agent-kpi-val mp-kpi-val" style="color:var(--c-orange);">${avgTtft}</div>
        <div class="agent-kpi-lbl">${escHtml(t("mp_kpi_ttft"))}</div>
        <div class="mp-kpi-sub">${d.timed || 0} samples</div>
      </div>
    `;
  }

  const quotaGrid = $("mp-quota-grid");
  if (quotaGrid) {
    renderMagpieQuotas(d.quotas || [], quotaGrid);
  }

  // The card plots cost for every period; name it for what it shows, and let
  // renderUsageTrend own the whole chart (hover guide, tooltip, keyboard).
  const trendTitle = $("mp-trend-title");
  if (trendTitle) {
    trendTitle.textContent = t("mp_spend_trend");
  }
  const trendSub = $("mp-chart-summary");
  if (trendSub) {
    trendSub.textContent = `${(d.calls || 0).toLocaleString()} reqs · ${fmtCost(d.cost)}`;
  }
  renderUsageTrend(d);

  const agentsList = $("mp-agents-list");
  if (agentsList) {
    const agents = (d.agents || []).slice().sort((a, b) => (b.calls || 0) - (a.calls || 0));
    const totalCalls = d.calls || 1;
    if (!agents.length) {
      agentsList.innerHTML = `<div class="gempty">${escHtml(t("mp_empty"))}</div>`;
    } else {
      agentsList.innerHTML = agents.map(a => {
        const pct = Math.min(100, Math.round(((a.calls || 0) / totalCalls) * 100));
        const totalTokens = (a.input || 0) + (a.output || 0) + (a.reasoning || 0) + (a.cache_read || 0);
        return `
          <div class="mp-item">
            <div class="mp-item-header">
              <span class="mp-item-name">${icon(a.icon || "bolt", 14)} <span>${escHtml(a.name || a.id)}</span></span>
              <span class="mp-item-stats">
                <span style="font-weight:600;color:var(--text-title);">${(a.calls || 0).toLocaleString()}</span>
                <span style="color:var(--c-green);">${fmtCost(a.cost)}</span>
              </span>
            </div>
            <div class="mp-track">
              <div class="mp-track-fill" style="width:${pct}%;"></div>
            </div>
            <div class="mp-item-header" style="font-size:11px;color:var(--text-dim);">
              <span>${fmtTokens(totalTokens)} tk (${fmtTokens(a.input)} in / ${fmtTokens(a.output)} out)</span>
              <span>${a.timed ? `TTFT ${fmtLatency(a.ttft_ms / a.timed)}` : ""} ${a.errors ? `· <span style="color:var(--c-red);">${a.errors} err</span>` : ""}</span>
            </div>
          </div>
        `;
      }).join("");
    }
  }

  const modelsList = $("mp-models-list");
  if (modelsList) {
    const models = (d.models || []).slice().sort((a, b) => (b.calls || 0) - (a.calls || 0));
    const totalCalls = d.calls || 1;
    if (!models.length) {
      modelsList.innerHTML = `<div class="gempty">${escHtml(t("mp_empty"))}</div>`;
    } else {
      modelsList.innerHTML = models.slice(0, 15).map(m => {
        const pct = Math.min(100, Math.round(((m.calls || 0) / totalCalls) * 100));
        const totalTokens = (m.input || 0) + (m.output || 0) + (m.reasoning || 0) + (m.cache_read || 0);
        const spd = fmtSpeed(m.decode_ms, m.decode_out);
        return `
          <div class="mp-item">
            <div class="mp-item-header">
              <span class="mp-item-name" title="${escHtml(m.name || m.id)}">${icon("spark", 13)} <span>${escHtml(m.name || m.id)}</span></span>
              <span class="mp-item-stats">
                <span style="font-weight:600;color:var(--text-title);">${(m.calls || 0).toLocaleString()}</span>
                <span style="color:var(--c-green);">${fmtCost(m.cost)}</span>
              </span>
            </div>
            <div class="mp-track">
              <div class="mp-track-fill" style="width:${pct}%;background:var(--c-violet);"></div>
            </div>
            <div class="mp-item-header" style="font-size:11px;color:var(--text-dim);">
              <span>${escHtml(m.sub || m.provider || "")}</span>
              <span>${fmtTokens(totalTokens)} tk · ${spd !== "—" ? spd : `TTFT ${fmtLatency(m.ttft_ms / (m.timed || 1))}`}</span>
            </div>
          </div>
        `;
      }).join("");
    }
  }

  const accountsGrid = $("mp-accounts-grid");
  if (accountsGrid) {
    const accounts = d.accounts || [];
    if (!accounts.length) {
      accountsGrid.innerHTML = `<div class="gempty" style="grid-column:1/-1;">${escHtml(t("mp_empty"))}</div>`;
    } else {
      accountsGrid.innerHTML = accounts.map(acc => {
        const totalTokens = (acc.input || 0) + (acc.output || 0) + (acc.reasoning || 0) + (acc.cache_read || 0);
        return `
          <div class="mp-account-card">
            <div class="mp-account-top">
              <span class="mp-account-name" title="${escHtml(acc.name || acc.account || "")}">${escHtml(acc.name || acc.account || "Account")}</span>
              <span class="mp-account-badge">${escHtml(acc.provider || "gateway")}</span>
            </div>
            <div class="mp-account-meta">
              <span><b>${(acc.calls || 0).toLocaleString()}</b> reqs</span>
              <span><b>${fmtCost(acc.cost)}</b></span>
              <span>${fmtTokens(totalTokens)} tokens</span>
              ${acc.errors ? `<span style="color:var(--c-red);"><b>${acc.errors}</b> err</span>` : ""}
            </div>
          </div>
        `;
      }).join("");
    }
  }

}

const magpieUsageViewCache = new Map();
async function refreshMagpieUsage(force = false) {
  const container = $("agent-view-usage");
  if (!container || container.hidden) return;
  const kpis = $("mp-kpis");
  const requestedPeriod = curMagpiePeriod;
  const requestedSource = BOOT.static ? 'pve' : nativeMagpieSource;
  if (!BOOT.static) {
    const cacheKey = `${requestedPeriod}:${requestedSource}`;
    const cached = magpieUsageViewCache.get(cacheKey);
    const applyLive = (live) => {
      renderMagpieUsage(live);
      const freshness = $('mp-fresh-time');
      const hosts = (live.sources || [requestedSource]).map(magpieSourceLabel);
      const sampled = live.fetched_at ? new Date(live.fetched_at * 1000).toLocaleString(LOCALE_TAG, {hour:'2-digit', minute:'2-digit'}) : '';
      let text = requestedSource === 'all'
        ? (hosts.length ? t(hosts.length === 2 ? 'hp_usage_both' : 'hp_usage_partial', {hosts:hosts.join(' + '), time:sampled}) : '')
        : `${magpieSourceLabel(requestedSource)}${sampled ? ' · ' + sampled : ''}`;
      if (live.grokSleeping && live.grokLastSeen && requestedSource !== 'pve') {
        text = [text, t('grok_sleeping_cached', {time: formatGrokCachedTime(live.grokLastSeen)})].filter(Boolean).join(' · ');
      }
      sampledInfoText(freshness, text);
    };
    if (cached && !force && Date.now() - cached.at < 30000) {
      applyLive(cached.data);
      return;
    }
    if (cached) applyLive(cached.data);
    else if (kpis && !kpis.children.length) kpis.innerHTML = `<div class="gempty mp-loading">${escHtml(t("a_loading"))}</div>`;
    try {
      const live = await tlGet(`/api/magpie/native/usage/view?period=${encodeURIComponent(requestedPeriod)}&source=${encodeURIComponent(requestedSource)}`);
      if (curMagpiePeriod !== requestedPeriod || nativeMagpieSource !== requestedSource) return;
      if (live && live.ok) {
        magpieUsageViewCache.set(cacheKey, {at: Date.now(), data: live});
        applyLive(live);
        return;
      }
    } catch (_) {}
    if (curMagpiePeriod !== requestedPeriod || nativeMagpieSource !== requestedSource) return;
    if (requestedSource === 'grok-bot') {
      renderMagpieUsage({ok: false, quotas: []});
      sampledInfoText($('mp-fresh-time'), t('mp_source_unavailable', {source: magpieSourceLabel('grok-bot')}));
      return;
    }
  } else if (kpis && !kpis.children.length) {
    kpis.innerHTML = `<div class="gempty mp-loading">${escHtml(t("a_loading"))}</div>`;
  }
  const [machine, snapshot] = await Promise.all([readMachineSnapshot(force), loadStaticMagpieSnapshot(force)]);
  if (curMagpiePeriod !== requestedPeriod) return;
  const page = machineSnapshotPage(machine);
  const data = page?.magpieUsagePeriods?.[requestedPeriod] || (requestedPeriod === 'today' ? page?.magpieUsage : null);
  renderMagpieUsage(data || {ok: false});
  const sameBatch = !data?.stale && machine && machine.generated_at === staticMagpieEnvelope?.generated_at;
  const freshness = $('mp-fresh-time');
  sampledInfoText(freshness, magpieSnapshotFreshnessText(sameBatch ? staticMagpieEnvelope : machine));
  const nativeQuotas = machine && machine.generated_at === staticMagpieEnvelope?.generated_at ? snapshot?.quotas : null;
  const quotas = Array.isArray(nativeQuotas) && nativeQuotas.length ? nativeQuotas :
    (page?.homeQuotas || []).map(quota => ({ ...quota, windows: (quota.windows || [])
      .filter(window => Number.isFinite(window.remaining))
      .map(window => ({ ...window, used: 100 - window.remaining })) }));
  renderMagpieQuotas(quotas, $("mp-quota-grid"));
}

async function loadMagpieRouting(force = false) {
  if (BOOT.static) return BOOT.magpieRouting || { ok: false, routes: [], totals: {} };
  if (!force && magpieRoutingCache && Date.now()/1000 - magpieRoutingCache.fetched_at < 8) return magpieRoutingCache;
  try {
    const r = await tlGet(`/api/magpie/routing${force ? "?refresh=1" : ""}`);
    if (r) { magpieRoutingCache = r; return r; }
  } catch (e) { console.warn("loadMagpieRouting error:", e); }
  return magpieRoutingCache || { ok: false, routes: [], totals: {} };
}


let curRoutingPicked = null;
let routingReqTab = "all";
let routingMaskAccounts = false;

function ruleSummaryText(r) {
  const bits = [];
  if (r.tokens) bits.push(`≥ ${Number(r.tokens).toLocaleString()} tokens`);
  if (r.images) bits.push("has an image");
  if (r.effort) bits.push(r.effort === "on" ? "reasoning on" : `reasoning ≥ ${r.effort}`);
  if (r.agents && r.agents.length) bits.push(r.agents.join(" / "));
  if (r.intent) bits.push(`asks for “${r.intent}”`);
  return bits.join(" · ") || "default rule";
}

function getRoutingModesMap() {
  return {
    "": [t("rt_mode_smart"), t("rt_mode_smart_desc")],
    order: [t("rt_mode_order"), t("rt_mode_order_desc")],
    rotate: [t("rt_mode_rotate"), t("rt_mode_rotate_desc")],
    usage: [t("rt_mode_usage"), t("rt_mode_usage_desc")]
  };
}

function setGlobalAccountsMask(masked) {
  routingMaskAccounts = masked;
  curAccountMasked = masked;
  document.body.classList.toggle("masking", masked);
  const rtMask = $("rtMask");
  if (rtMask) {
    rtMask.setAttribute("aria-pressed", String(masked));
    const sp = rtMask.querySelector("span");
    if (sp) sp.textContent = masked ? t("mp_show_accounts") : t("mp_hide_accounts");
  }
  const btnMask = $("mp-btn-mask");
  if (btnMask) {
    btnMask.classList.toggle("active", masked);
    const lbl = $("mp-mask-label");
    if (lbl) lbl.textContent = masked ? t("mp_show_accounts") : t("mp_mask_toggle");
  }
}

function rtTook(ms) {
  if (ms === undefined || ms === null) return t("rt_ms", { n: 0 });
  return ms < 1000 ? t("rt_ms", { n: Math.round(ms) }) : t("rt_sec", { n: (ms / 1000).toFixed(ms < 10000 ? 1 : 0) });
}


function layoutRoutingWires() {
  const stage = document.querySelector("#rt .rt-stage");
  if (!stage) return;
  const wires = stage.querySelector(".rt-wires");
  const hub = stage.querySelector(".rt-hub");
  const srcs = stage.querySelector(".rt-srcs");
  const list = stage.querySelector(".rt-accts");
  if (!wires || !hub || !srcs || !list) return;

  const r = stage.getBoundingClientRect();
  if (!r.width || !r.height) return;

  const b = (e) => {
    const x = e.getBoundingClientRect();
    return {
      l: x.left - r.left,
      r: x.right - r.left,
      t: x.top - r.top,
      b: x.bottom - r.top,
      cx: (x.left + x.right) / 2 - r.left,
      cy: (x.top + x.bottom) / 2 - r.top
    };
  };

  wires.setAttribute("viewBox", `0 0 ${r.width} ${r.height}`);
  const h = b(hub);
  const low = b(srcs).b;

  const agentNodes = stage.querySelectorAll(".rt-src");
  agentNodes.forEach(node => {
    const wire = node.__wire;
    if (!wire) return;
    const s = b(node);
    const mx = (s.r + h.l) / 2;
    if (h.l > s.r) {
      wire.setAttribute("d", `M${s.r} ${s.cy} C${mx} ${s.cy} ${mx} ${h.cy} ${h.l} ${h.cy}`);
    } else {
      wire.setAttribute("d", `M${s.cx} ${s.b} L${h.cx} ${h.t}`);
    }
  });

  const fromHub = (a) => {
    if (a.l > h.r) {
      const mx = (h.r + a.l) / 2;
      return `M${h.r} ${h.cy} C${mx} ${h.cy} ${mx} ${a.cy} ${a.l} ${a.cy}`;
    }
    const x = a.l - 12, y = Math.max(h.b, low - 8);
    return `M${h.cx} ${h.b} L${h.cx} ${y} C${h.cx} ${y + 22} ${x} ${y + 2} ${x} ${y + 24} L${x} ${a.cy - 10} Q${x} ${a.cy} ${a.l} ${a.cy}`;
  };

  const narrow = false;
  const rowItems = list.querySelectorAll("li:not(.idle)");
  rowItems.forEach(row => {
    const wire = row.__wire;
    if (!wire) return;
    if (narrow) { wire.setAttribute("d", ""); return; }
    wire.setAttribute("d", fromHub(b(row)));
  });
}

// Routing topology is a read-only view of the selected request's actual seats.
let routingGraphObserver = null;
function renderMagpieGraph(route, data) {
  const box=$('rt');if(!box || !route)return;
  const group=route.group || (data.groups || []).find(g=>'group/'+g.id===route.model);
  const mode=getRoutingModesMap()[group?.routing || ''] || getRoutingModesMap()[''];
  const graph=document.createElement('section');graph.className='mp-routing-graph';
  const order=route.order || [],tries=route.tries || [];
  const seatKey=x=>(x.id || '')+'\u0000'+(x.model || '');
  graph.innerHTML=`<div class="rt-top"><div class="rt-what"><b>${escHtml(group?.name || group?.id || route.provider || '—')}</b> · ${escHtml(t('rt_routing_group_label'))} · ${escHtml(t('rt_unit_enabled',{n:order.filter(w=>!w.fallback).length}))}</div><p class="rt-mode">${escHtml(mode[1])}</p></div><div class="mp-graph-scroll"><div class="rt-stage"><svg class="rt-wires" aria-hidden="true"></svg><div class="rt-srcs"><div class="rt-node rt-src"><span class="rt-ic">${renderProviderIcon(route.agent || 'generic')}</span><b>${escHtml(route.agent || '—')}</b><small>${escHtml(route.model || '—')}</small></div></div><div class="rt-node rt-hub"><svg viewBox="0 0 44 44" class="rt-bird" aria-hidden="true"><use href="#bird"></use></svg><b>magpie</b><small>${escHtml(t('rt_gateway'))}</small><span class="mp-policy-label">${escHtml(mode[0])}</span></div><ol class="rt-accts"></ol></div></div>`;
  const stage=graph.querySelector('.rt-stage'),wires=stage.querySelector('.rt-wires');
  const NS='http://www.w3.org/2000/svg';
  function wire(node,on){const path=document.createElementNS(NS,'path');if(on){path.classList.add('live');path.style.setProperty('--agent','var(--c-blue)');}wires.appendChild(path);node.__wire=path;return path;}
  wire(stage.querySelector('.rt-src'),true);
  for(const seat of order){
    const attempt=tries.find(tr=>seatKey(tr)===seatKey(seat)) || tries.find(tr=>tr.id && tr.id===seat.id);
    const answered=attempt?.done && attempt.status>=200 && attempt.status<400;
    const trying=attempt && !attempt.done;
    const row=document.createElement('li');
    row.classList.toggle('on',!!(answered || trying));row.classList.toggle('rest',!!seat.rest);
    const remaining=typeof seat.used==='number'?Math.max(0,Math.min(100,100-seat.used)):null;
    const label=trying?mpRouteStatus(attempt):answered?t('rt_answered'):seat.rest?t('rt_resting'):remaining!==null?t('rt_remain_pct',{n:Math.round(remaining)}):seat.kind==='key'?t('rt_one_key'):t('rt_ready');
    row.innerHTML=`<i class="dot"></i><b><span class="ic">${renderProviderIcon(seat.icon || seat.provider || 'generic')}</span><span class="who pii">${escHtml(seat.who || seat.name || seat.provider || '—')}</span>${seat.plan?`<small>${escHtml(seat.plan)}</small>`:''}<code class="mdl">${escHtml(seat.model || '—')}</code>${seat.fallback?`<small class="fb">${escHtml(t('rt_fallback'))}</small>`:''}</b><em>${escHtml(label)}</em>${remaining!==null?`<div class="bar"><i style="width:${remaining}%"></i></div>`:''}`;
    const path=wire(row,answered || (!BOOT.static && trying));
    row.addEventListener('mouseenter',()=>path.classList.add('lit'));
    row.addEventListener('mouseleave',()=>path.classList.remove('lit'));
    stage.querySelector('.rt-accts').appendChild(row);
  }
  if(!order.length)stage.querySelector('.rt-accts').innerHTML=`<li class="idle">${escHtml(t('mp_empty'))}</li>`;
  box.querySelector('.mp-route-stats')?.before(graph);
  routingGraphObserver?.disconnect();
  if(window.ResizeObserver){routingGraphObserver=new ResizeObserver(()=>requestAnimationFrame(layoutRoutingWires));routingGraphObserver.observe(stage);}
  requestAnimationFrame(layoutRoutingWires);
}

// Read-only Magpie snapshots. No configuration is mutated in the browser.
function mpRouteStatus(route) {
  if (!route.done) return t('rt_answering');
  return route.status ? `HTTP ${route.status}` : '—';
}
function mpValue(value, format = String) {
  return value === undefined || value === null ? '—' : format(value);
}
function mpGroupSnapshot(group) {
  const mode=getRoutingModesMap()[group.routing || '']?.[0] || group.routing || '—';
  return `<details class="mp-config-item"><summary><b>${escHtml(group.name || group.id)}</b><span>${(group.members || []).length} ${escHtml(t('mp_models_label'))}</span></summary>
    <div class="mp-config-body"><code>group/${escHtml(group.id || group.name)}</code><p>${escHtml(t('rt_routing_lbl'))}: ${escHtml(mode)}${group.affinity?' · '+escHtml(group.affinity):''}</p>
    <ul>${(group.members || []).map(m=>`<li><code>${escHtml(m)}</code></li>`).join('')}</ul>
    ${(group.rules || []).length?`<h4 class="title-with-icon">${icon('checklist', 14)} ${escHtml(t('rt_rules_lbl'))}</h4><ul>${group.rules.map(r=>`<li>${escHtml(ruleSummaryText(r))} → <code>${escHtml(r.use || '—')}</code></li>`).join('')}</ul>`:''}</div></details>`;
}
function renderMagpieRouting(data) {
  const box=$('rt'),more=$('rtMore');if(!box || !data)return;
  curMagpieRoutingData=data;
  const mask=$('rtMask');
  if(mask && !mask.dataset.bound){mask.dataset.bound='1';mask.onclick=()=>setGlobalAccountsMask(!routingMaskAccounts);}
  const routes=(data.routes || []).filter(r=>!BOOT.static || r?.done === true).slice().sort((a,b)=>(Number(b.seq)||0)-(Number(a.seq)||0)), totals=data.totals || {};
  const failed=r=>r.done && Number(r.status)>=400;
  const visible=routes.filter(r=>routingReqTab!=='errors' || failed(r));
  const picked=visible.find(r=>curRoutingPicked && r.seq===curRoutingPicked.seq && r.id===curRoutingPicked.id) || visible[0];
  const stats=[['rt_stat_requests',totals.requests],['rt_stat_rerouted',totals.rerouted],['rt_stat_errors',totals.errors]];
  const listScroll=box.querySelector('.mp-route-rows')?.scrollTop || 0;
  const sampled = monitorTime(data.fetched_at);
  box.innerHTML=`<div class="mp-observer-note"><span>${escHtml(t('mp_readonly'))}</span><span>${data.stale?'⚠ '+escHtml(t('pr_stale'))+' · ':''}${sampled ? `${escHtml(t('hp_route_snapshot_note'))} ${sampled}` : ''}</span></div>
    <div class="mp-route-stats">${stats.map(([key,value])=>`<div class="mp-stat"><strong>${mpValue(value,n=>Number(n).toLocaleString(LOCALE_TAG))}</strong><span>${escHtml(t(key))}</span></div>`).join('')}</div>
    ${!data.ok?`<div class="gempty">${escHtml(t('a_fail',{e:'Magpie'}))}</div>`:`<div class="mp-route-columns"><section class="mp-route-list"><div class="mp-section-title"><h3 class="title-with-icon">${icon('clock', 15)} ${escHtml(t('mp_recent_requests'))}</h3><div class="filters"><button type="button" class="chip ${routingReqTab==='all'?'active':''}" data-mp-filter="all">${escHtml(t('pr_all'))}</button><button type="button" class="chip ${routingReqTab==='errors'?'active':''}" data-mp-filter="errors">${escHtml(t('mp_errors'))}</button></div></div>
    <div class="mp-route-rows">${visible.length?visible.map((r,index)=>`<button type="button" class="mp-request-row ${r===picked?'active':''}" aria-pressed="${r===picked}" data-mp-route="${index}"><span class="mp-request-meta"><span>#${escHtml(r.seq ?? '—')} · ${escHtml(r.agent || '—')}</span><time>${escHtml(r.time?new Date(r.time).toLocaleTimeString(LOCALE_TAG):'—')}</time></span><b>${escHtml(r.served || r.model || '—')}</b><span class="mp-request-meta"><span>${escHtml(r.provider || '—')}</span><span class="${failed(r)?'t-red':''}">${escHtml(mpRouteStatus(r))}</span></span></button>`).join(''):`<div class="gempty">${escHtml(t('mp_empty'))}</div>`}</div></section>
    <section class="mp-route-detail">${picked?mpRouteDetail(picked):`<div class="gempty">${escHtml(t('mp_empty'))}</div>`}</section></div>`}`;
  box.querySelectorAll('[data-mp-filter]').forEach(b=>b.addEventListener('click',()=>{routingReqTab=b.dataset.mpFilter;curRoutingPicked=null;renderMagpieRouting(curMagpieRoutingData);}));
  if(data.ok && picked) renderMagpieGraph(picked,data);
  const requestList=box.querySelector('.mp-route-rows');if(requestList)requestList.scrollTop=listScroll;
  box.querySelectorAll('[data-mp-route]').forEach(b=>b.addEventListener('click',()=>{curRoutingPicked=visible[Number(b.dataset.mpRoute)];renderMagpieRouting(curMagpieRoutingData);if(isMobile())requestAnimationFrame(()=>{applyPagesX(false);const main=document.querySelector('main'),detail=box.querySelector('.mp-route-detail');if(main && detail)main.scrollTop+=detail.getBoundingClientRect().top-main.getBoundingClientRect().top-12;});}));
  if(more){more.innerHTML=`<div class="mp-config-grid"><section><h3 class="title-with-icon">${icon('branch', 15)} ${escHtml(t('rt_groups_title'))}</h3>${(data.groups || []).map(mpGroupSnapshot).join('') || `<div class="gempty">${escHtml(t('mp_empty'))}</div>`}</section><section><h3 class="title-with-icon">${icon('provider_pool', 15)} ${escHtml(t('rt_pools_title'))}</h3>${(data.pools || []).map(p=>`<details class="mp-config-item"><summary><b>${escHtml(p.name || p.provider)}</b><span>${(p.who || []).length} ${escHtml(t('mp_accounts_label'))}</span></summary><div class="mp-config-body"><p>${escHtml(t('rt_routing_lbl'))}: ${escHtml(getRoutingModesMap()[p.routing || '']?.[0] || p.routing || '—')}</p><p>${escHtml(t('rt_stays_lbl'))}: ${escHtml(p.affinity || '—')}</p><ul>${(p.who || []).map(w=>`<li class="pii">${escHtml(w)}</li>`).join('')}</ul></div></details>`).join('') || `<div class="gempty">${escHtml(t('mp_empty'))}</div>`}</section></div>`;}
}
function mpRouteDetail(route) {
  const input=typeof route.tokens==='object' ? route.tokens?.input : route.tokens;
  const output=route.out;
  const metrics=[['mp_duration',route.ms,v=>rtTook(v)],['mp_first_token',route.ttft,v=>rtTook(v)],['mp_input',input,fmtTokens],['mp_output',output,fmtTokens],['mp_reasoning',route.reasoning,fmtTokens],['mp_cost',route.priced?route.cost:null,fmtCost]];
  const tries=route.tries || [], prompt=route.prompt || {};
  return `<header class="mp-request-head"><div class="mp-request-meta"><b>#${escHtml(route.seq ?? '—')} · ${escHtml(route.agent || '—')}</b><span>${escHtml(mpRouteStatus(route))}</span></div><h3 class="title-with-icon">${icon('code', 15)} ${escHtml(route.served || route.model || '—')}</h3><p>${escHtml(route.provider || '—')} · ${escHtml(route.time?new Date(route.time).toLocaleString(LOCALE_TAG):'—')}</p></header>
    <dl class="mp-metrics">${metrics.map(([key,value,format])=>`<div><dt>${escHtml(t(key))}</dt><dd>${escHtml(mpValue(value,format))}</dd></div>`).join('')}</dl>
    <details class="mp-detail-section" open><summary>${escHtml(t('mp_attempts'))} (${tries.length})</summary><ol class="mp-attempts">${tries.map(tr=>{const seat=(route.order || []).find(w=>w.id===tr.id && w.model===tr.model) || (route.order || []).find(w=>w.id===tr.id) || {};return `<li><div><b>${escHtml(tr.served || tr.model || '—')}</b><span>${escHtml(mpRouteStatus(tr))} · ${escHtml(mpValue(tr.ms,rtTook))}</span></div><small class="pii">${escHtml(seat.who || tr.id || '—')}</small>${tr.error?`<p class="t-red">${escHtml(tr.error)}</p>`:''}</li>`;}).join('') || `<li>${escHtml(t('mp_empty'))}</li>`}</ol></details>
    ${prompt.parts?.length?`<details class="mp-detail-section"><summary>${escHtml(t('rt_ctx_content'))} · ${mpValue(prompt.tokens,fmtTokens)} tokens</summary><div class="mp-context-parts">${prompt.parts.map(part=>`<details><summary>${escHtml(T['rt_tab_'+({system:'sys'}[part.kind] || part.kind)] || part.kind)} · ${mpValue(part.tokens,fmtTokens)}</summary><ul>${(part.items || []).map(item=>`<li><span>${escHtml(item.name || item.kind || '—')}</span><span>${mpValue(item.tokens,fmtTokens)}</span></li>`).join('')}</ul></details>`).join('')}</div></details>`:''}
    ${(route.order || []).length?`<details class="mp-detail-section"><summary>${escHtml(t('mp_candidate_accounts'))} (${route.order.length})</summary><ul class="mp-context-parts">${route.order.map(w=>`<li><span class="pii">${escHtml(w.who || w.id || '—')}</span><code>${escHtml(w.model || '—')}</code></li>`).join('')}</ul></details>`:''}`;
}

function nativeMagpieTheme() { return document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light'); }
function nativeMagpiePost(view,message) { view?.magpieControl?.(message); }
function staticMagpieEmpty() {
  return t("mp_snapshot_empty") || t('mp_empty');
}
function staticRoutingFallback(machine) {
  const page = machineSnapshotPage(machine), routing = page?.magpieRouting;
  const routes = Array.isArray(routing?.routes) ? routing.routes.filter(row => row && row.done === true) : [];
  if (!routing?.ok || !routes.length) return null;
  const at = Number(routing.fetched_at || machine?.generated_at);
  return {
    stale:true,
    trace:{mine:true, seq:Math.max(0,...routes.map(row=>Number(row.seq)||0)),
      now:Number.isFinite(at)&&at>0?new Date(at*1000).toISOString():new Date().toISOString(),
      routes, totals:routing.totals||{}, stale:true},
    days:[],groups:{groups:[],pools:[],models:[],deciders:[]},providers:{providers:[]},
    usage:{},state:{agents:[],clients:[],settings:{}},settings:{},quotas:[],ranges:{},ledgers:{}
  };
}
function renderStaticRoutingGroups(host) {
  const groups = BOOT.magpieGroupPreview || [];
  if (!groups.length) {
    host.innerHTML = `<p class="gempty">${escHtml(t('mp_snapshot_empty'))}</p>`;
    return;
  }
  if (host.magpieGroupPreview === groups) return;
  host.magpieGroupPreview = groups;
  const modes = t('mp_group_modes').split('|');
  const modeIds = ['', 'order', 'drain', 'rotate', 'usage', 'pace', 'free', 'fast', 'cheap', 'expiring', 'weight', 'manual'];
  const number = n => Number(n).toLocaleString(LOCALE_TAG);
  const iconNames = {codex:'codex-color.svg',openai:'openai.svg',deepseek:'deepseek-color.svg',
    'coding-tu-zi':'openai.svg',kiro:'kiro-color.svg',grok:'grok.svg',
    'workbuddy-ai':'workbuddy-color.svg',opencode:'opencode.svg',
    antigravity:'antigravity-color.svg',qoder:'qoder.svg'};
  const providerIcon = member => {
    const provider = String(member.name || '').split('/')[0].toLowerCase();
    const filename = iconNames[provider];
    if (!filename) return `<span class="mp-group-avatar mp-group-avatar-generic" aria-hidden="true">${icon('branch', 14)}</span>`;
    return `<span class="mp-group-avatar" aria-hidden="true"><img src="/static/icons/${filename}" alt="" loading="lazy"></span>`;
  };
  host.innerHTML = `<div class="mp-group-preview">
    <p class="page-hint">${escHtml(t('mp_group_preview_hint'))}</p>
    ${groups.map(group => {
      const mode = modes[modeIds.indexOf(group.routing)] || modes[0];
      const state = group.disabled ? t('extensions_stopped') : group.ready === true ? t('extensions_online') : group.ready === false ? t('extensions_offline') : '';
      const rules = group.rules.map(rule => {
        const conditions = [rule.tokens && `≥ ${number(rule.tokens)} tokens`, rule.images && t('mp_group_image'),
          rule.effort && `${t('mp_group_effort')} ≥ ${rule.effort}`, rule.compact && t('mp_group_compact'),
          rule.privateConditions && t('mp_group_private_conditions')].filter(Boolean);
        const targets = [rule.pause && t('m_pause'), ...rule.targets, rule.useEffort && `${t('mp_group_effort')}: ${rule.useEffort}`].filter(Boolean);
        return `<li>${escHtml(conditions.join(' · ') || '—')} → <strong>${escHtml(targets.join(' → ') || '—')}</strong></li>`;
      }).join('');
      const members = group.members || [];
      const enabled = members.filter(member => !member.off);
      const shown = members.slice(0, 3);
      return `<details class="mp-group-preview-card">
        <summary><span class="mp-group-avatars">${shown.map(providerIcon).join('')}${members.length > 3 ? `<small>+${members.length - 3}</small>` : ''}</span>
          <span class="mp-group-summary"><strong>${escHtml(group.name)}</strong><code>group/${escHtml(group.name)}</code>
            <span class="mp-group-sub">${escHtml(enabled.slice(0, 2).map(member => member.name).join(' → ') || t('mp_snapshot_empty'))}${enabled.length > 2 ? ` · +${enabled.length - 2}` : ''}</span></span>
          <span class="mp-group-status">${escHtml(mode)} · ${enabled.length}/${members.length}${state ? ' · ' + escHtml(state) : ''}</span></summary>
        <div class="mp-group-preview-body"><h3>${escHtml(t('mp_group_member_order'))}</h3>
          ${members.length ? `<ol>${members.map(member => `<li>${providerIcon(member)}<code>${escHtml(member.name)}</code><small>${[member.weight != null && t('mp_group_weight', {n: number(member.weight)}), member.off ? t('extensions_stopped') : member.selected && t('mp_group_selected')].filter(Boolean).map(escHtml).join(' · ')}</small></li>`).join('')}</ol>` : '<p>—</p>'}
          ${rules.length ? `<h3>${escHtml(t('mp_group_rules'))}</h3><ol>${rules}</ol>` : ''}
        </div></details>`;
    }).join('')}</div>`;
}

function syncNativeUsageSummary(host, selection) {
  let summary = host.querySelector(':scope > .magpie-source-summary');
  const shouldShow = !BOOT.static && selection === 'all' && curUsageTab === 'magpie-usage';
  if (!shouldShow) {
    if (summary) summary.hidden = true;
    return;
  }
  if (!summary) {
    summary = document.createElement('section');
    summary.className = 'magpie-source-summary';
    host.prepend(summary);
  }
  summary.hidden = false;
  const request = String(Date.now());
  summary.dataset.request = request;
  if (!summary.querySelector('.mp-kpis')) summary.textContent = t('a_loading');
  tlGet('/api/magpie/native/usage/summary?source=all').then(data => {
    if (summary.dataset.request !== request || nativeMagpieSource !== 'all' || curUsageTab !== 'magpie-usage') return;
    const warnings = (data?.unavailable || []).map(name => t('mp_source_unavailable', {source:magpieSourceLabel(name)}));
    if (data?.differentDays) warnings.push(t('mp_source_different_days'));
    summary.innerHTML = `<h3>${escHtml(t('mp_source_today'))}</h3>` +
      (data?.ok ? `<div class="agent-kpi-grid mp-kpis">${magpieKpisHtml(data)}</div>` : '') +
      (warnings.length ? `<p role="status">${warnings.map(escHtml).join(' · ')}</p>` : '');
  }).catch(() => {
    if (summary.dataset.request === request && nativeMagpieSource === 'all') {
      summary.textContent = t('mp_source_unavailable', {source:magpieSourceLabel('all')});
    }
  });
}

async function ensureNativeMagpie(view,refresh=false) {
  const routing = view === 'routing';
  const groups = view === 'groups';
  const host=$(routing?'agent-view-routing':groups?'agent-view-groups':'agent-view-magpie-usage');if(!host)return;
  if (groups && (BOOT.static || BOOT.readonly)) {
    renderStaticRoutingGroups(host);
    return;
  }
  if (BOOT.static && routing) {
    $('btn-atab-routing')?.querySelector('span')?.replaceChildren(t('hp_route_snapshot_title'));
  }
  const useSnapshot = BOOT.static;
  syncMagpieSourceSwitchers();
  let snapshot = null, usingRouteFallback = false, snapshotPromise = null;
  if (useSnapshot && BOOT.static && routing) {
    const magpieUrl = sharedSnapshotUrl('magpie');
    const cachedMagpie = publicSnapshotState.magpie || (magpieUrl ? await readPersistentSnapshot('magpie', magpieUrl) : null);
    if (cachedMagpie) snapshot = await loadStaticMagpieSnapshot(refresh);
    else {
      snapshotPromise = loadStaticMagpieSnapshot(refresh);
      const outcome = await Promise.race([
        snapshotPromise.then(value => ({kind:'magpie', value})),
        readMachineSnapshot().then(value => ({kind:'machine', value})),
      ]);
      if (outcome.kind === 'magpie') snapshot = outcome.value;
      else {
        snapshot = staticRoutingFallback(outcome.value);
        usingRouteFallback = !!snapshot;
        if (!snapshot) snapshot = await snapshotPromise;
      }
    }
  } else snapshot = useSnapshot ? await loadStaticMagpieSnapshot(refresh) : null;
  if (useSnapshot && !snapshot) {
    if (view==='usage' && curUsageTab === 'magpie-usage') {
      const page = machineSnapshotPage(await readMachineSnapshot());
      const data = page?.magpieUsagePeriods?.all?.ok ? page.magpieUsagePeriods.all : page?.magpieUsage;
      if (data?.ok && (data.calls || data.agents?.length || data.models?.length)) {
        const ranking=(rows,label)=>`<section class="mp-column-card"><h4 class="title-with-icon">${icon(label === 'mp_agent_ranking' ? 'bot' : 'spark', 14)} ${escHtml(t(label))}</h4><div class="mp-list">${(rows||[]).slice(0,12).map(row=>`<div class="mp-item"><span>${escHtml(row.name||row.model||row.id||'—')}</span><b>${Number(row.calls||0).toLocaleString()}</b></div>`).join('')}</div></section>`;
        host.innerHTML=`<div class="agent-kpi-grid mp-kpis">${magpieKpisHtml(data)}</div><div class="mp-grid-columns">${ranking(data.agents,'mp_agent_ranking')}${ranking(data.models,'mp_model_ranking')}</div>`;
        return;
      }
    }
    host.innerHTML=`<div class="gempty">${escHtml(staticMagpieEmpty())}</div>`;
    return;
  }
  const selection = BOOT.static ? 'pve' : nativeMagpieSource;
  if (view === 'usage') syncNativeUsageSummary(host, selection);
  function mount(registry, source, extra = false) {
    let component = registry[view];
    if (!component || component.parentNode !== host) {
      component = document.createElement('section');
      component.className = 'magpie-native-view' + (view === 'usage' ? ' magpie-native-usage' : '');
      component.id = 'magpie-native-' + view + (extra ? '-remote' : '');
      registry[view] = component;
      if (view === 'usage' && BOOT.static) {
        const freshness = document.createElement('p'); freshness.className = 'magpie-snapshot-freshness'; freshness.id = 'magpie-native-freshness';
        freshness.setAttribute('role','note'); host.replaceChildren(freshness);
      }
      host.append(component);
      new IntersectionObserver(entries => {
        for (const entry of entries) nativeMagpiePost(component, {type:'svc-magpie-active',active:entry.isIntersecting});
      }).observe(component);
    }
    const bannerId = component.id + '-source';
    let banner = host.querySelector('#' + bannerId);
    if (!BOOT.static && !banner) {
      banner = document.createElement('div');
      banner.id = bannerId;
      banner.className = 'magpie-source-banner';
      component.before(banner);
    }
    const editable = groups && selection === 'pve' && source === 'pve';
    if (banner) {
      const gw = currentGrokWakeState();
      const grokSleeping = source === 'grok-bot' && !!gw?.peer?.sleeping;
      const showBanner = !BOOT.static && (selection === 'all' || (groups && source !== 'pve') || grokSleeping);
      banner.hidden = !showBanner;
      if (showBanner) {
        const notes = [];
        if (grokSleeping) {
          const ct = formatGrokCachedTime(gw.peer.lastSeenAt);
          notes.push(ct ? t('grok_sleeping_cached', { time: ct }) : t('grok_sleeping_short'));
        }
        if (groups && !editable) notes.push(t('st_readonly'));
        const note = notes.length ? `<small>${escHtml(notes.join(' · '))}</small>` : '';
        const wakeInline = grokSleeping
          ? `<button type="button" class="grok-wake-inline" data-grok-wake="${gw?.configured ? 'trigger' : 'config'}">${icon('bolt', 12)}<span>${escHtml(t('grok_wake_btn'))}</span></button>`
          : '';
        banner.innerHTML = `<span>${icon('server', 13)} ${escHtml(magpieSourceLabel(source))}</span>${note}${wakeInline}`;
        const inlineBtn = banner.querySelector('.grok-wake-inline');
        if (inlineBtn) inlineBtn.addEventListener('click', () => handleGrokWakeAction(inlineBtn.dataset.grokWake, inlineBtn));
      }
    }
    component.hidden = false;
    component.setAttribute('aria-label', t(routing?'agent_sub_routing':groups?'agent_sub_groups':'agent_sub_magpie_usage') + ' · ' + magpieSourceLabel(source));
    if (!component.magpieReady || component.magpieSource !== source || component.magpieEditable !== editable || component.magpieSnapshot !== snapshot || (refresh && !useSnapshot)) {
      component.textContent = t('a_loading');
      component.magpieSource = source;
      component.magpieEditable = editable;
      component.magpieSnapshot = snapshot;
      component.magpieMachineFallback = usingRouteFallback;
      const ready = window.mountSvcMagpie(component, {view, groupEditor:editable, source, lang:LANG, theme:nativeMagpieTheme(), snapshot,
        onUnavailable: unavailable => { if (component.magpieReady === ready) component.textContent = unavailable ? t('mp_source_unavailable', {source:magpieSourceLabel(source)}) : ''; },
        showSnapshotFlow:BOOT.static && routing, usageTab:view==='usage'?NATIVE_USAGE_TABS[curUsageTab]:undefined});
      component.magpieReady = ready;
      ready.then(() => {
        if (component.magpieReady !== ready) return;
        nativeMagpiePost(component, {type:'svc-magpie-active',active:!!component.getClientRects().length});
        if (view === 'usage') nativeMagpiePost(component, {type:'svc-magpie-usage-tab', tab:NATIVE_USAGE_TABS[curUsageTab]});
      }).catch(error => {
        if (component.magpieReady !== ready) return;
        component.magpieReady = null;
        component.textContent = t('mp_source_unavailable', {source:magpieSourceLabel(source)});
      });
    }
    return component;
  }
  const component = mount(nativeMagpieViews, selection === 'all' ? 'pve' : selection);
  const remote = selection === 'all' ? mount(nativeMagpieExtra, 'grok-bot', true) : nativeMagpieExtra[view];
  if (remote && selection !== 'all') {
    remote.hidden = true;
    const banner = host.querySelector('#' + remote.id + '-source');
    if (banner) banner.hidden = true;
  }
  const freshness = host.querySelector('#magpie-native-freshness');
  if (freshness) {
    const text = magpieSnapshotFreshnessText();
    freshness.textContent = text;
    freshness.hidden = !text;
  }
  if (usingRouteFallback) snapshotPromise.then(fresh => {
    if (fresh && component.magpieSnapshot === snapshot) {
      component.magpieSnapshot = null;
      component.magpieReady = null;
      ensureNativeMagpie(view).catch(() => {});
    }
  }).catch(() => {});
  return Promise.allSettled([component.magpieReady, ...(selection === 'all' && remote ? [remote.magpieReady] : [])]);
}
window.addEventListener('pagehide',()=>allNativeMagpieViews().forEach(view=>view.magpieDispose?.()));
new MutationObserver(()=>allNativeMagpieViews().forEach(view=>nativeMagpiePost(view,{type:'svc-magpie-theme',theme:nativeMagpieTheme()}))).observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
async function refreshMagpieRouting(force=false) { ensureNativeMagpie('routing',force); }

async function loadMagpieProviders(force = false) {
  return await tlGet(`/api/magpie/native/providers?source=${encodeURIComponent(nativeMagpieSource)}`).catch(error => {
    console.warn('loadMagpieProviders error:', error);
    return {ok:false,providers:[],presets:{}};
  });
}

const ICON_ALIASES = {
  "codex": "codex-color",
  "claude": "claude-color",
  "claudecode": "claudecode-color",
  "deepseek": "deepseek-color",
  "gemini": "gemini-color",
  "geminicli": "geminicli-color",
  "qwen": "qwen-color",
  "zhipu": "zhipu-color",
  "volcengine": "volcengine-color",
  "stepfun": "stepfun-color",
  "siliconcloud": "siliconcloud-color",
  "together": "together-color",
  "antigravity": "antigravity-color",
  "minimax": "minimax-color",
  "mistral": "mistral-color",
  "modelscope": "modelscope-color",
  "kiro": "kiro-color",
  "workbuddy": "workbuddy-color",
  "workbuddy-ai": "workbuddy-color",
  "ai302": "ai302-color",
  "aihubmix": "aihubmix-color",
  "baiducloud": "baiducloud-color",
  "bedrock": "bedrock-color",
  "huaweicloud": "huaweicloud-color",
  "tencentcloud": "tencentcloud-color",
  "cherryin": "cherryin-color"
};

// 图标文件是否真实存在(BOOT.iconFiles 由服务端列出 static/icons/); 清单缺失时保留旧行为
function iconFileExists(iconName) {
  const files = (window.__BOOT__ && window.__BOOT__.iconFiles) || [];
  if (!files.length) return true;
  let name = String(iconName || "").trim();
  if (name.startsWith("file:")) name = name.slice(5);
  let ext = "";
  const m = name.match(/\.([a-z0-9]+)$/i);
  if (m) { ext = m[1].toLowerCase(); name = name.slice(0, -m[0].length); }
  if (ICON_ALIASES[name]) { name = ICON_ALIASES[name]; ext = "svg"; }
  return files.includes(name + (ext ? "." + ext : ".svg"));
}

// 配额卡头部图标: 优先 provider 图标文件, 本地字符 glyph (spark/cpu…) 或文件缺失时回退字符图
function providerFileUrl(iconName) {
  let name = String(iconName || "").trim();
  let ext = "";
  if (name.startsWith("file:")) name = name.slice(5);
  const m = name.match(/\.([a-z0-9]+)$/i);
  if (m) { ext = m[1].toLowerCase(); name = name.slice(0, -m[0].length); }
  if (ICON_ALIASES[name]) name = ICON_ALIASES[name];
  return "/static/icons/" + name + (ext ? "." + ext : ".svg");
}

const PROV_GENERIC_SPAN = `<span class="mp-icon-generic"><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M8 2.2 13.2 5.1v5.8L8 13.8 2.8 10.9V5.1Z"></path><path d="M8 8v5.8"></path><path d="M2.8 5.1 8 8l5.2-2.9"></path></svg></span>`;

function renderProviderIcon(iconName, fallbackChar = "") {
  if (!iconName || iconName === "generic" || !iconFileExists(iconName)) {
    return PROV_GENERIC_SPAN;
  }
  let name = String(iconName).toLowerCase().trim();
  if (name.startsWith("file:")) {
    name = name.slice(5);
  }
  let ext = "";
  const em = name.match(/\.(svg|png|webp)$/);
  if (em) { ext = em[1].toLowerCase(); name = name.slice(0, -em[0].length); }
  if (ICON_ALIASES[name]) {
    name = ICON_ALIASES[name];
    ext = "svg";
  }
  const path = "/static/icons/" + name + (ext ? "." + ext : ".svg");
  // onerror 属性用双引号包裹, 内部 HTML 的双引号必须转义为 &quot;
  const fallbackAttr = PROV_GENERIC_SPAN.replace(/"/g, "&quot;");
  return `<img src="${escAttr(path)}" alt="" onerror="this.onerror=null;this.outerHTML='${fallbackAttr}';" />`;
}

let providerSwitchBusy = false;
async function switchMagpieProvider(button) {
  if (providerSwitchBusy || BOOT.static || BOOT.readonly) return;
  const id = button.dataset.providerSwitch;
  const provider = curMagpieProvidersData?.providers?.find(p => p.id === id);
  if (!provider) return;
  providerSwitchBusy = true;
  button.disabled = true;
  try {
    const enabled = !!provider.off;
    if (!enabled && !await uiConfirm(t('mp_provider_confirm_off', {name:provider.name || id}))) return;
    const response = await apiPost('/api/magpie/providers/switch', {id, enabled});
    const result = await response.json();
    if (!response.ok || result.ok !== true || result.enabled !== enabled) throw new Error();
    const updated = {...curMagpieProvidersData, providers:curMagpieProvidersData.providers.map(p => p.id === id ? {...p, off:!enabled} : p)};
    magpieProvidersCache = null;
    renderMagpieProviders(updated);
    const fresh = await loadMagpieProviders(true);
    if (fresh?.ok && !fresh.stale) renderMagpieProviders(fresh);
  } catch (_) {
    uiNotice(t('mp_provider_switch_failed'));
    const fresh = await loadMagpieProviders(true);
    if (fresh) renderMagpieProviders(fresh);
  } finally {
    providerSwitchBusy = false;
    if (button.isConnected) button.disabled = false;
  }
}

function renderMagpieProviders(data) {
  const el = $("agent-view-providers");
  if (!el || !data) return;
  curMagpieProvidersData = data;

  const listEl = $("mp-providers-list");
  if (!listEl) return;

  const provs = data.providers || [];
  if (!listEl.dataset.switchBound && !BOOT.static && !BOOT.readonly) {
    listEl.dataset.switchBound = '1';
    listEl.addEventListener('click', e => {
      const button = e.target.closest('[data-provider-switch]');
      if (button) switchMagpieProvider(button);
    });
  }

  if (!provs.length) {
    listEl.innerHTML = `<div class="gempty" style="padding:32px 16px;">${escHtml(t("mp_empty"))}</div>`;
    return;
  }

  listEl.innerHTML = provs.map(pv => {
    const isOff = !!pv.off;
    const acc = pv.account || {};
    const user = acc.user || "";
    const plan = acc.plan || "";
    const activeModels = (pv.active_models_count !== undefined)
      ? pv.active_models_count
      : (pv.models ? pv.models.filter(m => m.on).length : 0);
    const modelsText = t("mp_models_count", { n: activeModels });

    let subText = "";
    if (user) {
      subText = t("mp_signed_in_as", { user: `<span class="pii">${escHtml(user)}</span>` }) + " · " + modelsText;
    } else if (pv.host) {
      subText = `<span class="pii">${escHtml(pv.host)}</span> · ` + modelsText;
    } else {
      subText = modelsText;
    }

    // Status pill text
    let statusLabel = "";
    let isMonoKey = false;
    if (acc.user || acc.plan) {
      if (pv.id === "codex") {
        statusLabel = "ChatGPT " + (plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : "Plus");
      } else if (plan) {
        statusLabel = plan;
      } else if (pv.id === "grok") {
        statusLabel = "SuperGrok";
      } else {
        statusLabel = t("mp_signed_in");
      }
    } else if ((pv.keyList && pv.keyList.length > 0) || (pv.key && pv.key.masked)) {
      const kObj = (pv.keyList && pv.keyList.length > 0) ? pv.keyList[0] : pv.key;
      statusLabel = kObj.masked || "••••••";
      isMonoKey = true;
    } else if (pv.id === "grok") {
      statusLabel = "SuperGrok";
    } else {
      statusLabel = "Free";
    }

    // Active agents (opencode, hermes)
    const activeAgents = (pv.agents || []).filter(a => a.current);
    const usesHtml = activeAgents.map(a => {
      const aIcon = a.icon || (a.id === "opencode" ? "opencode" : "hermes");
      return `
        <span class="mp-pv-use-badge" title="${escHtml(a.name || a.id)}">
          <span class="ic">${renderProviderIcon(aIcon, (a.name || a.id)[0])}</span>
        </span>
      `;
    }).join("");

    const displayKeyLabel = (BOOT.static && isMonoKey) ? "••••••" : statusLabel;

    return `
      <div class="mp-pv-row ${isOff ? 'off' : ''}">
        <div class="mp-pv-icon-wrap">
          <span class="ic">${renderProviderIcon(pv.icon, (pv.name || pv.id)[0])}</span>
        </div>
        <div class="mp-pv-who">
          <div class="mp-pv-name">${escHtml(pv.name || pv.id)}${!BOOT.static && nativeMagpieSource === 'all' && pv.machineSource ? ` <span class="mp-acc-source">${escHtml(magpieSourceLabel(pv.machineSource))}</span>` : ''}</div>
          <div class="mp-pv-sub">${subText}</div>
        </div>
        <div class="mp-pv-right">
          ${usesHtml ? `<div class="mp-pv-uses">${usesHtml}</div>` : ""}
          <div class="mp-pv-status-pill ${isMonoKey ? 'mono' : ''}">
            <span class="mp-pv-status-dot ${isOff ? 'off' : ''}"></span>
            <span class="${isMonoKey ? 'pii is-masked' : ''}" title="${escAttr(displayKeyLabel)}">${escHtml(displayKeyLabel)}</span>
          </div>
      ${!BOOT.static && !BOOT.readonly && !data.stale && pv.id && nativeMagpieSource === 'pve' ? `<button type="button" class="mp-pv-switch" role="switch" aria-checked="${!isOff}" aria-label="${escAttr(t('mp_provider_switch', {name:pv.name || pv.id}))}" data-provider-switch="${escAttr(pv.id)}"><span aria-hidden="true"></span></button>` : ''}
        </div>
      </div>
    `;
  }).join("");
}

async function refreshMagpieProviders(force = false) {
  const el = $("agent-view-providers");
  if (!el || el.hidden) return;
  const data = await loadMagpieProviders(force);
  renderMagpieProviders(data);
}

// Masking reads only aggregate fields. Never interpolate snapshot strings except
// canonical calendar days, and never fall back to an unmapped ID as a label.
const maskingAgentLabels = {
  pi: 'Pi', omp: 'omp', openai: 'OpenAI', claude: 'Claude', codex: 'Codex',
  opencode: 'OpenCode', gemini: 'Gemini', hermes: 'Hermes', 'mister-morph': 'Mister Morph',
  'python-urllib': 'Python urllib', cindy: 'Cindy', other: null,
};
const maskingProviderLabels = {
  codex: 'ChatGPT', 'coding-tu-zi': 'coding-tu-zi', 'opencode-go': 'OpenCode Go',
  'opencode-zen': 'OpenCode Zen', deepseek: 'DeepSeek', openrouter: 'OpenRouter', kiro: 'Kiro',
  grok: 'Grok', 'workbuddy-ai': 'WorkBuddy AI', workbuddy: 'WorkBuddy', antigravity: 'Antigravity',
  anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Gemini', qoder: 'Qoder', zcode: 'ZCode', other: null,
};
const maskingCategories = new Set(['secret', 'personal', 'other']);
const maskingMethods = new Set(['rule', 'model']);
const maskingCount = n => Number.isSafeInteger(n) && n >= 0;
const maskingNumber = n => maskingCount(n) ? n.toLocaleString(LOCALE_TAG) : '—';
const maskingText = key => escHtml(t('masking_' + key));
const maskingLabel = (labels, id) => id === 'other' ? maskingText('cat_other') : escHtml(labels[id]);
const maskingEmpty = key => `<p class="gempty" role="status">${maskingText(key)}</p>`;
const maskingState = { period: '7', data: null, loaded: false, pending: null };

function maskingDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const date = new Date(day + 'T00:00:00Z');
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === day ? date : null;
}

function maskingRows(rows, known, valid) {
  const seen = new Set();
  return (Array.isArray(rows) ? rows : []).filter(row => {
    if (typeof row?.id !== 'string' || !known(row.id) || !valid(row) || seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

const maskingAgentIcons = {pi:'pi', omp:'omp', openai:'openai', codex:'codex-color', claude:'claude-color', opencode:'opencode', gemini:'gemini-color', hermes:'hermes'};
const maskingProviderIcons = {codex:'codex-color', 'opencode-go':'opencode', 'opencode-zen':'opencode', deepseek:'deepseek-color', openrouter:'openrouter', kiro:'kiro-color', grok:'xai', 'workbuddy-ai':'workbuddy-color', workbuddy:'workbuddy-color', antigravity:'antigravity-color', anthropic:'claude-color', openai:'openai', gemini:'gemini-color', qoder:'qoder'};
const maskingMonoIcons = new Set(['pi','omp','openai','opencode','openrouter','xai','hermes','qoder']);
const maskingCompact = new Intl.NumberFormat(LOCALE_TAG, { notation: 'compact', maximumFractionDigits: 1 });

function maskingBadge(id, icons) {
  const source = Object.hasOwn(icons, id) ? icons[id] : null;
  return `<span class="masking-badge" aria-hidden="true">${source
    ? `<img class="${maskingMonoIcons.has(source) ? 'mono' : ''}" src="/static/icons/${source}.svg" alt="">`
    : icon(id === 'coding-tu-zi' ? 'spark' : 'box', 16)}</span>`;
}

function maskingFlowSide(key, rows, labels, icons) {
  const entries = maskingRows(rows, id => Object.hasOwn(labels, id), row => maskingCount(row.count) && row.count > 0)
    .sort((a, b) => b.count - a.count);
  const visible = entries.slice(0, 3).map(({id, count}) => ({ id, count, label: maskingLabel(labels, id) }));
  const rest = entries.slice(3);
  if (rest.length) visible.push({count: rest.reduce((n, row) => n + row.count, 0),
    label: maskingText('cat_other') + ` · ${maskingNumber(rest.length)}`});
  const html = `<ul class="masking-flow-side" aria-label="${maskingText(key)}">${visible.map(({id, label, count}) => `
    <li title="${label} · ${maskingNumber(count)}">${id ? maskingBadge(id, icons) : '<span class="masking-badge-space"></span>'}
      <span class="masking-node-text"><span>${label}</span><small>${maskingCompact.format(count)}</small></span></li>`).join('')}</ul>`;
  return {visible, html};
}

// Port the native Masking card's hairline bundles and bounded dot→square motion.
// Each half uses its own aggregate totals; never join an agent to a provider.
function maskingWires(from, to, animate) {
  const H = 208, W = 400, mid = W / 2, rowH = 46;
  const max = Math.max(1, ...from.map(row => row.count), ...to.map(row => row.count));
  const curve = (x0, y0, x1, y1) => `M${x0},${y0} C${(x0+x1)/2},${y0} ${(x0+x1)/2},${y1} ${x1},${y1}`;
  const bundle = (rows, out) => {
    const sizes = rows.map(row => Math.max(1, Math.round(18 * row.count / max)));
    const total = sizes.reduce((a, b) => a + b, 0);
    let j = 0;
    const paths = [], particles = [];
    rows.forEach((row, i) => {
      const y = (H - rows.length * rowH) / 2 + (i + .5) * rowH;
      for (let q = 0; q < sizes[i]; q++, j++) {
        const at = total > 1 ? H * (.24 + .52 * j / (total - 1)) : H / 2;
        const end = y + (q - (sizes[i] - 1) / 2) * 1.65;
        const d = out ? curve(mid, at, W, end) : curve(0, end, mid, at);
        paths.push(`<path class="masking-wire${out ? ' out' : ''}${sizes[i] === 1 ? ' one' : ''}" d="${d}" pathLength="1"/>`);
        if (!animate || q !== (sizes[i] >> 1)) continue;
        const dur = 1.7 + i * .4, dots = 1 + Math.round(2 * row.count / max);
        for (let k = 0; k < dots; k++) {
          const begin = ((out ? 1.4 : .25) + i * .14 + k * dur / dots).toFixed(2) + 's';
          const timing = `dur="${dur}s" begin="${begin}" repeatCount="2"`;
          particles.push(`<rect class="masking-particle${out ? ' out' : ''}" x="-2.2" y="-2.2" width="4.4" height="4.4" rx="${out ? .6 : 2.2}" opacity="0">
            <animateMotion path="${d}" ${timing}/><animate attributeName="opacity" values="0;1;1;0" keyTimes="0;.1;.84;1" ${timing}/></rect>`);
        }
      }
    });
    return {paths, particles};
  };
  const incoming = bundle(from, false), outgoing = bundle(to, true);
  return `<div class="masking-wire-field${animate ? ' is-moving' : ''}" aria-hidden="true">
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <path class="masking-spine" d="M${mid} 0V${H}"/>
      ${Array.from({length:12}, (_,i) => `<path class="masking-tick" d="M${mid-3} ${i*18}h6"/>`).join('')}
      ${incoming.paths.join('')}${outgoing.paths.join('')}
      ${animate ? `<rect class="masking-scan" x="${mid-1}" y="0" width="2" height="18" rx="1"/>` : ''}
      ${incoming.particles.join('')}${outgoing.particles.join('')}
    </svg><span class="masking-hub"><i></i></span></div>`;
}

function maskingCountUp(root, count) {
  const target = root.querySelector('[data-masking-count]');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  if (!target || !count || motion.matches) return;
  const start = performance.now();
  function frame(now) {
    if (!target.isConnected) return;
    const progress = motion.matches || !target.getClientRects().length ? 1 : Math.min(1, (now - start) / 1050);
    target.textContent = maskingNumber(progress === 1 ? count : Math.round(count * (1 - 2 ** (-10 * progress))));
    if (progress < 1) requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

function maskingCard(key, iconName, content) {
  return `<section class="masking-card" aria-labelledby="masking-${key}-title">
    <h3 id="masking-${key}-title" class="title-with-icon">${icon(iconName, 15)} ${maskingText(key)}</h3>${content}</section>`;
}

const maskingRecentKinds = new Set(['api_key', 'private_key', 'token', 'password', 'secret', 'email', 'phone', 'ip', 'address', 'name', 'person', 'other']);

function renderMaskingRecent(rows) {
  if (!Array.isArray(rows)) return maskingCard('recent', 'clock', maskingEmpty('recent_unavailable'));
  const entries = rows.slice(0, 40).flatMap(row => {
    const {minute, agent, provider, count, kinds} = row || {};
    if (!Number.isSafeInteger(minute) || minute < 946684800 || minute >= 4102444800 || minute % 60 ||
        typeof agent !== 'string' || !Object.hasOwn(maskingAgentLabels, agent) ||
        typeof provider !== 'string' || !Object.hasOwn(maskingProviderLabels, provider) ||
        !maskingCount(count) || !count || !Array.isArray(kinds) || !kinds.length ||
        kinds.length > maskingRecentKinds.size || !kinds.every(kind => maskingRecentKinds.has(kind))) return [];
    const date = new Date(minute * 1000);
    const label = date.toLocaleString(LOCALE_TAG, {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'});
    const who = (id, labels, icons) => `<span class="masking-recent-who">${maskingBadge(id, icons)}<span>${maskingLabel(labels, id)}</span></span>`;
    return `<li class="masking-recent-row">
      <time datetime="${date.toISOString()}">${escHtml(label)}</time>
      <span class="masking-recent-route">${who(agent, maskingAgentLabels, maskingAgentIcons)}<span>→</span>${who(provider, maskingProviderLabels, maskingProviderIcons)}</span>
      <span class="masking-recent-kinds">${[...new Set(kinds)].map(kind => `<span>${maskingText(kind === 'other' ? 'cat_other' : kind === 'password' ? 'kind_login_phrase' : 'kind_' + kind)}</span>`).join('')}</span>
      <b class="masking-recent-count">${escHtml(t('masking_recent_count', {n:maskingNumber(count)}))}</b>
    </li>`;
  });
  return maskingCard('recent', 'clock', `<p class="masking-recent-note">${maskingText('recent_hint')}</p>${entries.length
    ? `<ul class="masking-recent-list">${entries.join('')}</ul>`
    : maskingEmpty(rows.length ? 'recent_unavailable' : 'recent_empty')}`);
}

function maskingTimeline(days) {
  if (!days.length) return maskingEmpty('no_days');
  const span = 86400000;
  const last = +days[days.length - 1].date;
  const first = Math.max(+days[0].date, last - Number(maskingState.period) * span);
  const counts = new Map(days.map(row => [+row.date, row.count]));
  const peak = Math.max(1, ...counts.values());
  const bars = [];
  for (let at = first; at <= last; at += span) {
    const day = new Date(at).toISOString().slice(0, 10);
    const count = counts.get(at);
    bars.push(count === undefined ? '<span></span>' :
      `<span${at === last ? ' class="latest"' : ''} title="${day} · ${maskingNumber(count)}"><i style="--bar-height:${count / peak * 100}%"></i></span>`);
  }
  return `<div class="masking-trend" aria-hidden="true"><div class="masking-bars">${bars.join('')}</div>
    <div class="masking-axis"><time datetime="${new Date(first).toISOString().slice(0, 10)}">${new Date(first).toISOString().slice(5, 10)}</time>
    ${first === last ? '' : `<time datetime="${days[days.length - 1].day}">${days[days.length - 1].day.slice(5)}</time>`}</div></div>`;
}

function renderMasking() {
  const body = $('masking-summary'), sampled = $('masking-sampled'), state = maskingState;
  if (!body || !sampled) return;
  const stamp = state.data?.sampledAt;
  const date = typeof stamp === 'number' && stamp > 0 ? new Date(stamp * 1000) : null;
  const sampledText = date && Number.isFinite(+date) ? `${maskingText('sampled')} ${date.toLocaleString(LOCALE_TAG, {
    timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  })}` : '';
  sampledInfoText(sampled, sampledText);
  const summary = state.data?.periods?.[state.period];
  if (sampled.hidden || !summary || !['masked', 'distinct', 'requests'].every(key => maskingCount(summary[key]))) {
    delete body.dataset.maskingDrawn;
    body.innerHTML = `<div class="masking-hero">${maskingEmpty(!state.loaded ? 'loading' : sampled.hidden ? 'unavailable' : 'no_period')}</div>${sampled.hidden ? '' : renderMaskingRecent(state.data?.recent)}`;
    return;
  }
  const knownCategory = id => maskingCategories.has(id);
  const categories = maskingRows(summary.categories, knownCategory, row => maskingCount(row.count)).sort((a, b) => b.count - a.count);
  const methods = maskingRows(summary.methods, id => maskingMethods.has(id), row => maskingCount(row.count));
  const checked = maskingRows(summary.checked, id => Object.hasOwn(maskingAgentLabels, id),
    row => maskingCount(row.looked) && maskingCount(row.masked) && row.masked <= row.looked);
  const days = (Array.isArray(summary.days) ? summary.days : []).flatMap(row => {
    const date = maskingDay(row?.day);
    return date && maskingCount(row.count) ? [{ day: row.day, date, count: row.count, requests: row.requests }] : [];
  }).sort((a, b) => a.date - b.date).filter((row, i, all) => i === 0 || row.day !== all[i - 1].day).slice(-31);
  const showRequests = days.some(row => maskingCount(row.requests));
  const from = maskingFlowSide('agents', summary.agents, maskingAgentLabels, maskingAgentIcons);
  const to = maskingFlowSide('providers', summary.providers, maskingProviderLabels, maskingProviderIcons);
  const drawKey = `${stamp}:${state.period}`;
  // Repeated refreshes of the same snapshot should not replay or interrupt motion.
  if (body.dataset.maskingDrawn === drawKey) return;
  body.dataset.maskingDrawn = drawKey;
  const animate = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const metrics = `<dl class="masking-metrics">
    <div class="masking-total"><dt>${maskingText('masked')}</dt><dd><span class="masking-screen-reader">${maskingNumber(summary.masked)}</span><span data-masking-count aria-hidden="true">${maskingNumber(summary.masked)}</span></dd></div>
    ${['distinct', 'requests'].map(key => `<div class="masking-small-metric"><dt>${maskingText(key)}</dt><dd>${maskingNumber(summary[key])}</dd></div>`).join('')}</dl>`;
  const flow = `<figure class="masking-figure">${from.visible.length || to.visible.length ?
    `<div class="masking-flow">${from.html}${maskingWires(from.visible, to.visible, animate)}${to.html}</div>` : maskingEmpty('no_breakdown')}
    <figcaption><b>Magpie</b> · ${maskingText('flow_hint')}</figcaption></figure>`;
  const list = days.length ? `<table class="masking-table"><thead><tr><th scope="col">${maskingText('day')}</th><th scope="col">${maskingText('masked')}</th>
    ${showRequests ? `<th scope="col">${maskingText('requests')}</th>` : ''}</tr></thead><tbody>${days.slice().reverse().map(row => `<tr>
      <th scope="row"><time datetime="${row.day}">${row.day}</time></th><td>${maskingNumber(row.count)}</td>
      ${showRequests ? `<td>${maskingNumber(row.requests)}</td>` : ''}</tr>`).join('')}</tbody></table>` : maskingEmpty('no_days');
  const breakdown = rows => `<ul class="masking-category-list">${rows.map(({id, count}) => `
    <li><span>${maskingText('cat_' + id)}</span><b>${maskingNumber(count)}</b></li>`).join('')}</ul>`;
  const breakdowns = (categories.length ? breakdown(categories) : maskingEmpty('no_breakdown')) + (methods.length
    ? `<h4 class="masking-methods-title">${maskingText('methods')}</h4>${breakdown(methods)}` : '');
  const checks = checked.length ? `<ul class="masking-checks" aria-label="${maskingText('checked')}">${checked.map(({id, looked, masked}) => `
    <li>${maskingBadge(id, maskingAgentIcons)}<span><b>${maskingLabel(maskingAgentLabels, id)}</b>
    <small>${maskingText('looked')} ${maskingNumber(looked)} · ${maskingText('masked')} ${maskingNumber(masked)}</small></span></li>`).join('')}</ul>` : '';
  body.innerHTML = `<div class="masking-hero"><div class="masking-band"><div class="masking-readings">${metrics}${maskingTimeline(days)}</div>${flow}</div>${checks}</div>
    ${renderMaskingRecent(state.data.recent)}
    <div class="masking-columns">${maskingCard('categories', 'spark', breakdowns)}${maskingCard('daily', 'clock', list)}</div>`;
  if (animate) maskingCountUp(body, summary.masked);
}

async function refreshMasking(force = false) {
  const body = $('masking-summary'), state = maskingState;
  if (!body || $('masking-view')?.hidden) return;
  if (state.pending) return state.pending;
  body.setAttribute('aria-busy', 'true');
  if (!state.loaded) renderMasking();
  state.pending = loadStaticMagpieSnapshot(force).then(snapshot => {
    state.data = snapshot?.masking ?? null;
    state.loaded = true;
  }).finally(() => {
    state.pending = null;
    body.setAttribute('aria-busy', 'false');
    renderMasking();
  });
  return state.pending;
}

async function refreshUsagePage(force=false) {
  if(curUsageTab==="masking")return refreshMasking(force);
  if (Object.hasOwn(NATIVE_USAGE_TABS, curUsageTab)) {
    const tab = curUsageTab;
    await ensureNativeMagpie('usage', force);
    if (curUsageTab === tab) [nativeMagpieViews.usage, nativeMagpieExtra.usage].forEach(component => {
      if (!component?.hidden) nativeMagpiePost(component, {type:'svc-magpie-usage-tab', tab:NATIVE_USAGE_TABS[tab]});
    });
    return;
  }
  return refreshMagpieUsage(force);
}
function initUsagePage() {
  const host=$("usage-page");if(!host)return;host.hidden=false;
  setupMagpieLinks();bindMagpieUsageControls();
  initMagpieSourceSelectors();
  if(BOOT.static && !BOOT.magpieUsagePeriods?.[curMagpiePeriod]?.ok){
    curMagpiePeriod=["all","30d","7d","today"].find(period=>BOOT.magpieUsagePeriods?.[period]?.ok) || "today";
    $("mp-period-filters")?.querySelectorAll("[data-mpp]").forEach(chip => {
      const active = chip.dataset.mpp === curMagpiePeriod;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-pressed', String(active));
    });
  }
  const nav=$("usage-subnav");
  const select = tab => {
    curUsageTab = tab;
    nav.querySelectorAll('[data-utab]').forEach(button => {
      const active = button.dataset.utab === tab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
      if (active && nav.scrollWidth > nav.clientWidth) {
        const item = button.getBoundingClientRect(), strip = nav.getBoundingClientRect();
        if (item.left < strip.left) nav.scrollLeft += item.left - strip.left;
        else if (item.right > strip.right) nav.scrollLeft += item.right - strip.right;
      }
    });
    $('agent-view-usage').hidden = tab !== 'usage';
    const nativeHost = $('agent-view-magpie-usage');
    if (nativeHost) {
      nativeHost.hidden = !Object.hasOwn(NATIVE_USAGE_TABS, tab);
      syncNativeUsageSummary(nativeHost, BOOT.static ? 'pve' : nativeMagpieSource);
    }
    const maskingView = $('masking-view');
    if (maskingView) maskingView.hidden = tab !== 'masking';
  };
  if(!nav.dataset.bound){nav.dataset.bound="1";nav.addEventListener('click',e=>{const btn=e.target.closest('[data-utab]');if(!USAGE_TABS.includes(btn?.dataset.utab))return;select(btn.dataset.utab);saveDashboardRoute('usage');refreshUsagePage();});
    $("btn-refresh-usage").addEventListener('click',async e=>{const btn=e.currentTarget;if(btn.disabled)return;btn.disabled=true;try{await refreshUsagePage(true);}finally{btn.disabled=false;}});
    const periods = $('masking-view')?.querySelectorAll('[data-masking-period]');
    periods?.forEach(button => button.addEventListener('click', () => {
      maskingState.period = button.dataset.maskingPeriod;
      for (const choice of periods) {
        choice.classList.toggle('active', choice === button);
        choice.setAttribute('aria-pressed', String(choice === button));
      }
      renderMasking();
    }));
  }
  const trendEl=$("mp-timeline-chart");
  if(trendEl && !trendEl.dataset.ro && window.ResizeObserver){
    trendEl.dataset.ro="1";
    let lastW=0,raf=0;
    new ResizeObserver(()=>{
      const w=trendEl.clientWidth;
      if(!w || w===lastW) return;
      lastW=w;
      if(raf) return;
      raf=requestAnimationFrame(()=>{raf=0;if(curMagpieData?.ok)renderUsageTrend(curMagpieData);});
    }).observe(trendEl);
  }
  select(curUsageTab);refreshUsagePage();
}
function paintHomeRoutes(host, rows, count, fallback, snapshot = false) {
  function routeLaneIcon(src) {
    if (typeof src !== 'string' || !/^(?:\/static\/magpie-native\/icons\/[a-zA-Z0-9_-]+\.(?:png|svg)|\/api\/magpie\/native\/icons\/[a-f0-9]+\.(?:png|svg|webp))$/.test(src)) return '';
    return `<img class="hp-route-native-icon" src="${escAttr(src)}" alt="">`;
  }
  if (snapshot && !rows.length) {
    const markup = `<p class="gempty">${escHtml(t('hp_route_' + fallback))}</p>`;
    if (host.routeMarkup !== markup) { host.routeMarkup = markup; host.innerHTML = markup; }
    return;
  }
  const paint = () => {
    const wire = `<svg class="hp-route-wire" viewBox="0 0 44 14" preserveAspectRatio="none" aria-hidden="true"><path d="M1 10 H12 C19 10 25 4 32 4 H43"/><path class="signal" pathLength="100" d="M1 10 H12 C19 10 25 4 32 4 H43"/></svg>`;
    const markup = Array.from({length:snapshot ? rows.length : 3}, (_, i) => {
      const row = rows[i];
      if (!row) return `<div class="hp-route-lane idle" ${i ? 'aria-hidden="true"' : ''}><span class="hp-route-index" aria-hidden="true">0${i+1}</span><span>${!i ? escHtml(t('hp_route_' + fallback)) : '—'}</span></div>`;
      const parts = [`<span class="hp-route-part agent" title="${escAttr(row.agent || '—')}">${routeLaneIcon(row.agentIcon)}<span>${escHtml(row.agent || '—')}</span></span>`, `<span class="hp-route-part group" title="${escAttr(row.group || '—')}">${escHtml(row.group || '—')}</span>`, `<span class="hp-route-part model" title="${escAttr(row.model || '—')}">${routeLaneIcon(row.providerIcon)}<span>${escHtml(row.model || '—')}</span></span>`].join(wire);
      const status = row.time
        ? `<time datetime="${row.time.toISOString()}" title="${escAttr(row.time.toLocaleString(LOCALE_TAG))}">${escHtml(row.time.toLocaleTimeString(LOCALE_TAG, {hour:'2-digit', minute:'2-digit'}))}</time>`
        : escHtml(t('hp_route_' + row.state));
      const sourceTag = !snapshot && !BOOT.static && nativeMagpieSource === 'all' && row.machineSource
        ? `<span class="hp-route-source">${escHtml(magpieSourceLabel(row.machineSource))}</span>` : '';
      return `<div class="hp-route-lane" data-state="${escAttr(row.state)}"><span class="hp-route-index" aria-hidden="true">0${i+1}</span><div class="hp-route-path">${parts}</div><span class="hp-route-state" data-state="${escAttr(row.state)}">${sourceTag}${status}${i === 0 && count > 3 ? ` <small title="${escAttr(t('hp_route_more_active'))}">+${count - 3}</small>` : ''}</span></div>`;
    }).join('');
    if (host.routeMarkup !== markup) { host.routeMarkup = markup; host.innerHTML = markup; }
  };
  paint();
}

function renderHomeRoutingSnapshot(machine) {
  const section = $('hp-live-routing'), host = $('hp-live-routing-view'), note = $('hp-routing-note');
  if (!section || !host || !note) return;
  section.hidden = false;
  const data = machineSnapshotPage(machine)?.magpieRouting;
  const label = value => typeof value === 'string' ? value.trim().slice(0, 120) : '';
  const rows = data?.ok && Array.isArray(data.routes) ? data.routes
    .filter(route => route?.done === true)
    .map(route => ({
      agent: label(route.agent), group: label(route.group?.ref) || label(route.model), model: label(route.served),
      state: 'recent', time: typeof route.time === 'string' ? new Date(route.time) : null,
    }))
    .filter(row => row.time && Number.isFinite(+row.time))
    .sort((a, b) => b.time - a.time).slice(0, 3) : [];
  section.dataset.snapshot = 'true';
  section.querySelector('#hp-live-routing-title > span').textContent = t('hp_route_snapshot_title');
  const timestamp = Number(data?.fetched_at || machine?.generated_at);
  const noteLabel = t(data?.fetched_at ? 'hp_route_snapshot_note' : 'hp_route_snapshot_generated');
  sampledInfo(note, noteLabel, `${noteLabel}${data?.stale ? ' · ' + t('pr_stale') : ''}`,
    data?.ok && Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp * 1000) : null);
  paintHomeRoutes(host, rows, 0, data?.ok ? 'snapshot_empty' : 'offline', true);
}

function startHomeRoutes() {
  const host = $('hp-live-routing-view'), section = $('hp-live-routing');
  if (!host || !section || BOOT.static || BOOT.readonly || !((isMobile() ? page === 0 : curCat === 'home'))) return;
  section.hidden = false;
  if (host.dataset.ready) return;
  host.dataset.ready = '1';
  let busy = false, visible = false;
  host.addEventListener('error', event => {
    if (event.target.matches?.('.hp-route-native-icon')) event.target.hidden = true;
  }, true);
  paintHomeRoutes(host, [], 0, 'loading');
  async function refresh(force = false) {
    if (busy || (!force && (!visible || document.hidden || !(isMobile() ? page === 0 : curCat === 'home')))) return;
    busy = true;
    try {
      const response = await fetch('/api/magpie/home-routes?source=' + encodeURIComponent(nativeMagpieSource), {cache:'no-store', signal:AbortSignal.timeout(20000)});
      if (!response.ok) throw new Error();
      const data = await response.json();
      paintHomeRoutes(host, data.rows, data.activeCount, data.ok ? 'idle' : 'offline');
    } catch (_) { paintHomeRoutes(host, [], 0, 'offline'); }
    finally { busy = false; }
  }
  let routeTimer = null;
  const scheduleNext = () => {
    clearTimeout(routeTimer);
    const delay = nativeMagpieSource === 'pve' ? 4000 : 12000;
    routeTimer = setTimeout(() => { refresh().finally(scheduleNext); }, delay);
  };
  host.refreshMagpieHomeRoutes = () => { clearTimeout(routeTimer); refresh(true).finally(scheduleNext); };
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; if (visible) refresh(); }).observe(section);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  scheduleNext();
}
function renderHomeSnapshotTotals(projection) {
  const counts = {
    'hp-total-svc-count': projection?.apiData?.services,
    'hp-total-agent-count': projection?.runtimesData?.agents,
    'hp-total-repo-count': projection?.reposData?.repos,
  };
  for (const [id, rows] of Object.entries(counts)) {
    const counter = $(id);
    if (counter) counter.textContent = Array.isArray(rows) ? rows.length.toLocaleString(LOCALE_TAG) : '—';
  }
}

function renderHomeQuotas(accounts) {
  const list = $('hp-quota-list'), note = $('hp-quota-note');
  if (!list || !note) return;
  const valid = Array.isArray(accounts) ? accounts.filter(row => row && typeof row.name === 'string' && row.provider) : [];
  if (!valid.length) {
    list.innerHTML = `<li class="gempty">${escHtml(t('hp_quota_unavailable'))}</li>`;
    note.textContent = '';
    return;
  }
  const shortTime = value => {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(LOCALE_TAG, {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(date) : '';
  };
  const dial = row => row.readAt ? new Date(row.readAt).toLocaleString(LOCALE_TAG) : '';
  list.innerHTML = valid.map(row => {
    const balance = row.balance ? `<div class="hp-quota-hero"><span>${escHtml(t('hp_quota_balance'))}</span><strong>${escHtml(row.balance)}</strong></div>` : '';
    const windowRows = (Array.isArray(row.windows) ? row.windows : []).filter(window => window && Number.isFinite(Number(window.remaining)));
    const upcoming = windowRows.filter(window => window.resetsAt && Number.isFinite(Date.parse(window.resetsAt)) && Date.parse(window.resetsAt) > Date.now())
      .sort((a, b) => Date.parse(a.resetsAt) - Date.parse(b.resetsAt));
    const nextReset = windowRows.length ? `<p class="hp-quota-next"><small>${escHtml(t('hp_quota_windows_count', {n: windowRows.length}))}</small>${upcoming.length ? `<span>${escHtml(t('hp_quota_next_reset', {time: shortTime(upcoming[0].resetsAt)}))} · ${escHtml(upcoming[0].name || '')}</span>` : ''}</p>` : '';
    const resets = row.resets && Number.isSafeInteger(row.resets.count) && row.resets.count > 0
      ? `<p class="hp-quota-resets"><span>${escHtml(t('hp_reset_cards', {n: row.resets.count.toLocaleString(LOCALE_TAG)}))}</span>${row.resets.nextExpiry && Date.parse(row.resets.nextExpiry) > 0 ? `<small>${escHtml(t('hp_reset_next_expiry', {time: shortTime(row.resets.nextExpiry)}))}</small>` : ''}</p>`
      : '';
    const windows = windowRows.map(window => {
      if (!window || !Number.isFinite(Number(window.remaining))) return '';
      if (window.display === 'Unknown') return '';  // no reading: show nothing
      const remaining = Math.max(0, Math.min(100, Number(window.remaining)));
      return `<li><div class="hp-quota-row"><span>${escHtml(window.name || '—')}</span><b>${escHtml(t('hp_quota_remaining', {n: remaining.toLocaleString(LOCALE_TAG)}))}</b></div>
        <div class="hp-quota-meter" role="img" aria-label="${escAttr(t('hp_quota_remaining', {n: remaining}))}"><i style="width:${remaining}%" data-left="${remaining <= 10 ? 'low' : remaining <= 25 ? 'watch' : 'ok'}"></i></div>
        ${window.display ? `<span class="hp-quota-reset">${escHtml(window.display)}</span>` : ''}</li>`;
    }).join('');
    const iconName = typeof row.icon === 'string' && /^[a-z0-9-]{1,40}$/.test(row.icon) ? row.icon : '';
    const iconBase = BOOT.static ? './static/magpie-native/icons/' : '/static/magpie-native/icons/';
    const monoIcons = new Set(['grok']);
    return `<li><section class="hp-quota-card"${dial(row) ? ` title="${escAttr(dial(row))}"` : ''}>
      <div class="hp-quota-name">${iconName ? (monoIcons.has(iconName) ? `<i class="hp-quota-icon hp-quota-icon-mono" style="--quota-icon:url('${escAttr(iconBase + iconName + '.svg')}')" aria-hidden="true"></i>` : `<img class="hp-quota-icon" src="${escAttr(iconBase + iconName + '.svg')}" alt="" width="16" height="16" loading="lazy">`) : ''}<strong>${escHtml(row.name)}</strong>${!BOOT.static && nativeMagpieSource === 'all' && row.machineSource ? `<small class="hp-quota-source">${escHtml(magpieSourceLabel(row.machineSource))}</small>` : ''}${row.plan ? `<small>${escHtml(row.plan)}</small>` : ''}</div>
      ${balance}${windows ? `<ul class="hp-quota-windows">${windows}</ul>` : ''}${nextReset}${resets}
    </section></li>`;
  }).join('');
  note.textContent = t('hp_quota_snapshot');
}
let homeUsageForcePending = false;
const homeMagpieSummaryCache = {
  usage:{source:'', at:0, data:null, pending:null},
  quotas:{source:'', at:0, data:null, pending:null},
};
async function loadHomeMagpieSummary(kind, force=false) {
  const source = nativeMagpieSource, cache = homeMagpieSummaryCache[kind];
  if (!force && cache.source === source && cache.data && Date.now() - cache.at < 300000) return cache.data;
  if (cache.pending && cache.source === source) return cache.pending;
  cache.source = source;
  const endpoint = kind === 'usage' ? 'usage/summary' : 'usage/quotas/summary';
  const pending = tlGet(`/api/magpie/native/${endpoint}?source=${encodeURIComponent(source)}`)
    .then(data => { if (cache.source === source) { cache.data = data; cache.at = Date.now(); } return data; })
    .catch(() => null)
    .finally(() => { if (cache.pending === pending) cache.pending = null; });
  cache.pending = pending;
  return pending;
}
async function refreshHomeUsage(force = false) {
  startHomeRoutes();
  const target=$("hp-usage-kpis");if(!target)return;
  if(homeUsageBusy){if(force)homeUsageForcePending=true;return;}
  if(!force && Date.now()-homeUsageAt<15000)return;
  homeUsageBusy=true;
  try {
    const machine = await readMachineSnapshot(force);
    const projection = machineSnapshotPage(machine);
    if (BOOT.static) {
      renderHomeRoutingSnapshot(machine);
      if (publicGithubView() === 'home') renderPublicGithubView('home');
    }
    renderHomeSnapshotTotals(projection);
    if (BOOT.static || !magpieUpdateUI.data) renderMagpieUpdateOffer(projection?.magpieUpdate);
    const today = projection?.homeMagpieToday;
    const d = today?.ok && Array.isArray(today.sources) && Date.now() / 1000 >= today.since && Date.now() / 1000 < today.since + 86400 ? today : null;
    homeUsageAt = Date.now();
    // 先渲染缓存/快照占位避免首页白屏，再并行拉取实时数据
    if (!target.children.length && d?.ok && (BOOT.static || nativeMagpieSource === 'all')) {
      target.innerHTML = magpieKpisHtml(d);
    }
    if (!BOOT.static && projection?.sysData) renderSys(projection.sysData);
    if (!BOOT.static && machine && displayedChartSnapshot !== machine.generated_at) {
      displayedChartSnapshot = machine.generated_at;
      staticChartOffset = 0;
      syncStaticChartReplay();
      drawChart();
    }
    const [quotaSummary, totalSummary] = BOOT.static
      ? [null, null]
      : await Promise.all([loadHomeMagpieSummary('quotas', force), loadHomeMagpieSummary('usage', force)]);
    const quotaRows = BOOT.static ? projection?.homeQuotas : quotaSummary?.quotas;
    renderHomeQuotas(quotaRows || projection?.homeQuotas);
    const freshness = $('hp-usage-freshness');
    const liveSources = totalSummary?.sources || [];
    const sources = (liveSources.length ? liveSources : ['pve', 'grok-bot'].filter(id => d?.sources.includes(id)))
      .map(id => id === 'pve' ? 'PVE' : id);
    const sampled = totalSummary?.sampled_at ? new Date(totalSummary.sampled_at * 1000).toLocaleString(LOCALE_TAG, {hour:'2-digit', minute:'2-digit'}) :
      d && Number.isFinite(d.sampled_at) ? new Date(d.sampled_at * 1000).toLocaleString(LOCALE_TAG, {hour:'2-digit', minute:'2-digit'}) : '';
    let homeFreshText = (!BOOT.static && nativeMagpieSource !== 'all')
      ? `${magpieSourceLabel(nativeMagpieSource)}${sampled ? ' · ' + sampled : ''}`
      : (sources.length ? t(sources.length === 2 ? 'hp_usage_both' : 'hp_usage_partial', {hosts:sources.join(' + '), time:sampled}) : '');
    if (!BOOT.static && totalSummary?.grokSleeping && totalSummary?.grokLastSeen && nativeMagpieSource !== 'pve') {
      homeFreshText = [homeFreshText, t('grok_sleeping_cached', {time: formatGrokCachedTime(totalSummary.grokLastSeen)})].filter(Boolean).join(' · ');
    }
    sampledInfoText(freshness, homeFreshText);
    const liveTotals = totalSummary?.ok ? totalSummary : null;
    target.innerHTML = liveTotals ? magpieKpisHtml(liveTotals) : d?.ok && (BOOT.static || nativeMagpieSource === 'all') ? magpieKpisHtml(d) : `<div class="gempty">${escHtml(t('mp_not_running'))}</div>`;
  }
  finally {homeUsageBusy=false;if(homeUsageForcePending){homeUsageForcePending=false;queueMicrotask(()=>refreshHomeUsage(true));}}
}

async function refreshAgentsPage() {
  const el = $("agents-page");
  if (!el || el.hidden) return;
  if (curAgentTab === 'groups') { ensureNativeMagpie('groups'); return; }
  if (curAgentTab === "magpie-usage") { ensureNativeMagpie("usage",true); return; }
  if (curAgentTab === "usage") {
    await refreshMagpieUsage(true);
    return;
  }
  if (curAgentTab === "routing") {
    await refreshMagpieRouting(true);
    return;
  }
  await refreshMagpieRouting(true);
}

function setupMagpieLinks() {
  const btnConsole = $("mp-btn-open-console");
  if (!btnConsole) return;
  if (BOOT.static) { btnConsole.hidden = true; return; }
  btnConsole.href = getMagpieUrl();
  btnConsole.hidden = false;
}
function bindAgentSubnav() {
  setupMagpieLinks();
  initMagpieSourceSelectors();
  const refreshButton = $("btn-refresh-quota");
  if (refreshButton && !refreshButton.dataset.bound) {
    refreshButton.dataset.bound="1";
    refreshButton.addEventListener("click",async()=>{
      if(refreshButton.disabled)return;
      refreshButton.disabled=true;
      refreshButton.classList.add("loading");
      try {
        await refreshAgentsPage();
      } catch(e) { uiNotice(t("a_fail",{e:e.message})); }
      finally { refreshButton.disabled=false;refreshButton.classList.remove("loading"); }
    });
  }
  const subnav = $("agent-subnav");
  if (subnav && !subnav.dataset.bound) {
    subnav.dataset.bound = "1";
    subnav.addEventListener("click", e => {
      const btn = e.target.closest(".agent-subnav-btn");
      if (!btn?.dataset.atab) return;
      curAgentTab = btn.dataset.atab;
      saveDashboardRoute('agent');
      initAgentsPage();
    });
  }
  const tab = curAgentTab;
  subnav?.querySelectorAll("[data-atab]").forEach(btn => btn.classList.toggle("active", btn.dataset.atab === tab));
  for (const view of ['routing', 'groups']) {
    const panel = $('agent-view-' + view);
    if (panel) panel.hidden = view !== tab;
  }

  bindMagpieUsageControls();
}

function bindMagpieUsageControls() {
  const mpFilters = $("mp-period-filters");
  if (mpFilters && !mpFilters.dataset.bound) {
    mpFilters.dataset.bound = "1";
    mpFilters.addEventListener("click", async (e) => {
      const chip = e.target.closest(".chip");
      if (!chip || !chip.dataset.mpp) return;
      mpFilters.querySelectorAll('[data-mpp]').forEach(choice => {
        choice.classList.toggle('active', choice === chip);
        choice.setAttribute('aria-pressed', String(choice === chip));
      });
      curMagpiePeriod = chip.dataset.mpp;
      await refreshMagpieUsage(true);
    });
  }

  const btnMask = $("mp-btn-mask");
  if (btnMask && !btnMask.dataset.bound) {
    btnMask.dataset.bound = "1";
    btnMask.classList.toggle("active", routingMaskAccounts);
    btnMask.addEventListener("click", () => {
      setGlobalAccountsMask(!routingMaskAccounts);
    });
  }

  const quotaGrid = $("mp-quota-grid");
  if (quotaGrid && !quotaGrid.dataset.expandBound) {
    quotaGrid.dataset.expandBound = "1";
    quotaGrid.addEventListener("click", e => {
      const button = e.target.closest(".mp-expand-btn[data-target]");
      if (!button) return;
      const target = $(button.dataset.target);
      if (!target) return;
      target.hidden = !target.hidden;
      const count = target.querySelectorAll(".mp-account-row").length;
      button.textContent = target.hidden
        ? t("mp_expand_accounts", {n:count})
        : t("mp_collapse_accounts");
    });
  }

}

function bindAgentHubEvents(el, d) {
  bindAgentSubnav();

  const filterWrap = $("agent-filters");
  if (filterWrap && !filterWrap.dataset.bound) {
    filterWrap.dataset.bound = "1";
    filterWrap.addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip || !chip.dataset.rtf) return;
      filterWrap.querySelectorAll(".chip").forEach(c => c.classList.remove("active"));
      chip.classList.add("active");
      rtFilter = chip.dataset.rtf;
      try { localStorage.setItem("svc-rtf", rtFilter); } catch (err) {}
      renderRuntimes(d);
    });
  }

  el.querySelectorAll(".rt-btn[data-act]").forEach(b => {
    if (b.dataset.bound) return;
    b.dataset.bound = "1";
    b.addEventListener("click", async () => {
      const id = b.dataset.id, act = b.dataset.act;
      const a = (d.agents || []).find(x => x.id === id) || {};
      const msg = act === "install" ? t("rt_ask_inst", { n: a.name }) : t("rt_ask_uninst", { n: a.name });
      if (!(await uiConfirm(msg))) return;
      b.textContent = "…"; b.disabled = true;
      try {
        const r = await tlPost("/api/runtimes", { agent: id, action: act });
        if (r && !r.ok && r.msg) uiNotice(r.msg);
      } catch (err) { uiNotice(err.message); }
      rtPollCtl();
    });
  });

  el.querySelectorAll(".rt-task[data-sid]").forEach(c => {
    if (c.dataset.bound) return;
    c.dataset.bound = "1";
    c.addEventListener("click", () => {
      if (typeof setPage !== "undefined" && isMobile()) openActivityTasks();
      else setCat("tmux");
    });
  });
}

function renderRuntimes(d) {
  const el = $("agents-page");
  if (!el || !d || !d.agents) return;
  if (!rtFilter) { try { rtFilter = localStorage.getItem("svc-rtf") || "all"; } catch (e) { rtFilter = "all"; } }

  const allAgents = sortAgentsByActivity(d.agents || []);
  const run = allAgents.filter(a => rtState(a) === "run");
  const idle = allAgents.filter(a => rtState(a) === "idle");
  const none = allAgents.filter(a => rtState(a) === "none");

  // 1. 低额度预警收集 (< 15%)
  const low = [];
  allAgents.forEach(a => ((a.quota && a.quota.buckets) || []).forEach(b => {
    if (b.remaining_pct != null && b.remaining_pct < 15) {
      low.push({ agent: a.name, label: b.label, pct: b.remaining_pct, reset: b.reset });
    }
  }));

  // 2. 顶部 KPI
  const kpisEl = $("agent-kpis");
  if (kpisEl) {
    const provs = (d.models && d.models.providers) || [];
    const totalTasks = allAgents.reduce((acc, a) => acc + (a.task_count || 0), 0);
    kpisEl.innerHTML = `
      <div class="agent-kpi-card">
        <div class="agent-kpi-val">${d.total_installed || 0} <small>/ ${allAgents.length}</small></div>
        <div class="agent-kpi-lbl">${escHtml(t("agent_kpi_installed"))}</div>
      </div>
      <div class="agent-kpi-card">
        <div class="agent-kpi-val" style="color:#4ade80;">${d.total_running || 0}</div>
        <div class="agent-kpi-lbl">${escHtml(t("agent_kpi_procs"))}</div>
      </div>
      <div class="agent-kpi-card">
        <div class="agent-kpi-val" style="color:#38bdf8;">${totalTasks}</div>
        <div class="agent-kpi-lbl">${escHtml(t("agent_kpi_tasks"))}</div>
      </div>
      <div class="agent-kpi-card">
        <div class="agent-kpi-val" style="color:#a78bfa;">${escHtml(t("agent_kpi_gateway_count", { n: provs.length }))}</div>
        <div class="agent-kpi-lbl">${escHtml(t("agent_kpi_models"))}</div>
      </div>
      <div class="agent-kpi-card">
        <div class="agent-kpi-val" style="color:${low.length ? '#f87171' : '#4ade80'};">${escHtml(low.length ? t("agent_kpi_warn_count", { n: low.length }) : t("agent_kpi_quota_ok"))}</div>
        <div class="agent-kpi-lbl">${escHtml(t("agent_kpi_quota_warn"))}</div>
      </div>
    `;
  }

  // 3. 低额度横幅
  const lowWrap = $("agent-low-quota-wrap");
  if (lowWrap) {
    if (low.length > 0) {
      lowWrap.hidden = false;
      lowWrap.innerHTML = `
        <div class="agent-low-quota-banner">
          <div class="agent-low-quota-head">${icon("warn", 14)} <span>${escHtml(t("agent_low_quota_banner"))}</span></div>
          <div class="agent-low-quota-list">
            ${low.map(x => `
              <div class="agent-low-quota-item">
                <span><b>${escHtml(x.agent)}</b> · ${escHtml(x.label)}</span>
                <span>${escHtml(t("agent_quota_remaining", { n: x.pct }))} ${x.reset ? `<small style="color:var(--text-ghost)">(${escHtml(x.reset)})</small>` : ''}</span>
              </div>
            `).join("")}
          </div>
        </div>
      `;
    } else {
      lowWrap.hidden = true;
      lowWrap.innerHTML = "";
    }
  }

  // 4. 筛选计数
  const nAll = $("n-rtf-all"), nRun = $("n-rtf-run"), nTasks = $("n-rtf-tasks"), nQuota = $("n-rtf-quota"), nNone = $("n-rtf-none");
  if (nAll) nAll.textContent = `(${allAgents.length})`;
  if (nRun) nRun.textContent = `(${run.length})`;
  if (nTasks) nTasks.textContent = `(${allAgents.filter(rtHasTasks).length})`;
  if (nQuota) nQuota.textContent = `(${allAgents.filter(a => a.installed && rtHasQuota(a)).length})`;
  if (nNone) nNone.textContent = `(${none.length})`;

  // 5. 过滤
  const filtered = allAgents.filter(a => rtMatch(a, rtFilter));

  // 6. 渲染卡片
  const cardsContainer = $("agent-cards-container");
  if (cardsContainer) {
    if (!filtered.length) {
      cardsContainer.innerHTML = `<div class="gempty">${escHtml(t("agent_empty"))}</div>`;
    } else {
      cardsContainer.innerHTML = filtered.map(rtCardHtml).join("");
    }
  }

  // 7. 模型网关探活区
  const modelsContainer = $("agent-models-section");
  if (modelsContainer) {
    modelsContainer.innerHTML = rtModelsSection(d);
    rtBindModels(modelsContainer, d);
  }

  // 8. 智能体运行环境区
  const envContainer = $("agent-env-section");
  if (envContainer) {
    const tools = d.env_tools || {};
    envContainer.innerHTML = `
      <div class="agent-env-section">
        <div class="agent-env-head">${icon("cpu", 14)} <span>${escHtml(t("agent_env_title"))}</span></div>
        <div class="agent-env-grid">
          ${Object.entries(tools).map(([name, ver]) => `
            <div class="agent-env-chip"><b>${escHtml(name)}</b> <span>${escHtml(ver)}</span></div>
          `).join("")}
        </div>
      </div>
    `;
  }

  // 9. 动作与事件监听
  bindAgentHubEvents(el, d);

  if ((d.models && d.models.providers || []).some(p => p.models.some(m => m.test && m.test.status === "running"))) rtPollModels();
  if (d.ctl && d.ctl.running) rtPollCtl();
  else if (d.quota && d.quota.running && !rtTimer) rtPollQuota();
}
function rtModelTestHtml(m) {
  if (BOOT.readonly) return `<span class="rt-mst readonly">${t("st_readonly")}</span>`;
  const r = m.test;
  if (!r) return `<button class="rt-btn ghost" data-mtest="1">${t("rt_m_test")}</button>`;
  if (r.status === "running") return `<span class="rt-mst testing">${t("rt_m_testing")}</span>`;
  return r.ok
    ? `<span class="rt-mst ok">✓ ${r.ms}ms</span><button class="rt-btn ghost" data-mtest="1">${t("rt_m_test")}</button>`
    : `<span class="rt-mst err" title="${escAttr(r.detail || "")}">✗ ${r.http || ""}</span><button class="rt-btn ghost" data-mtest="1">${t("rt_m_test")}</button>`;
}
function rtModelsSection(d) {
  const provs = (d.models && d.models.providers) || [];
  if (!provs.length) return "";
  const anyRunning = provs.some(p => p.models.some(m => m.test && m.test.status === "running"));
  const cards = provs.map(p => {
    const rows = p.models.map(m => `<div class="rt-mrow" data-prov="${escAttr(p.id)}" data-model="${escAttr(m.id)}">
      <span class="rt-mid">${escHtml(m.id)}</span><span class="rt-macts">${rtModelTestHtml(m)}</span></div>`).join("");
    const badge = p.chat_allowed ? "" : `<em class="rt-mprobe" title="${escAttr(t("rt_m_probehint"))}">${t("rt_m_probeonly")}</em>`;
    return `<div class="rt-mcard">
      <div class="rt-mhead"><span class="rt-mkey ${p.has_key ? "ok" : ""}" title="${escAttr(t("rt_m_key"))}"></span>
        <b>${escHtml(p.name)}</b>${badge}<span class="rt-mhost">${escHtml((p.base || "").replace(/^https?:\/\//, "").split("/")[0])}</span></div>
      ${rows}</div>`;
  }).join("");
  const hint = BOOT.readonly ? t("rt_static_hint") : t("rt_m_hint");
  return `<section class="rt-sec"><h3 class="rt-sechead title-with-icon">${icon('box', 15)} ${t("rt_m_title")} <em>${provs.length}</em></h3>
    <div class="rt-mhint">${hint}</div>
    <div class="rt-mgrid">${cards}</div></section>`;
}
function rtBindModels(el, d) {
  el.querySelectorAll("[data-mtest]").forEach(b => b.addEventListener("click", async e => {
    e.stopPropagation();
    const row = b.closest(".rt-mrow");
    const prov = row.dataset.prov, model = row.dataset.model;
    b.outerHTML = `<span class="rt-mst testing">${t("rt_m_testing")}</span>`;
    try { await tlPost("/api/models", { provider: prov, model }); } catch (err) {}
    rtPollModels();
  }));
}
function rtPollModels() {   // 有测试在跑: 2.5s 轮询直到全部完成再整页重渲染
  rtModelTimer = setInterval(async () => {
    if (document.hidden) return;
    try {
      const m = await tlGet("/api/models");
      const running = (m.providers || []).some(p => p.models.some(x => x.test && x.test.status === "running"));
      const el = $("agents-page");
      if (el && !el.hidden) {
        const d = rtCache || await loadRuntimes(true);
        if (d.models) { d.models = m; renderRuntimes(d); }
      }
      if (!running) { clearInterval(rtModelTimer); rtModelTimer = null; }
    } catch (e) { clearInterval(rtModelTimer); rtModelTimer = null; }
  }, 2500);
}
function rtPollQuota() {   // 额度后台刷新中: 6s 后重查重渲染(仍在刷新则继续链式等待)
  setTimeout(async () => {
    try {
      rtT = 0;
      const d = await loadRuntimes(true);
      if ($("agents-page") && !$("agents-page").hidden) renderRuntimes(d);
    } catch (e) { return; }
  }, 6000);
}
function rtPollCtl() {
  if (rtTimer) return;
  rtTimer = setInterval(async () => {
    if (document.hidden) return;
    try {
      const s = await tlGet("/api/agentctl");
      if (!s || !s.running) { clearInterval(rtTimer); rtTimer = null; refreshAgentsPage(); }
    } catch (e) { clearInterval(rtTimer); rtTimer = null; }
  }, 2000);
}
function initMagpieConnectionCard() {
  const card = $('magpie-connection-card');
  if (!card) return;
  const privateDashboard = !BOOT.static && !BOOT.readonly && !BOOT.publicOnly;
  for (const [id, buttonId, path] of [
    ['magpie-codex-url', 'magpie-codex-copy', '/v1'],
    ['magpie-claude-url', 'magpie-claude-copy', ''],
  ]) {
    const value = $(id), host = value?.querySelector('.magpie-connection-host'), button = $(buttonId);
    if (!value || !host || !button) continue;
    if (privateDashboard) {
      const address = `https://${MAGPIE_GATEWAY_HOST}:8443${path}`;
      host.textContent = MAGPIE_GATEWAY_HOST;
      value.title = address;
      button.dataset.copy = address;
      button.hidden = false;
    } else {
      button.hidden = true;
    }
  }
  card.hidden = false;
}
async function initAgentsPage() {
  const el = $("agents-page");
  if (!el) return;
  el.hidden = false;  // 双端进入 agent 页即显示(移动页签 / 桌面 cat=agent)
  bindAgentSubnav();
  if (curAgentTab === 'groups') { ensureNativeMagpie('groups'); return; }
  if (BOOT.static && BOOT.magpieUsage) {
    try { renderMagpieUsage(BOOT.magpieUsage); } catch (e) {}
  }
  if (BOOT.static && BOOT.magpieRouting) {
    try { renderMagpieRouting(BOOT.magpieRouting); } catch (e) {}
  }
  if (agentsInit) { refreshAgentsPage(); return; }
  agentsInit = true;
  if(curAgentTab === "magpie-usage") { ensureNativeMagpie("usage"); }
  else if (curAgentTab === "routing") {
    refreshMagpieRouting().catch(() => {});
  } else if (curAgentTab === "usage") {
    refreshMagpieUsage().catch(() => {});
  } else {
    refreshMagpieRouting().catch(() => {});
  }
}
let curAgentDetail = null;
let curAgentDetailTab = "basic";

function renderAgentDetailContent(data, tab) {
  if (!data) return `<div class="gempty">${escHtml(t("a_fail", { e: "No data" }))}</div>`;

  if (tab === "basic") {
    const models = data.models || {};
    const procs = data.procs || [];
    const cfg = data.config_summary || {};
    let modelRows = "";
    if (models.default) {
      modelRows += `<div class="ad-info-card">
        <span class="ad-info-label">Default Model</span>
        <span class="ad-info-val">${escHtml(models.default)}</span>
        ${models.provider ? `<span class="ad-skill-cat" style="margin-top:4px;">Provider: ${escHtml(models.provider)}</span>` : ""}
      </div>`;
    }
    if (models.opus || models.sonnet) {
      if (models.opus) {
        modelRows += `<div class="ad-info-card">
          <span class="ad-info-label">Opus Model</span>
          <span class="ad-info-val">${escHtml(models.opus)}</span>
        </div>`;
      }
      if (models.sonnet) {
        modelRows += `<div class="ad-info-card">
          <span class="ad-info-label">Sonnet Model</span>
          <span class="ad-info-val">${escHtml(models.sonnet)}</span>
        </div>`;
      }
    }
    if (models.reasoning_effort) {
      modelRows += `<div class="ad-info-card">
        <span class="ad-info-label">Reasoning Effort</span>
        <span class="ad-info-val">${escHtml(models.reasoning_effort)}</span>
      </div>`;
    }
    if (models.context_length) {
      modelRows += `<div class="ad-info-card">
        <span class="ad-info-label">Context Length</span>
        <span class="ad-info-val">${(models.context_length / 1024).toFixed(0)}k tokens</span>
      </div>`;
    }

    let fallbackHtml = "";
    if (models.fallbacks && models.fallbacks.length) {
      fallbackHtml = `<div class="ad-section">
        <div class="ad-sec-title">${icon("bolt", 13)} Fallback Providers</div>
        <div class="ad-fallback-list">
          ${models.fallbacks.map(fb => `<span class="ad-fallback-chip">${escHtml(fb.provider || "")}: <b>${escHtml(fb.model || "")}</b></span>`).join("")}
        </div>
      </div>`;
    }

    let procsHtml = "";
    if (procs.length) {
      procsHtml = `<div class="ad-section">
        <div class="ad-sec-title">${icon("terminal", 13)} ${t("agent_sec_procs")} (${procs.length})</div>
        <div class="ad-card-grid">
          ${procs.map(p => `<div class="ad-info-card">
            <span class="ad-info-label">PID ${escHtml(p.pid)} · Up ${escHtml(fmtUp(p.up_sec))}</span>
            <span class="ad-info-val">${escHtml(p.cmd || "")}</span>
            <span class="ad-info-label" style="margin-top:2px;">CPU: ${escHtml(p.cpu_pct)}% · Mem: ${escHtml(p.mem_mb)} MB</span>
          </div>`).join("")}
        </div>
      </div>`;
    }

    return `<div class="ad-section">
      <div class="ad-sec-title">${icon("cpu", 13)} ${t("agent_sec_models")}</div>
      <div class="ad-card-grid">
        <div class="ad-info-card">
          <span class="ad-info-label">Version</span>
          <span class="ad-info-val">${escHtml(data.version || "—")}</span>
        </div>
        <div class="ad-info-card">
          <span class="ad-info-label">Binary Path</span>
          <span class="ad-info-val" style="font-family:var(--mono);font-size:11px;">${escHtml(data.bin || "—")}</span>
        </div>
        ${modelRows}
      </div>
      ${fallbackHtml}
      ${procsHtml}
    </div>`;
  }

  if (tab === "skills") {
    const skills = data.skills || [];
    if (!skills.length) {
      return `<div class="gempty">${escHtml(t("agent_no_skills"))}</div>`;
    }
    return `<div class="ad-section">
      <div class="ad-sec-title">${icon("bolt", 13)} ${t("agent_sec_skills")} (${skills.length})</div>
      <div class="ad-skills-grid">
        ${skills.map(s => `<div class="ad-skill-card">
          <div class="ad-skill-top">
            <span class="ad-skill-name">${escHtml(s.name)}</span>
            <span class="ad-skill-cat">${escHtml(s.category)}</span>
          </div>
          ${s.description ? `<div class="ad-skill-desc">${escHtml(s.description)}</div>` : ""}
        </div>`).join("")}
      </div>
    </div>`;
  }

  if (tab === "platforms") {
    const gw = data.gateway || {};
    const plats = data.platforms || {};
    const pKeys = Object.keys(plats);
    const mcp = data.mcp_servers || [];
    const cfg = data.config_summary || {};
    const toolsets = cfg.platform_toolsets || [];

    let platHtml = "";
    if (pKeys.length) {
      platHtml = `<div class="ad-section">
        <div class="ad-sec-title">${icon("share", 13)} Communication Platforms (Gateway)</div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${pKeys.map(k => {
            const p = plats[k] || {};
            const st = p.state || "unknown";
            return `<div class="ad-platform-row">
              <div class="ad-platform-name">${icon("message", 15)} ${escHtml(k.toUpperCase())}</div>
              <div style="display:flex;align-items:center;gap:8px;">
                ${p.updated_at ? `<span class="ad-info-label">${escHtml(p.updated_at.slice(0, 19).replace("T", " "))}</span>` : ""}
                <span class="ad-platform-badge ${st === "connected" ? "connected" : ""}">${escHtml(st)}</span>
              </div>
            </div>`;
          }).join("")}
        </div>
      </div>`;
    }

    let toolsetsHtml = "";
    if (toolsets.length) {
      toolsetsHtml = `<div class="ad-section">
        <div class="ad-sec-title">${icon("tool", 13)} Platform Toolsets</div>
        <div class="ad-fallback-list">
          ${toolsets.map(ts => `<span class="ad-fallback-chip">${escHtml(ts)}</span>`).join("")}
        </div>
      </div>`;
    }

    let mcpHtml = "";
    if (mcp.length) {
      mcpHtml = `<div class="ad-section">
        <div class="ad-sec-title">${icon("gauge", 13)} MCP Servers (${mcp.length})</div>
        <div class="ad-card-grid">
          ${mcp.map(m => `<div class="ad-info-card">
            <span class="ad-info-label">MCP Server</span>
            <span class="ad-info-val">${escHtml(m.name)}</span>
            <span class="ad-info-label" style="font-family:var(--mono);margin-top:2px;">${escHtml(m.command)}</span>
          </div>`).join("")}
        </div>
      </div>`;
    }

    return `<div style="display:flex;flex-direction:column;gap:16px;">
      ${platHtml || `<div class="gempty">${t("agent_no_platforms")}</div>`}
      ${toolsetsHtml}
      ${mcpHtml}
    </div>`;
  }

  if (tab === "memories") {
    const mems = data.memories || {};
    const mKeys = Object.keys(mems);
    if (!mKeys.length) {
      return `<div class="gempty">${escHtml(t("agent_no_memories"))}</div>`;
    }
    return `<div class="ad-section">
      <div class="ad-sec-title">${icon("book", 13)} ${t("agent_sec_memories")}</div>
      <div style="display:flex;flex-direction:column;gap:12px;">
        ${mKeys.map(k => {
          const m = mems[k] || {};
          const topics = m.topics || [];
          return `<div class="ad-memory-box">
            <div class="ad-memory-head">
              <span class="ad-memory-title">${escHtml(k)}</span>
              <span class="ad-memory-count">t("agent_mem_count", { n: m.count || 0 })</span>
            </div>
            ${m.preview ? `<div class="ad-skill-desc" style="color:var(--text-title);">${escHtml(m.preview)}</div>` : ""}
            <div class="ad-memory-items">
              ${topics.map(tText => `<div class="ad-memory-item">${escHtml(tText)}</div>`).join("")}
            </div>
          </div>`;
        }).join("")}
      </div>
    </div>`;
  }

  if (tab === "cron") {
    const cron = data.cron || [];
    if (!cron.length) {
      return `<div class="gempty">${escHtml(t("agent_no_cron"))}</div>`;
    }
    return `<div class="ad-section">
      <div class="ad-sec-title">${icon("clock", 13)} ${t("agent_sec_cron")} (${cron.length})</div>
      <div style="display:flex;flex-direction:column;gap:10px;">
        ${cron.map(j => `<div class="ad-cron-card">
          <div class="ad-cron-top">
            <span class="ad-cron-name">${escHtml(j.name || j.id)}</span>
            <span class="ad-cron-sched">${escHtml(j.schedule || "")}</span>
          </div>
          ${j.prompt ? `<div class="ad-cron-prompt">${escHtml(j.prompt)}</div>` : ""}
          <div class="ad-cron-meta">
            <span>Status: <b style="color:${j.last_status === 'ok' ? '#4ade80' : '#f87171'}">${escHtml(j.last_status || 'never')}</b></span>
            ${j.last_run_at ? `<span>Last: ${escHtml(j.last_run_at.slice(0, 19).replace('T', ' '))}</span>` : ""}
            ${j.next_run_at ? `<span>Next: ${escHtml(j.next_run_at.slice(0, 19).replace('T', ' '))}</span>` : ""}
            ${j.origin && j.origin.platform ? `<span>Deliver: <b>${escHtml(j.origin.platform)}</b></span>` : ""}
          </div>
        </div>`).join("")}
      </div>
    </div>`;
  }

  return "";
}

function closeAgentDetail() {
  const sheet = $("agent-detail-sheet");
  if (!sheet) return;
  sheet.hidden = true;
  document.documentElement.classList.remove("traj-noscroll");
}

// 把正文顶边对准页签底边。高度交给 top/bottom，不再写 height。
function revealAgentSheetBody() {
  const sheet = $("agent-detail-sheet");
  const nav = $("agent-sheet-nav");
  const body = $("agent-sheet-body");
  if (!sheet || !body || sheet.hidden) return;
  const apply = () => {
    if (sheet.hidden) return;
    const sheetTop = sheet.getBoundingClientRect().top;
    const navBottom = nav ? nav.getBoundingClientRect().bottom : sheetTop + 132;
    const top = Math.max(0, Math.round(navBottom - sheetTop));
    body.style.top = top + "px";
    body.style.height = "";
    body.style.minHeight = "";
  };
  apply();
  requestAnimationFrame(apply);
  setTimeout(apply, 60);
}
if (!window._agentSheetRevealBound) {
  window._agentSheetRevealBound = true;
  window.addEventListener("resize", revealAgentSheetBody);
  if (window.visualViewport) window.visualViewport.addEventListener("resize", revealAgentSheetBody);
}

async function openAgentDetail(agentId) {
  const sheet = $("agent-detail-sheet");
  const title = $("agent-sheet-title");
  const sub = $("agent-sheet-sub");
  const dot = $("agent-sheet-dot");
  const pill = $("agent-sheet-pill");
  const body = $("agent-sheet-body");
  const backBtn = $("agent-sheet-back");
  const nav = $("agent-sheet-nav");
  if (!sheet || !body) return;

  curAgentDetailTab = "basic";
  sheet.hidden = false;
  sheet.classList.remove("opening"); void sheet.offsetWidth; sheet.classList.add("opening");
  document.documentElement.classList.add("traj-noscroll");
  haptic(8);
  body.innerHTML = `<div class="gempty">${escHtml(t("st_loading"))}</div>`;

  if (backBtn && !backBtn.dataset.bound) {
    backBtn.dataset.bound = "1";
    backBtn.addEventListener("click", closeAgentDetail);
  }

  // 绑定 tab 切换
  if (nav && !nav.dataset.bound) {
    nav.dataset.bound = "1";
    nav.addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip || !chip.dataset.adtab) return;
      nav.querySelectorAll(".chip").forEach(c => c.classList.remove("active"));
      chip.classList.add("active");
      curAgentDetailTab = chip.dataset.adtab;
      body.innerHTML = renderAgentDetailContent(curAgentDetail, curAgentDetailTab);
      revealAgentSheetBody();
    });
  }

  // 重置 tab 激活态
  nav?.querySelectorAll(".chip")?.forEach(c => {
    if (c.dataset.adtab === "basic") c.classList.add("active");
    else c.classList.remove("active");
  });

  try {
    let d = null;
    // 静态公网优先使用 BOOT.agentDetails
    if (BOOT && BOOT.agentDetails && BOOT.agentDetails[agentId]) {
      d = BOOT.agentDetails[agentId];
    } else if (!BOOT.static) {
      const r = await fetch("/api/agentdetail?agent=" + encodeURIComponent(agentId), { cache: "no-store" });
      if (r.status === 401) {
        body.innerHTML = authReadNotice();
        revealAgentSheetBody();
        return;
      }
      d = await r.json();
    }
    if (!d || !d.ok) throw new Error((d && d.msg) || "failed to load");
    curAgentDetail = d;

    if (title) title.textContent = t("agent_detail_title", { name: d.name });
    if (sub) sub.textContent = d.bin || "";
    if (dot) {
      dot.className = "agent-status-dot " + (d.procs && d.procs.length ? "on" : (d.installed ? "idle" : ""));
    }
    if (pill) {
      pill.className = "agent-pill " + (d.procs && d.procs.length ? "run" : (d.installed ? "idle" : "none"));
      pill.textContent = d.procs && d.procs.length ? `${t("rt_f_run")} (${d.procs.length})` : (d.installed ? t("rt_sec_idle") : t("rt_f_none"));
    }

    const sCnt = $("ad-skills-count");
    if (sCnt) sCnt.textContent = (d.skills && d.skills.length) ? `(${d.skills.length})` : "";
    const cCnt = $("ad-cron-count");
    if (cCnt) cCnt.textContent = (d.cron && d.cron.length) ? `(${d.cron.length})` : "";

    body.innerHTML = renderAgentDetailContent(d, curAgentDetailTab);
    revealAgentSheetBody();
  } catch (err) {
    body.innerHTML = `<div class="gempty">${escHtml(t("a_fail", { e: err.message }))}</div>`;
    revealAgentSheetBody();
  }
}

document.addEventListener("click", e => {
  const b = e.target.closest(".btn-agent-detail");
  if (b) {
    e.preventDefault();
    e.stopPropagation();
    openAgentDetail(b.dataset.agentId);
    return;
  }
  if (e.target.closest("#agent-sheet-back")) {
    closeAgentDetail();
    return;
  }
});

// --- Goal 详情: 双栏 KV + ANSI 彩色终端 + 活动/事件; 宽弹层 ---
function goalDetailHtml(d) {
  const esc = escHtml;
  const g = d.goal || {}, w = d.watchdog || {}, p = d.pane || {};
  const kv = (k, v) => `<span class="k">${esc(k)}</span><span class="v">${esc(v || "—")}</span>`;
  const nAct = (d.activities || []).length, nEvt = (d.events || []).length;
  const activity = (d.activities || []).map(x => `<div class="g-detail-event"><span class="kind">${esc(x.kind)}</span>${esc(x.text)}</div>`).join("");
  const events = (d.events || []).map(x => `<div class="g-detail-event"><span class="time">${esc(x.time || "")}</span><span class="kind">${esc(x.kind || "event")}</span>${esc(x.text || "")}</div>`).join("");
  const capture = (d.capture || []).join("\n");
  return `<div class="g-detail-body">
    <div class="g-detail-grid">
    <section class="g-detail-section"><h3 class="title-with-icon">${icon('gauge', 15)} ${t("g_status_detail")}</h3><div class="g-detail-kv">` +
      kv(t("g_field_status"), g.light) + kv(t("g_field_idle"), g.idle_sec == null ? "—" : t("g_seconds", { n: g.idle_sec })) +
      kv("Context", g.ctx_raw) + kv("Retry", g.retry) + kv(t("gd_progress"), (g.progress || []).join("\n")) + `</div></section>` +
    `<section class="g-detail-section"><h3 class="title-with-icon">${icon('cpu', 15)} ${t("g_runtime_detail")}</h3><div class="g-detail-kv">` +
      kv("Goal ID", g.gid || w.gid) + kv("Session", w.session) + kv("PID / Pane", `${p.pid || "—"} / ${p.pane || "—"}`) + kv(t("gd_workdir"), w.workdir) + kv("JSONL", w.jsonl) + `</div></section>
    </div>` +
    (capture ? `<section class="g-detail-section"><h3 class="title-with-icon">${icon('term', 15)} ${t("g_terminal_detail")}</h3><pre class="g-detail-log">${ansiToHtml(capture)}</pre></section>` : "") +
    `<div class="g-detail-grid">
    <section class="g-detail-section"><h3 class="title-with-icon">${icon('activity', 15)} ${t("g_activity_detail")} (${nAct})</h3><div class="g-detail-events">${activity || `<div>${t("g_no_activity")}</div>`}</div></section>` +
    `<section class="g-detail-section"><h3 class="title-with-icon">${icon('bell', 15)} ${t("g_watchdog_detail")} (${nEvt})</h3><div class="g-detail-events">${events || `<div>${t("g_no_activity")}</div>`}</div></section>
    </div>
  </div>`;
}
async function openGoalDetail(btn) {
  const modal = $("ui-modal"), title = $("ui-dialog-title"), msg = $("ui-dialog-msg"), ok = $("ui-ok"), cancel = $("ui-cancel");
  if (!modal || !title || !msg || !cancel) return;
  title.innerHTML = icon("doc", 17) + " <span>" + escHtml(btn.closest(".gcard")?.querySelector(".gname")?.textContent?.trim() || t("g_view_detail")) + "</span>";
  msg.innerHTML = `<div class="g-detail-body">${t("a_loading")}</div>`;
  if (ok) ok.hidden = true;
  cancel.textContent = t("m_close"); modal.hidden = false; document.body.classList.add("modal-open");
  modal.classList.add("detail-wide");
  const close = () => { modal.hidden = true; document.body.classList.remove("modal-open"); modal.classList.remove("detail-wide"); if (ok) ok.hidden = false; cancel.textContent = t("m_cancel"); cancel.removeEventListener("click", close); modal.removeEventListener("click", outside); document.removeEventListener("keydown", key); };
  const outside = e => { if (e.target === modal) close(); };
  const key = e => { if (e.key === "Escape") close(); };
  cancel.addEventListener("click", close); modal.addEventListener("click", outside); document.addEventListener("keydown", key);
  try {
    const q = "gid=" + encodeURIComponent(btn.dataset.gid || "") + "&session=" + encodeURIComponent(btn.dataset.session || "");
    const r = await fetch("/api/goaldetail?" + q, { cache: "no-store" });
    const d = await r.json();
    if (r.status === 401) await showLoginRequired();
    if (!r.ok || !d.ok) throw new Error(d.msg || "HTTP " + r.status);
    msg.innerHTML = goalDetailHtml(d);
  } catch (e) { msg.innerHTML = `<div class="g-detail-log">${escHtml(e.message)}</div>`; }
  cancel.focus();
}
document.addEventListener("click", e => {
  const b = e.target.closest(".g-detail-btn");
  if (!b) return;
  e.preventDefault(); e.stopPropagation(); openGoalDetail(b);
});

// --- goal 卡"标记忽略"(P1-8): 接概要页 ignoredSet, 同 goal+类型不再提醒 ---
document.addEventListener("click", (e) => {
  const b = e.target.closest(".g-ignore-btn");
  if (!b || b.classList.contains("ignored")) return;
  addIgnore(b.dataset.ignKey || "");
  b.classList.add("ignored");
  b.textContent = t("g_ignored");
  haptic(8);
  renderOverview(null);   // 概要"需要处理"同步去掉对应告警
});

// --- 移动服务卡长命令折叠/展开(P1-6): 点命令行本身切换 2 行截断 ---
document.addEventListener("click", (e) => {
  const m = e.target.closest(".mclamp");
  if (!m) return;
  m.classList.toggle("open");
  m.setAttribute("aria-expanded", m.classList.contains("open") ? "true" : "false");
});

// --- goal 卡「▶ 恢复运行」按钮: POST /api/goalresume ---
document.addEventListener("click", async (e) => {
  const btn = e.target.closest(".g-resume-btn");
  if (!btn) return;
  e.preventDefault(); e.stopPropagation();
  const cmd = btn.dataset.resumeCmd || "";
  if (!cmd) return;
  btn.disabled = true;
  const origHtml = btn.innerHTML;
  btn.textContent = "…";
  haptic(10);
  try {
    const r = await tlPost("/api/goalresume", { resume_cmd: cmd });
    if (r && r.ok) {
      btn.innerHTML = icon("ok", 12) + " " + escHtml(t("g_resumed"));
      btn.classList.add("ok");
      // 唤醒成功后，2.5 秒自动刷新 Tmux 会话列表，使新会话即时出现
      setTimeout(async () => {
        try {
          await fetchTmuxData(true);
          await fetchGoalsData(true);
          renderTmuxPage();
        } catch (_) {}
      }, 2500);
    } else {
      btn.textContent = "✗ " + escHtml((r && r.msg) || "error");
    }
  } catch (err) {
    btn.textContent = "✗ err";
  }
  setTimeout(() => {
    btn.disabled = false;
    btn.classList.remove("ok");
    btn.innerHTML = origHtml;
  }, 4000);
});

// --- Tmux 会话「⚡ 唤醒推进」按钮: 调用 Hermes 自动判断并推进任务 ---
document.addEventListener("click", async (e) => {
  const btn = e.target.closest(".btn-tmux-wake");
  if (!btn) return;
  e.preventDefault(); e.stopPropagation();
  const sname = btn.dataset.sname;
  if (!sname) return;
  btn.disabled = true;
  const origHtml = btn.innerHTML;
  btn.innerHTML = `${icon("bolt", 12)} <span>⚡ ${t("tac_wake_running")}</span>`;
  btn.classList.add("working");
  haptic(10);
  try {
    const r = await tlPost("/api/tmux/wake", { session: sname, pane: (btn.dataset.target || "").split(":")[1] || "" });
    if (r && r.ok) {
      btn.innerHTML = `${icon("ok", 12)} <span>${escHtml(r.msg || t("tac_wake_done"))}</span>`;
      btn.classList.remove("working");
      btn.classList.add("success");
      haptic(15);
      // 推进成功后，延迟 1.5 秒刷新当前会话终端画面
      setTimeout(async () => {
        try {
          await fetchTmuxData(true);
          renderTmuxPage();
        } catch (_) {}
      }, 1500);
    } else {
      btn.innerHTML = `<span>✗ ${escHtml((r && r.msg) || t("tac_wake_fail"))}</span>`;
    }
  } catch (err) {
    btn.innerHTML = `<span>✗ ${escHtml(err.message)}</span>`;
  }
  setTimeout(() => {
    btn.disabled = false;
    btn.classList.remove("working", "success");
    btn.innerHTML = origHtml;
  }, 4500);
});

// --- 定时任务「▶ 触发」按钮: POST /api/tasks/run ---
document.addEventListener("click", async (e) => {
  const btn = e.target.closest(".btn-task-trigger");
  if (!btn) return;
  e.preventDefault(); e.stopPropagation();
  const name = btn.dataset.name, kind = btn.dataset.kind, scope = btn.dataset.scope;
  if (!name) return;
  btn.disabled = true;
  const origText = btn.innerHTML;
  btn.textContent = "…";
  haptic(10);
  try {
    const r = await tlPost("/api/tasks/run", { name, kind, scope });
    if (r && r.ok) {
      btn.innerHTML = `${icon("ok", 11)} <span>${t("tac_triggered")}</span>`;
      btn.classList.add("ok");
      setTimeout(() => { tasksCache = null; loadTasks().then(renderWatchdogPanel); }, 1500);
    } else {
      btn.textContent = "✗ " + ((r && r.msg) || t("tac_fail"));
    }
  } catch (err) {
    btn.textContent = "✗ " + t("tac_error");
  }
  setTimeout(() => {
    btn.disabled = false;
    btn.classList.remove("ok");
    btn.innerHTML = origText;
  }, 3500);
});

// --- Tmux 窗格「▶ 预览」终端输出 ---
document.addEventListener("click", async (e) => {
  const btn = e.target.closest(".btn-tmux-preview");
  if (!btn) return;
  e.preventDefault(); e.stopPropagation();
  const target = btn.dataset.target;
  if (!target) return;
  const tr = btn.closest("tr");
  if (!tr) return;
  let nextRow = tr.nextElementSibling;
  if (nextRow && nextRow.classList.contains("tmux-preview-row")) {
    nextRow.remove();
    btn.classList.remove("active");
    return;
  }
  btn.classList.add("active");
  const newRow = document.createElement("tr");
  newRow.className = "tmux-preview-row";
  newRow.innerHTML = `<td colspan="6" style="padding:10px;background:rgba(0,0,0,.35);"><div class="termlog" style="max-height:220px;overflow-y:auto;font-family:ui-monospace,monospace;font-size:11px;line-height:1.35;white-space:pre-wrap;">${t("a_loading")}</div></td>`;
  tr.after(newRow);
  try {
    const r = await fetch(`/api/tmux/capture?target=${encodeURIComponent(target)}&lines=40&ansi=1`, { cache: "no-store" });
    if (r.status === 401) await showLoginRequired();
    const d = await r.json();
    const box = newRow.querySelector(".termlog");
    if (box) {
      if (d.ok && d.capture) box.innerHTML = ansiToHtml(d.capture);
      else box.textContent = t("tmux_capture_fail", { e: d.msg || t("tmux_capture_unknown") });
    }
  } catch (err) {
    const box = newRow.querySelector(".termlog");
    if (box) box.textContent = t("tmux_capture_err", { e: err.message });
  }
});

document.addEventListener("click", (e) => {
    const g = e.target.closest(".gcard");
    if (!g || !isMobile()) return;
    if (e.target.closest(".gcopy")) return;           // 复制 resume 命令: 交给全局 gcopy
    if (e.target.closest(".g-detail-btn")) return;    // 查看详情: 交给 goal 详情弹层
    if (e.target.closest(".g-ignore-btn")) return;    // 标记忽略: 交给上方忽略委托
    if (e.target.closest(".g-resume-btn")) return;    // 恢复运行: 交给上方委托
    if (g.querySelector(".gextra")) { g.classList.toggle("open"); haptic(6); }
});


// --- 服务行"详情"按钮: 弹层看完整启动命令/工作目录 (复用主题化 ui-modal) ---
document.addEventListener("click", async (e) => {
  const b = e.target.closest(".svc-detail");
  if (!b) return;
  let d = {};
  try { d = JSON.parse(decodeURIComponent(b.dataset.detail || "")); } catch (err) { return; }
  const modal = $("ui-modal"), title = $("ui-dialog-title"), msg = $("ui-dialog-msg"), cancel = $("ui-cancel");
  if (!modal || !msg || !title || !cancel) return;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  title.innerHTML = icon("doc", 17) + " <span>" + esc(d.name || "") + "</span>";
  const r = d.res || {};
  const resRows = (r.cpu === undefined ? "" :
      `<span class="k">${t("sys_cpu")}</span><span class="v">${r.cpu.toFixed(1)}%</span>`
      + `<span class="k">${t("sys_mem")}</span><span class="v">${r.mem_mb >= 1024 ? (r.mem_mb / 1024).toFixed(1) + " GB" : Math.round(r.mem_mb) + " MB"}</span>`
      + `<span class="k">${t("res_up")}</span><span class="v">${fmtUp(r.up_sec)}</span>`)
    + (d.unit ? `<span class="k">unit</span><span class="v">${esc(d.unit)}</span>` : "")
    + (d.cid ? `<span class="k">${t("detail_cid")}</span><span class="v">${esc(d.cid)}</span>` : "");
  msg.innerHTML = `<div class="svc-detail-kv">`
    + `<span class="k">${t("th_port")}</span><span class="v">${esc(d.port || "—")}</span>`
    + `<span class="k">${t("th_addr")}</span><span class="v">${esc(d.ip || "—")}</span>`
    + `<span class="k">PID</span><span class="v">${esc((d.pids || []).join(", ") || "—")}</span>`
    + resRows
    + `<span class="k">${t("th_cmd")}</span><span class="v">${esc(d.cmd || "—")}</span>`
    + `<span class="k">${t("th_cwd")}</span><span class="v">${esc(d.cwd || "—")}</span></div>`;
  const ok = $("ui-ok");
  if (ok) ok.hidden = true;
  cancel.textContent = t("m_close");
  modal.hidden = false;
  document.body.classList.add("modal-open");
  const close = () => {
    modal.hidden = true;
    document.body.classList.remove("modal-open");
    if (ok) ok.hidden = false;
    cancel.textContent = t("m_cancel");
    cancel.removeEventListener("click", close);
    modal.removeEventListener("click", outside);
    document.removeEventListener("keydown", key);
    b.focus();
  };
  const outside = e => { if (e.target === modal) close(); };
  const key = e => { if (e.key === "Escape") close(); };
  cancel.addEventListener("click", close);
  modal.addEventListener("click", outside);
  document.addEventListener("keydown", key);
  cancel.focus();
});

// --- 长按(500ms)复制 ---
function bindLongPress(root, onCopy) {
  if (!TOUCH) return;
  root.querySelectorAll(".aglog-row, .termlog").forEach(el => {
    let timer = null, sx = 0, sy = 0, moved = false;
    el.style.touchAction = "pan-x pan-y";
    el.addEventListener("touchstart", (e) => {
      if (e.touches.length !== 1) return;
      sx = e.touches[0].clientX; sy = e.touches[0].clientY; moved = false;
      timer = setTimeout(() => { if (!moved) { timer = null; onCopy(el); } }, 500);
    }, { passive: true });
    el.addEventListener("touchmove", (e) => {
      if (timer && (Math.abs(e.touches[0].clientX - sx) > 8 || Math.abs(e.touches[0].clientY - sy) > 8)) {
        clearTimeout(timer); timer = null; moved = true;
      }
    }, { passive: true });
    el.addEventListener("touchend", () => { if (timer) { clearTimeout(timer); timer = null; } }, { passive: true });
    el.addEventListener("touchcancel", () => { if (timer) { clearTimeout(timer); timer = null; } }, { passive: true });
  });
}

// --- 双击: 概览页 负载卡→Goal页 / 磁盘卡→展开top进程 ---
let lastTap = 0, lastTapEl = null;
if (TOUCH) document.addEventListener("touchend", (e) => {
  const stat = e.target.closest ? e.target.closest("#sysbar .stat") : null;
  if (!stat) return;
  const now = Date.now();
  if (now - lastTap < 300 && stat === lastTapEl) {
    lastTap = 0;
    if (stat.dataset.k === "load") { openActivityTasks(); haptic(10); }
  } else { lastTap = now; lastTapEl = stat; }
}, { passive: true });

// --- 触摸手势: 横向滑动不再用于切页(改由底部页签按钮切换),
//     横向手势交给原生滚动, 让 .act-repos-scroll / .filters 等横向容器可滑动查看被裁剪的内容 ---

// --- 负载/CPU 折线图(最近 24 采样, 捏合调时间窗, 右上角可切换 PVE / grok-bot) ---
const chart = $("chart");
const chartTip = $("chart-tip");
if (chartTip) document.body.appendChild(chartTip);
let chartHost = "pve";
let chartDrawState = null;
let chartHoverIndex = -1;
let chartPointerClientX = 0;
let chartPointerFrame = 0;
let staticChartOffset = 0;
let chartReplayTimer = null;
const chartReplayMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
let chartVisible = false;
let displayedChartSnapshot = null;
function chartData() {
  const points = publicSnapshotState.machine?.chartData;
  if (Array.isArray(points) && points.length) return points;
  if (Array.isArray(BOOT.chartData) && BOOT.chartData.length) return BOOT.chartData;
  const fallback = !BOOT.static && Array.isArray(machinesCache.data?.pveChartData)
    ? machinesCache.data.pveChartData : publicSnapshotState.machine?.pveChartData;
  return Array.isArray(fallback) ? fallback : [];
}
function remoteChartData() {
  const raw = (!BOOT.static && Array.isArray(machinesCache.data?.grokChartData) && machinesCache.data.grokChartData.length)
    ? machinesCache.data.grokChartData
    : (publicSnapshotState.machine?.grokChartData || BOOT.grokChartData || publicSnapshotState.machine?.grokBotChartData || BOOT.grokBotChartData);
  if (!Array.isArray(raw)) return [];
  return raw.filter(p => p && Number.isFinite(Number(p.t))).sort((a, b) => a.t - b.t);
}
function activeChartData() {
  if (chartHost === "grok-bot") {
    const remote = remoteChartData();
    if (remote.length) return remote.length > 48 ? remote.slice(-48) : remote;
  }
  return chartData();
}
function syncChartHostSwitch() {
  const sw = $("chart-host-switch");
  const hasRemote = remoteChartData().length > 0;
  if (!hasRemote && chartHost !== "pve") chartHost = "pve";
  if (!sw) return;
  sw.hidden = !hasRemote;
  sw.querySelectorAll("[data-chart-host]").forEach(btn => {
    btn.setAttribute("aria-pressed", String(btn.dataset.chartHost === chartHost));
  });
}
function syncStaticChartReplay() {
  syncChartHostSwitch();
  const all = activeChartData();
  if (chartVisible && !document.hidden && !chartReplayMotionQuery.matches && all.length > 1) {
    if (!chartReplayTimer) {
      chartReplayTimer = setInterval(() => {
        const pts = activeChartData();
        if (pts.length <= 1) return;
        staticChartOffset = (staticChartOffset + 1) % pts.length;
        drawChart();
      }, 1000);
    }
  } else if (chartReplayTimer) {
    clearInterval(chartReplayTimer);
    chartReplayTimer = null;
  }
}
let chartWin = 24;
function chartIndexAt(clientX) {
  const state = chartDrawState;
  if (!state || !state.data.length) return -1;
  const x = clientX - chart.getBoundingClientRect().left;
  const first = state.X(0), last = state.X(state.data.length - 1);
  if (x < first - 8 || x > last + 8) return -1;
  if (state.data.length === 1) return 0;
  return Math.max(0, Math.min(state.data.length - 1, Math.round((x - first) / state.step)));
}
function formatChartTime(ts) {
  return Number.isFinite(Number(ts))
    ? new Intl.DateTimeFormat(LOCALE_TAG, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(Number(ts)))
    : "—";
}
function updateChartTooltip(index) {
  if (!chartTip || !chartDrawState) return;
  const state = chartDrawState;
  const sample = state.data[index];
  if (!sample) { chartTip.hidden = true; return; }
  chartTip.innerHTML = `<time class="chart-tip-time">${escHtml(formatChartTime(sample.t))}</time><div class="chart-tip-rows">` +
    state.series.map(item => {
      const value = sample[item.key];
      return `<div class="chart-tip-row"><span><i style="background:${escAttr(item.color)}"></i>${escHtml(item.label)}</span><b>${value == null || !Number.isFinite(Number(value)) ? "—" : escHtml(item.format(value))}</b></div>`;
    }).join("") + `</div>`;
  chartTip.hidden = false;
  const rect = chart.getBoundingClientRect();
  const tip = chartTip.getBoundingClientRect();
  const x = rect.left + state.X(index);
  const maxRight = Math.min(innerWidth - 10, rect.right);
  const leftPos = x + 12 + tip.width <= maxRight ? x + 12 : Math.max(10, x - tip.width - 12);
  chartTip.style.left = `${leftPos}px`;
  chartTip.style.top = `${Math.max(10, Math.min(innerHeight - tip.height - 10, rect.top + 8))}px`;
}
function drawChart(now = performance.now()) {
  if (!chart) return;
  syncChartHostSwitch();
  const rect = chart.getBoundingClientRect();
  const w = Math.round(rect.width || chart.clientWidth);
  const h = Math.round(rect.height || chart.clientHeight || 150);
  if (w <= 0 || h <= 0) {
    requestAnimationFrame(() => { if (chart.clientWidth > 0) drawChart(); });
    return;
  }
  const dpr = window.devicePixelRatio || 1;
  const targetW = Math.round(w * dpr);
  const targetH = Math.round(h * dpr);
  if (chart.width !== targetW || chart.height !== targetH) {
    chart.width = targetW;
    chart.height = targetH;
  }
  const ctx = chart.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const all = activeChartData();
  const emptyEl = $("chart-empty");
  const winEl = $("chart-win");
  if (!all.length) {
    chartDrawState = null;
    chartHoverIndex = -1;
    if (chartTip) chartTip.hidden = true;
    if (emptyEl) emptyEl.style.display = "";
    if (winEl) winEl.textContent = "";
    return;
  }
  if (emptyEl) emptyEl.style.display = "none";
  const winSize = Math.min(chartWin, all.length);
  if (winEl) winEl.textContent = t("chart_win", { n: winSize });

  const offset = chartReplayMotionQuery.matches
    ? Math.max(0, all.length - winSize)
    : ((staticChartOffset % all.length) + all.length) % all.length;
  const data = Array.from({ length: winSize }, (_, i) => all[(offset + i) % all.length]);

  const maxL = Math.max(2, ...all.map(d => Number(d.load) || 0));
  const step = (w - 24) / Math.max(winSize - 1, 1);
  const X = i => (w - 12) - (data.length - 1 - i) * step;

  // 主题色从 CSS 变量读取(getComputedStyle), 明暗主题切换即跟随
  const cs = getComputedStyle(document.documentElement);
  const cssVar = (n) => cs.getPropertyValue(n).trim();
  const CH = { cpu: cssVar("--ch-cpu") || "#0a84ff", load: cssVar("--ch-load") || "#30d158",
               mem: cssVar("--ch-mem") || "#ff9f0a", swap: cssVar("--ch-swap") || "#bf5af2",
               grid: cssVar("--ch-grid") || "rgba(255,255,255,.08)" };
  const bgColor = cssVar("--bg-elev") || "#11151c";
  // 网格线
  ctx.strokeStyle = CH.grid; ctx.lineWidth = 1;
  [0.25, 0.5, 0.75].forEach(f => { ctx.beginPath(); ctx.moveTo(0, h * f); ctx.lineTo(w, h * f); ctx.stroke(); });

  // 实际系统曲线只使用真实采样；完整折线每秒向左步进一格，两台机器完全一致。
  const series = [
    { key: "cpu", label: t("sys_cpu"), color: CH.cpu, format: v => `${Number(v).toFixed(1)}%`, y: d => h - 6 - (Number(d.cpu) || 0) / 100 * (h - 18) },
    { key: "mem", label: t("sys_mem"), color: CH.mem, format: v => `${Number(v).toFixed(1)}%`, y: d => h - 6 - (Number(d.mem) || 0) / 100 * (h - 18) },
    { key: "swap", label: "Swap", color: CH.swap, format: v => `${Number(v).toFixed(1)}%`, y: d => h - 6 - (Number(d.swap) || 0) / 100 * (h - 18) },
    { key: "load", label: t("sys_load"), color: CH.load, format: v => Number(v).toFixed(2), y: d => h - 6 - (Number(d.load) || 0) / maxL * (h - 18) },
  ];
  chartDrawState = { data, w, h, step, X, series, host: chartHost };
  if (chartHoverIndex >= data.length) chartHoverIndex = data.length - 1;

  const isValid = (d, key) => d && d[key] != null && Number.isFinite(Number(d[key]));
  const drawLine = (item, width) => {
    ctx.strokeStyle = item.color;
    ctx.lineWidth = width;
    ctx.beginPath();
    let started = false;
    data.forEach((d, i) => {
      if (!isValid(d, item.key)) { started = false; return; }
      const x = X(i), y = item.y(d);
      if (started) ctx.lineTo(x, y);
      else { ctx.moveTo(x, y); started = true; }
    });
    ctx.stroke();
    ctx.fillStyle = item.color;
    data.forEach((d, i) => {
      if (!isValid(d, item.key)) return;
      ctx.beginPath(); ctx.arc(X(i), item.y(d), 2.1, 0, Math.PI * 2); ctx.fill();
    });
  };
  series.forEach(item => drawLine(item, item.key === "load" ? 1.8 : 1.6));

  if (chartHoverIndex >= 0 && data[chartHoverIndex]) {
    const pointX = X(chartHoverIndex);
    ctx.strokeStyle = CH.grid; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(pointX, 0); ctx.lineTo(pointX, h); ctx.stroke(); ctx.setLineDash([]);
    series.forEach(item => {
      if (!isValid(data[chartHoverIndex], item.key)) return;
      ctx.beginPath(); ctx.arc(pointX, item.y(data[chartHoverIndex]), 4.4, 0, Math.PI * 2);
      ctx.fillStyle = item.color; ctx.fill();
      ctx.strokeStyle = bgColor; ctx.lineWidth = 1.5; ctx.stroke();
    });
    updateChartTooltip(chartHoverIndex);
  }

  // 图例(现代无衬线体防宽体字畸变; 加浅描边防止高负载折线穿过文字时看不清)
  ctx.font = "600 11px system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'SF Pro Text', sans-serif";
  const latestVal = (key) => {
    for (let i = data.length - 1; i >= 0; i--) {
      if (isValid(data[i], key)) return Number(data[i][key]);
    }
    return null;
  };
  const fmtPct = v => v == null ? "—" : v.toFixed(1) + "%";
  const fmtLoad = v => v == null ? "—" : v.toFixed(1);
  const drawLegend = (color, text, y) => {
    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineWidth = 3;
    ctx.strokeStyle = bgColor;
    ctx.strokeText(text, 8, y);
    ctx.fillStyle = color;
    ctx.fillText(text, 8, y);
    ctx.restore();
  };
  drawLegend(CH.cpu, "CPU " + fmtPct(latestVal("cpu")), 16);
  drawLegend(CH.mem, "mem " + fmtPct(latestVal("mem")), 32);
  drawLegend(CH.swap, "swap " + fmtPct(latestVal("swap")), 48);
  drawLegend(CH.load, "load " + fmtLoad(latestVal("load")), 64);
}
document.querySelectorAll("#chart-host-switch [data-chart-host]").forEach(btn => {
  btn.addEventListener("click", () => {
    const next = btn.dataset.chartHost;
    if (!next || next === chartHost) return;
    chartHost = next;
    staticChartOffset = 0;
    chartHoverIndex = -1;
    if (chartTip) chartTip.hidden = true;
    syncStaticChartReplay();
    drawChart();
  });
});
if (chart) {
  chart.addEventListener("pointerdown", e => {
    if (e.pointerType !== "touch" || !e.isPrimary) return;
    chartHoverIndex = chartIndexAt(e.clientX);
    if (chartHoverIndex < 0 && chartTip) chartTip.hidden = true;
    drawChart();
  });
  document.addEventListener("pointerdown", e => {
    if (e.pointerType === "touch" && !chart.contains(e.target) && chartHoverIndex >= 0) {
      chartHoverIndex = -1;
      if (chartTip) chartTip.hidden = true;
      drawChart();
    }
  });
  chart.addEventListener("pointermove", e => {
    chartPointerClientX = e.clientX;
    if (chartPointerFrame) return;
    chartPointerFrame = requestAnimationFrame(() => {
      chartPointerFrame = 0;
      const index = chartIndexAt(chartPointerClientX);
      if (index !== chartHoverIndex) {
        chartHoverIndex = index;
        if (index < 0 && chartTip) chartTip.hidden = true;
        drawChart();
      }
    });
  });
  chart.addEventListener("pointerleave", e => {
    if (e.pointerType === "touch") return;
    chartHoverIndex = -1;
    if (chartTip) chartTip.hidden = true;
    drawChart();
  });
  window.addEventListener("resize", () => requestAnimationFrame(drawChart));
  mqMobile.addEventListener("change", () => requestAnimationFrame(drawChart));
  if (window.ResizeObserver) {
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) drawChart();
      }
    });
    ro.observe(chart);
    const wrap = $("chart-wrap");
    if (wrap) ro.observe(wrap);
  }
  if (window.IntersectionObserver) {
    const chartObserver = new IntersectionObserver(entries => {
      const visible = entries.some(entry => entry.isIntersecting);
      if (visible !== chartVisible) {
        chartVisible = visible;
        syncStaticChartReplay();
      }
    });
    chartObserver.observe(chart);
  } else {
    chartVisible = true;
    syncStaticChartReplay();
  }
  chartReplayMotionQuery.addEventListener("change", () => { syncStaticChartReplay(); drawChart(); });
  document.addEventListener("visibilitychange", syncStaticChartReplay);
  requestAnimationFrame(drawChart);
  setTimeout(drawChart, 150);
  // 捏合调整时间窗: 两指距离变化 → chartWin 4..24
  let pinch = null;
  chart.addEventListener("touchstart", (e) => {
    if (e.touches.length === 2)
      pinch = { d: Math.hypot(e.touches[0].clientX - e.touches[1].clientX,
                              e.touches[0].clientY - e.touches[1].clientY), win: chartWin };
  }, { passive: true });
  chart.addEventListener("touchmove", (e) => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX,
                         e.touches[0].clientY - e.touches[1].clientY);
    const win = Math.round(Math.max(4, Math.min(24, pinch.win * pinch.d / d)));
    if (win !== chartWin) { chartWin = win; staticChartOffset = 0; syncStaticChartReplay(); drawChart(); }
  }, { passive: false });
  chart.addEventListener("touchend", () => { if (pinch) { pinch = null; haptic(8); } }, { passive: true });
}

// --- 轮询暂停: 页面不可见时停一切(visibilitychange 埋点) ---
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    console.log("[svc-dashboard] visibilitychange -> hidden, polling paused");
  } else {
    console.log("[svc-dashboard] visibilitychange -> visible, polling resumed");
    if (!BOOT.static && autoOn && !autoLocked) load(false); // 回前台立即刷一次(锁定时不刷)
  }
});

// --- 手机端 30s 自动刷新(省电); 桌面保持 AUTO ---
const MOBILE_REFRESH_SEC = 30;
let autoSec = AUTO;
function applyAutoSec() {
  if (BOOT.static) return;
  const sec = isMobile() ? MOBILE_REFRESH_SEC : AUTO;
  if (sec !== autoSec) {
    autoSec = sec;
    clearInterval(autoTimer);
    autoTimer = setInterval(autoTick, autoSec * 1000);
    console.log("[svc-dashboard] auto refresh interval -> " + autoSec + "s");
  }
}
mqMobile.addEventListener("change", applyAutoSec);
let autoTimer = BOOT.static ? null : setInterval(autoTick, autoSec * 1000);
function autoTick() {
  if (BOOT.static) return;
  if (autoOn && !autoLocked && !document.hidden) {  // 长按锁定时 30s 自动刷新完全停止
    console.log("[svc-dashboard] auto refresh tick");
    if (filter === "manage") loadManage();
    else load(true);
  }
}
applyAutoSec();

// Static pages use the shared GitHub freshness scheduler.
if (!BOOT.static) setInterval(() => {
  if (document.hidden || (isMobile() ? page !== 1 : curCat !== 'activity')) return;
  if (prState().tab !== 'feed') return;
  renderActivityPage();
}, 30000);

/* ================================================================
   明暗主题: 跟随系统 / 手动深色 / 手动浅色(localStorage 记住)。
   html[data-theme] 覆盖 prefers-color-scheme; meta theme-color 同步;
   切换后 canvas 图表按新 CSS 变量重绘。 */
const THEME_KEY = "svc-theme";
let themeMQ = window.matchMedia("(prefers-color-scheme: light)");
function currentTheme() {
  return document.documentElement.getAttribute("data-theme") || "auto";
}
function syncThemeToggle() {
  const btn = $("theme-toggle");
  if (!btn) return;
  const effective = currentTheme() === "auto" ? (themeMQ.matches ? "light" : "dark") : currentTheme();
  const key = effective === "dark" ? "theme_switch_light" : "theme_switch_dark";
  btn.dataset.effective = effective;
  btn.setAttribute("aria-label", t(key));
  btn.title = t(key);
}
function applyThemeMeta() {
  const cs = getComputedStyle(document.documentElement);
  const bg = cs.getPropertyValue(isMobile() ? '--app-bg' : '--bg').trim() || "#0a0a0a";
  document.querySelector('meta[name="theme-color"]').setAttribute("content", bg);
}
function setTheme(mode) {
  if (mode === "auto") {
    document.documentElement.removeAttribute("data-theme");
    try { localStorage.removeItem(THEME_KEY); } catch (e) {}
  } else {
    document.documentElement.setAttribute("data-theme", mode);
    try { localStorage.setItem(THEME_KEY, mode); } catch (e) {}
  }
  document.querySelectorAll("#theme-chips .chip").forEach(c =>
    c.classList.toggle("active", c.dataset.thm === mode));
  syncThemeToggle();
  applyThemeMeta();
  drawChart();          // canvas 色值跟随 CSS 变量重绘
  console.log("[svc-dashboard] theme -> " + mode);
}
// 主题切换 toast(与长按锁定共用)
function themeToast(msg) {
  const d = document.createElement("div");
  d.className = "copy-toast";
  d.innerHTML = icon("auto", 13) + " " + msg;
  document.body.appendChild(d);
  setTimeout(() => { d.style.opacity = "0"; setTimeout(() => d.remove(), 350); }, 1400);
}
document.addEventListener("click", (e) => {
  const c = e.target.closest("#theme-chips .chip");
  if (!c) return;
  haptic(6);
  setTheme(c.dataset.thm);
});
$("theme-toggle")?.addEventListener("click", () => {
  const effective = currentTheme() === "auto" ? (themeMQ.matches ? "light" : "dark") : currentTheme();
  setTheme(effective === "dark" ? "light" : "dark");
});
setTheme(currentTheme());   // 初始化(含 localStorage 恢复 + meta 同步)
themeMQ.addEventListener("change", () => { syncThemeToggle(); applyThemeMeta(); drawChart(); });  // 跟随系统档: 系统切换即更新

// --- 日志页选择器变化 ---
if ($("logagent-sel")) $("logagent-sel").addEventListener("change", loadLogView);

// ================================================================
// 工具页: 健康检查 / 垃圾清理 / 网络速测 / 用户服务 / 计划任务
// ================================================================
const TL_CONF = BOOT.tl || { hosts: {} };
let toolsInited = false;

function fmtB(n) {
  if (n == null) return "—";
  if (n < 1024) return n + " B";
  const u = ["K", "M", "G", "T"];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return n.toFixed(n >= 100 ? 0 : 1) + " " + u[i];
}

async function tlGet(url) {
  const withLang = (u) => u + (u.includes("?") ? "&" : "?") + "lang=" + encodeURIComponent(LANG);
  const r = await fetch(withLang(url), { cache: "no-store" });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.msg || ("HTTP " + r.status)), { code: d.code });
  return d;
}
async function tlPost(url, body) {
  const r = await apiPost(url, body);
  return r.json().catch(() => ({ ok: false, msg: "bad json" }));
}

// --- F2 健康检查 ---
async function runHealth() {
  const btn = $("tl-health-run"), body = $("tl-health-body");
  btn.textContent = t("tl_health_loading");
  try {
    const h = await tlGet("/api/health");
    renderHealth(h);
  } catch (e) {
    body.innerHTML = `<div class='gempty t-red'>${icon("err", 13)} ${escHtml(e.message)}</div>`;
  }
  btn.textContent = t("tl_health_run");
}

function renderHealth(h) {
  const body = $("tl-health-body");
  const big = h.overall === "ok" ? "<span class='t-green'>" + icon("ok", 18) + "</span>"
    : h.overall === "warn" ? "<span class='t-warn'>" + icon("warn", 18) + "</span>"
    : "<span class='t-red'>" + icon("err", 18) + "</span>";
  const rows = [];
  const row = (cls, name, val) =>
    `<div class='tl-row'><span class='tl-dot ${cls}'></span><span class='tl-name'>${escHtml(name)}</span><span class='tl-val'>${val}</span></div>`;
  const s = h.sys || {};
  const la = s.loadavg || [];
  rows.push(row(la[2] > (s.cpu_count || 1) ? "warn" : "", t("tl_h_load"),
    `<b>${la.join(" / ") || "—"}</b> / ${s.cpu_count || "?"}`));
  rows.push(row(s.cpu_usage > 90 ? "warn" : "", t("tl_h_cpu"), `<b>${s.cpu_usage}%</b>`));
  rows.push(row((s.mem || {}).percent >= 90 ? "bad" : (s.mem || {}).percent >= 75 ? "warn" : "",
    t("tl_h_mem"), `<b>${(s.mem || {}).percent}%</b> · ${fmtB((s.mem || {}).used)}/${fmtB((s.mem || {}).total)}`));
  const sw = s.swap || {};
  rows.push(row(sw.percent >= 90 ? "bad" : sw.percent >= 50 ? "warn" : "", t("tl_h_swap"), sw.total ? `<b>${sw.percent}%</b> · ${fmtB(sw.used)}/${fmtB(sw.total)}` : "—"));
  const dk = s.disk || {};
  rows.push(row(dk.percent >= 90 ? "bad" : dk.percent >= 80 ? "warn" : "", t("tl_h_disk"),
    `<b>${dk.percent}%</b> · ${fmtB(dk.free)} ${t("tl_h_free")}`));
  if (h.temp) rows.push(row(h.temp.c >= 80 ? "bad" : h.temp.c >= 65 ? "warn" : "",
    `${t("tl_h_temp")} (${escHtml(h.temp.type)})`, `<b>${h.temp.c}°C</b>`));
  const dt = h.disk_trend || {};
  let trendTxt = t("tl_h_trend_base");
  if (dt.eta_full) trendTxt = t("tl_h_trend_days", { g: fmtB(dt.growth_per_day), d: escHtml(dt.eta_full) });
  else if (dt.days > 1) trendTxt = t("tl_h_trend_base") + ` (${dt.days}d)`;
  rows.push(row(dt.days_left != null && dt.days_left < 30 ? "warn" : "", t("tl_h_trend"), trendTxt));
  (h.procs || []).forEach(p => rows.push(row(p.alive ? "" : "bad", `${t("tl_h_procs")} · ${escHtml(p.name)}`,
    p.alive ? `PID ${p.pid}` : "DOWN")));
  const ports = h.ports || [];
  const up = ports.filter(x => x.up).length;
  // P1-12 去重: 端口/WD 摘要只保留大字告警头(3 秒判断), 删下方两行重复; 端口明细预览保留
  const wdCnt = (h.watchdog_1h || {}).count;
  const headTxt = `${h.overall === "ok" ? t("st_all_ok") : t("st_alert", { n: (ports.length - up) + wdCnt })}`
    + ` · ${t("tl_h_ports")} ${up}/${ports.length} · ${t("tl_h_wd")} ${wdCnt}`;
  body.innerHTML = `<div class='tl-row tl-head-big'><span>${big}</span><span class='tl-name'>${headTxt}</span></div>` + rows.join("") +
    (ports.length ? `<div class='tl-docker-pre' id='tl-ports-pre'>${ports.map(x =>
      `${x.up ? "●" : "○"} :${x.port} ${escHtml(x.name)}`).join("\n")}</div>` : "");
}

// --- Read-only Pages entry; connection IPs are omitted from the header. ---
function renderConnbar() {
  const grid = $("conn-grid");
  if (!grid) return;
  let h = "";
  if (BOOT.readonly) {
    const currentHost = String(location.hostname || "");
    const onlineHost = /^192\.168\./.test(currentHost) ? currentHost
      : (/^100\.(?:6[4-9]|[7-9]\d|1\d\d)\./.test(currentHost) ? currentHost : TS_HOST);
    const badge = `${icon('lock', 12)} ${escHtml(t('st_readonly'))}`;
    h = onlineHost
      ? `<a class="h-badge-ro h-online-link" href="${escAttr(`http://${onlineHost}/`)}" title="${escAttr(t('st_online_hint'))}" aria-label="${escAttr(t('st_online'))}">${badge} <span class="h-ro-arrow">↗ ${escHtml(t('st_online'))}</span></a>`
      : `<span class="h-badge-ro">${badge}</span>`;
  }
  grid.innerHTML = h;
  syncConnbarVisibility();
}

function syncConnbarVisibility() {
  const grid = $("conn-grid");
  const home = isMobile() ? page === 0 : curCat === "home";
  // Keep the static-page online link visible; no live IP chips are rendered.
  if (grid) grid.querySelectorAll(".h-live-conn").forEach(el => { el.hidden = !home; });
}

// --- F3 垃圾清理 ---
const CLEAN_IDS = ["journal", "apt", "tmp_old", "hermes_cache", "omp_jsonl", "binobj"];
let cleanItems = [];

async function cleanScan() {
  const btn = $("tl-clean-scan"), body = $("tl-clean-body");
  btn.textContent = t("tl_clean_scanning");
  body.innerHTML = `<div class='gempty'>${t("tl_clean_scanning")}</div>`;
  try {
    const d = await tlPost("/api/cleanup", { dry_run: true });
    cleanItems = (d.items || []).filter(x => !x.display_only);
    const docker = (d.items || []).find(x => x.display_only);
    let h = cleanItems.map(x => {
      const selected = x.safe !== false;
      return `<div class='tl-cleanrow'>` +
        `<span class='clean-toggle${selected ? " selected" : ""}' data-clean='${x.id}' role='button' tabindex='0' aria-pressed='${selected}'>${icon(selected ? "ok" : "dot", 14)}</span>` +
        `<span class='lbl'>${escHtml(x.detail || x.id)}${x.error ? ` <small style='color:var(--c-red)'>${escHtml(x.error)}</small>` : ""}</span>` +
        `<span class='sz'>${fmtB(x.size)}</span></div>`;
    }).join("");
    h += `<div class='tl-row'><span class='tl-dot off'></span><span class='tl-name'>${t("tl_clean_total")}</span>` +
      `<span class='tl-val'><b>${fmtB(cleanItems.reduce((a, x) => a + (x.size || 0), 0))}</b></span></div>`;
    if (docker && docker.raw) {
      h += `<h3 class="title-with-icon" style='margin-top:12px'>${icon('trash', 15)} ${t("tl_clean_docker")}</h3><div class='tl-docker-pre'>${escHtml(docker.raw)}</div>` +
        `<span class='btn tl-run' id='tl-clean-docker' role='button' tabindex='0'>${t("tl_clean_docker_prune")}</span>`;
    }
    body.innerHTML = h;
    body.querySelectorAll(".clean-toggle").forEach(toggle => toggle.addEventListener("click", () => {
      const selected = !toggle.classList.toggle("selected");
      toggle.setAttribute("aria-pressed", selected);
      toggle.innerHTML = icon(selected ? "ok" : "dot", 14);
    }));
    $("tl-clean-exec").hidden = false;
    const dp = $("tl-clean-docker");
    if (dp) dp.addEventListener("click", async () => {
      if (!await uiConfirm(t("tl_clean_docker_confirm"))) return;
      dp.textContent = "…";
      const r = await tlPost("/api/cleanup", { action: "docker_prune" });
      dp.innerHTML = icon(r.ok ? "ok" : "err", 13) + " " + t("tl_clean_docker_prune");
      uiNotice(r.msg || "");
    });
  } catch (e) {
    body.innerHTML = `<div class='gempty t-red'>${icon("err", 13)} ${escHtml(e.message)}</div>`;
  }
  btn.textContent = t("tl_clean_scan");
}

async function cleanExec() {
  const ids = [...document.querySelectorAll(".clean-toggle.selected")].map(x => x.dataset.clean);
  if (!ids.length) return;
  if (!await uiConfirm(t("tl_clean_confirm"))) return;
  const btn = $("tl-clean-exec"), body = $("tl-clean-body");
  btn.textContent = "…";
  const d = await tlPost("/api/cleanup", { dry_run: false, items: ids });
  const rows = (d.results || []).map(r =>
    `<div class='tl-cleanrow'><span class='tl-dot ${r.ok ? "" : "bad"}'></span>` +
    `<span class='lbl'>${escHtml(r.id)}<small>${escHtml(r.msg || "")}</small></span>` +
    `<span class='sz'>${fmtB(r.freed)}</span></div>`).join("");
  body.innerHTML = rows +
    `<div class='tl-row'><span class='tl-dot off'></span><span class='tl-name'>${t("tl_clean_freed")}</span>` +
    `<span class='tl-val'><b>${fmtB(d.df_freed)}</b></span></div>`;
  btn.textContent = t("tl_clean_exec");
  btn.hidden = true;
}

// --- F3b AI 一键清理 (首页面板 + 全屏日志弹层) ---
let _aiTimer = null;
const _aiPoll = async () => {
  try { return await tlGet("/api/aicleanup"); } catch (e) { return { status: "unknown", log_tail: "" }; }
};
async function aiOpenModal() {
  const modal = $("aiclean-modal");
  modal.hidden = false;
  document.body.classList.add("modal-open");
  aiRefresh();          // 立即拉一次并进入轮询
}
function aiCloseModal() {
  $("aiclean-modal").hidden = true;
  document.body.classList.remove("modal-open");
  clearTimeout(_aiTimer);
  aiStatusChip();       // 首页 chip 同步一次
}
async function aiRefresh() {
  const st = await _aiPoll();
  const log = $("aiclean-modal-log"), chip = $("aiclean-modal-st");
  // 展示最近一次运行的完整日志 (从 ===== 分隔符起), 无则提示
  const tail = st.log_tail || "";
  const lastRun = tail.lastIndexOf("===== aiclean start");
  log.textContent = lastRun >= 0 ? tail.slice(lastRun) : (tail || t("tl_aiclean_running"));
  log.scrollTop = log.scrollHeight;
  chip.textContent = st.status === "running" ? `${t("tl_aiclean_running")} ${st.elapsed_s ?? 0}s`
                  : st.status === "error" ? "✗ error" : "✓ done";
  chip.className = "aiclean-st " + st.status;
  const rerun = $("aiclean-modal-rerun");
  clearTimeout(_aiTimer);
  if (st.status === "running") _aiTimer = setTimeout(aiRefresh, document.hidden ? 5000 : 2000);   // 后台标签降频
  else aiStatusChip();
}
async function aiStatusChip() {   // 首页面板按钮/状态行
  const el = $("hp-aiclean-status"); if (!el) return;
  const st = await _aiPoll();
  el.textContent = st.status === "running" ? `${t("tl_aiclean_running")} ${st.elapsed_s ?? 0}s`
                : st.status === "error" ? "✗ " + t("tl_aiclean_lasterr") : "✓ " + t("tl_aiclean_idle");
  el.className = "hp-aiclean-st " + st.status;
  const btn = $("hp-aiclean-run");
  if (btn) btn.textContent = st.status === "running" ? t("tl_aiclean_running") : t("tl_aiclean_run");
}
async function aiRerun() {
  if (!await uiConfirm(t("tl_aiclean_confirm"))) return;
  const r = await tlPost("/api/aicleanup", {});
  if (!r.ok) { uiNotice(r.msg || "failed"); return; }
  aiRefresh();
}
async function aiCleanHome() {
  const st = await _aiPoll();
  if (st.status === "running") { aiOpenModal(); return; }        // 在跑: 直接看实时日志
  // 空闲: 每次点击都发起一轮新清理(确认弹窗防误触)——不再"只带你看上次报告",
  // 旧报告仍在弹层日志里, 看报告→弹层底部"发起一轮新清理"重跑也保留
  if (!await uiConfirm(t("tl_aiclean_confirm"))) return;
  const btn = $("hp-aiclean-run");
  if (btn) btn.textContent = "…";
  const r = await tlPost("/api/aicleanup", {});
  if (!r.ok) { uiNotice(r.msg || "failed"); if (btn) btn.textContent = t("tl_aiclean_run"); return; }
  aiOpenModal();
}

// --- G3 网络速测 ---
async function netRun() {
  const btn = $("tl-net-run"), body = $("tl-net-body");
  btn.textContent = t("tl_net_run_ing");
  body.innerHTML = `<div class='gempty'>${t("tl_net_run_ing")}</div>`;
  try {
    const d = await tlGet("/api/nettest");
    const ts = d.tailscale || {};
    body.innerHTML =
      `<div class='tl-netrow'><span class='tl-name'>${t("tl_net_ext")} (min ${d.samples.length})</span><span class='sep'></span><span class='tl-val'><b>${d.latency_ms != null ? d.latency_ms + " ms" : icon("err", 12)}</b> ${escHtml(d.error || "")}</span></div>` +
      `<div class='tl-netrow'><span class='tl-name'>${t("tl_net_ts")}${ts.peer ? " · " + escHtml(ts.peer) : ""}</span><span class='sep'></span><span class='tl-val'><b>${ts.rtt_ms != null ? ts.rtt_ms + " ms" : escHtml(ts.msg || "—")}</b></span></div>`;
  } catch (e) {
    body.innerHTML = `<div class='gempty t-red'>${icon("err", 13)} ${escHtml(e.message)}</div>`;
  }
  btn.textContent = t("tl_net_run");
}

// --- G2 用户级服务重启(I-KNOW 护栏) ---
async function usvcLoad() {
  const body = $("tl-usvc-body");
  body.innerHTML = `<div class='gempty'>${t("tl_usvc_loading")}</div>`;
  try {
    const d = await tlGet("/api/uservice");
    const unlocked = localStorage.getItem("svc-usvc") === "I-KNOW";
    body.innerHTML = (d.units || []).length ? (d.units || []).map(u => {
      const act = u.active === "active";
      return `<div class='tl-row'><span class='tl-dot ${act ? "" : "warn"}'></span>` +
        `<span class='tl-name'>${escHtml(u.unit)}<br><small style='color:var(--text-dead)'>${escHtml(u.desc)}</small></span>` +
        (unlocked ? `<span class='btn tl-run' data-usvc='${escAttr(u.unit)}' role='button' tabindex='0'>${t("tl_usvc_restart")}</span>` : "") +
        `</div>`;
    }).join("") : `<div class='gempty'>${t("tl_usvc_none")}</div>`;
    body.querySelectorAll("[data-usvc]").forEach(b => b.addEventListener("click", async () => {
      if (!await uiConfirm(`${t("tl_usvc_restart")} ${b.dataset.usvc}?`)) return;
      b.textContent = "…";
      const r = await tlPost("/api/uservice", { unit: b.dataset.usvc, action: "restart" });
      b.innerHTML = icon(r.ok ? "ok" : "err", 13) + " " + t("tl_usvc_restart");
      setTimeout(usvcLoad, 1500);
    }));
  } catch (e) {
    body.innerHTML = `<div class='gempty t-red'>${icon("err", 13)} ${escHtml(e.message)}</div>`;
  }
}

function usvcUnlock() {
  const v = ($("tl-usvc-code").value || "").trim();
  if (v !== "I-KNOW") { uiNotice(t("tl_usvc_wrong")); return; }
  localStorage.setItem("svc-usvc", "I-KNOW");
  $("tl-usvc-unlockwrap").hidden = true;   // 解锁成功: 收起输入行(锁按钮本来就在, 无需翻转)
  usvcLoad();
}

// --- 计划任务(只读, 复用 /api/tasks 的 cron/timer 枚举; 服务页表格样式) ---
async function cronLoad() {
  const body = $("tl-cron-body");
  if (!body) return;
  try {
    const d = BOOT.static ? (BOOT.tasksData || { tasks: [] }) : await tlGet("/api/tasks?lang=" + encodeURIComponent(LANG));
    const ts = d.tasks || [];
    const cnt = $("cron-count");
    if (cnt) cnt.textContent = ts.length ? t("t_total", { n: ts.length }) : "";
    body.innerHTML = ts.length ? ts.map(x =>
      `<tr><td class='name'>${escHtml(x.name)}</td>` +
      `<td class='cron-sch'>${escHtml(x.schedule)}</td>` +
      `<td class='cron-src'><span class='tbadge ${x.type === "watchdog" ? "wd" : x.type === "reminder" ? "rd" : "sc"}'>${escHtml(x.type)}</span>` +
      `<span class='cron-scope'>${escHtml(x.scope)}</span></td></tr>`).join("")
      : `<tr><td class='empty' colspan='3'>—</td></tr>`;
  } catch (e) {
    body.innerHTML = `<tr><td class='empty t-red' colspan='3'>${icon("err", 13)} ${escHtml(e.message)}</td></tr>`;
  }
}

// --- ツール页初始化(首次进入触发) ---
function initToolsPage() {
  const tp = $("toolspage");
  if (!tp) return;
  tp.hidden = false;
  if (!toolsInited) {
    toolsInited = true;
    renderConnbar();
    runHealth();
    cronLoad();
    if (localStorage.getItem("svc-usvc") === "I-KNOW") usvcLoad();
  }
  // 事件绑定(一次性)
  if (!initToolsPage._bound) {
    initToolsPage._bound = true;
    $("tl-health-run")?.addEventListener("click", runHealth);
    $("tl-clean-scan")?.addEventListener("click", cleanScan);
    $("tl-clean-exec")?.addEventListener("click", cleanExec);
    $("tl-aiclean-run")?.addEventListener("click", aiCleanHome);
    $("tl-net-run")?.addEventListener("click", netRun);
    $("tl-usvc-unlock")?.addEventListener("click", usvcUnlock);
    $("tl-usvc-showlock")?.addEventListener("click", () => {
      const sl = $("tl-usvc-showlock"); if (sl) sl.hidden = true;
      const uw = $("tl-usvc-unlockwrap"); if (uw) uw.hidden = false;
    });
  }
}

// --- 桌面端分类条(右上角 #catbar): 概览/活动/Tmux/Agent/服务; 移动端隐藏(底部页签) ---
const CATS = [
  ["home", "tab_home"], ["activity", "tab_activity"],
  ["agent", "tab_agent"], ["usage", "tab_usage"], ["workbench", "tab_workbench"],
];
const CAT_SELS = {
  home: ["#hp-workbench", "#toolchips"],
  activity: ["#activity-page"],
  tmux: ["#tmux-panel"],
  goal: ["#tmux-panel"],
  agent: ["#agents-page"],
  usage: ["#usage-page"],
  workbench: ["#workbench-page"],
  manage: ["#agents-page"],
  svc: ["#svc-page"],
  network: ["#svc-page"],
};
var curCat = "all";
let WORKBENCH_DOCUMENT = null;
let WORKBENCH_DISPATCH = null;
const WORKBENCH_UI = {
  logsOpen: false, logsData: null, logsBusy: false,
  formOpen: false, actionBusy: false,
  hiddenMatches: new Set(), selectedPlan: '', selectedPhase: 'all', statusFilter: 'all',
  expandedTask: '', branches: new Set(), search: '', lastError: '', pollTimer: null,
};
function wbCopy(row, key) {
  return row.labels?.[LANG]?.[key] || row[key] || '';
}
function workbenchProjects() {
  if (!WORKBENCH_DOCUMENT?.projects) return [];
  return WORKBENCH_DOCUMENT.projects.map(project => ({
    id:project.id, nameKey:wbCopy(project,'title'), summaryKey:wbCopy(project,'summary'), tone:project.color || 'orange',
    groups:project.phases.map(phase => ({
      id:phase.id, nameKey:wbCopy(phase,'title'), summaryKey:wbCopy(phase,'summary'),
      tasks:phase.items.map(item => ({id:item.id, key:wbCopy(item,'title'), summaryKey:wbCopy(item,'summary'), status:item.status || '', progress:item.progress}))
    }))
  }));
}
function workbenchText(value) {
  return typeof value === 'string' && value.startsWith('workbench_') ? t(value) : (value || '');
}
function workbenchStats() {
  const tasks = workbenchProjects().flatMap(project => project.groups.flatMap(group => group.tasks));
  const progress = tasks.reduce((sum, task) => sum + task.progress, 0);
  return {done: tasks.filter(task => task.progress === 100).length, total:tasks.length, percent:tasks.length ? Math.round(progress / tasks.length) : 0};
}
function workbenchGroupStats(group) {
  const percent = group.tasks.length ? Math.round(group.tasks.reduce((sum, task) => sum + task.progress, 0) / group.tasks.length) : 0;
  return {percent, done:group.tasks.filter(task => task.progress === 100).length, total:group.tasks.length};
}
function workbenchProjectStats(project) {
  const tasks = project.groups.flatMap(group => group.tasks);
  const percent = tasks.length ? Math.round(tasks.reduce((sum, task) => sum + task.progress, 0) / tasks.length) : 0;
  return {percent, done:tasks.filter(task => task.progress === 100).length, total:tasks.length};
}
function wbMergeTasks(dispatch) {
  const brokerMap = new Map();
  (dispatch?.tasks || []).forEach(bt => brokerMap.set(bt.id, bt));
  const merged = [];
  const seen = new Set();
  (dispatch?.planTasks || []).forEach(pt => {
    seen.add(pt.id);
    const live = brokerMap.get(pt.id);
    const differentTitle = live?.title && live.title !== pt.title;
    merged.push({
      id: pt.id,
      progress_item: live?.progress_item || pt.progress_item || '',
      title: differentTitle ? (live.displayTitle || wbCopy(live,'title')) : (pt.displayTitle || wbCopy(pt,'title')),
      displayPrompt: !differentTitle && (!live?.prompt || live.prompt === pt.prompt) ? pt.displayPrompt : '',
      prompt: live?.prompt || (differentTitle ? '' : pt.prompt) || '',
      status: live ? live.status : 'unscheduled',
      verdict: live?.verdict || null,
      summary: live?.summary || '',
      artifacts: live?.artifacts || [],
      inPlan: true,
    });
  });
  (dispatch?.tasks || []).forEach(bt => {
    if (seen.has(bt.id)) return;
    merged.push({
      id: bt.id,
      progress_item: bt.progress_item || '',
      title: bt.displayTitle || wbCopy(bt,'title') || bt.id,
      prompt: bt.prompt || '',
      status: bt.status,
      verdict: bt.verdict || null,
      summary: bt.summary || '',
      artifacts: bt.artifacts || [],
      inPlan: false,
    });
  });
  return merged;
}
function wbLabel(key, params) {
  return t('wb_' + key, params);
}
function wbStateInfo(task) {
  const key = task.status === 'failed' || task.status === 'stalled' ? 'blocked'
    : ['running','done','pending','blocked'].includes(task.status) ? task.status : 'idle';
  return { key, label: wbLabel(key === 'blocked' && task.status !== 'blocked' && task.verdict !== 'blocked' ? 'failed' : key) };
}
function wbMatchesFilter(task, filterKey) {
  if (filterKey === 'all') return true;
  const k = wbStateInfo(task).key;
  if (filterKey === 'todo') return k === 'idle' || k === 'pending';
  return k === filterKey;
}
function wbGrokBotSvg(state) {
  const eyes = state === 'sleeping'
    ? '<path d="M16 25.5c2.2 1.8 4.4 1.8 6.6 0M26.5 25.5c2.2 1.8 4.4 1.8 6.6 0" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"/>'
    : '<g class="wb-bot-look"><g class="wb-bot-eyes"><rect x="17.2" y="18.5" width="4.8" height="10.4" rx="2.4" fill="currentColor"/><rect x="26.2" y="18.5" width="4.8" height="10.4" rx="2.4" fill="currentColor"/></g><g class="wb-bot-happy"><path d="M16.2 24.5c1.8-2.4 4.2-2.4 6 0M25.8 24.5c1.8-2.4 4.2-2.4 6 0" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></g></g>';
  const zzz = state === 'sleeping' ? '<span class="wb-zzz" aria-hidden="true">Zzz</span>' : '';
  return `<span class="wb-bot-avatar is-${state}" title="${wbLabel('interact')}" role="button" tabindex="0">${zzz}<span class="wb-bot-bubble" aria-live="polite"></span><svg viewBox="0 0 48 48" width="46" height="46" aria-hidden="true"><defs><clipPath id="wb-orb-clip"><circle cx="24" cy="24" r="19.5"/></clipPath></defs><circle cx="24" cy="24" r="20.5" class="wb-bot-orb"/><g clip-path="url(#wb-orb-clip)">${eyes}</g></svg></span>`;
}
function wbBotSay(avatar, text, animClass, ms = 1700) {
  if (!avatar) return;
  const bubble = avatar.querySelector('.wb-bot-bubble');
  avatar.classList.remove('anim-boop', 'anim-party', 'anim-sleep-poke');
  void avatar.offsetWidth;
  if (animClass) avatar.classList.add(animClass);
  if (bubble) {
    bubble.textContent = text;
    bubble.classList.add('is-show');
    clearTimeout(avatar._wbBubbleTimer);
    avatar._wbBubbleTimer = setTimeout(() => {
      bubble.classList.remove('is-show');
      avatar.classList.remove('anim-boop', 'anim-party', 'anim-sleep-poke');
    }, ms);
  }
}
if (!window._wbEyeTrackBound) {
  window._wbEyeTrackBound = true;
  document.addEventListener('mousemove', e => {
    if (curCat !== 'workbench') return;
    const avatar = document.querySelector('#workbench-content .wb-bot-avatar.is-online, #workbench-content .wb-bot-avatar.is-working');
    if (!avatar || avatar.classList.contains('anim-party')) return;
    const look = avatar.querySelector('.wb-bot-look');
    const svg = avatar.querySelector('svg');
    if (!look) return;
    const rect = avatar.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const vx = e.clientX - cx;
    const vy = e.clientY - cy;
    const dist = Math.hypot(vx, vy) || 1;
    const mag = Math.min(10.5, dist / 16);
    const dx = (vx / dist) * mag;
    const dy = (vy / dist) * (mag * 0.88);
    const tilt = (dx / 10.5) * -14;
    const sx = 1 - Math.abs(dx) * 0.018;
    look.style.transform = `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px) rotate(${tilt.toFixed(1)}deg) scaleX(${sx.toFixed(3)})`;
    if (svg) svg.style.transform = `translate(${(dx * 0.25).toFixed(2)}px, ${(dy * 0.25).toFixed(2)}px)`;
  }, { passive: true });
  document.addEventListener('mouseleave', () => {
    const avatar = document.querySelector('#workbench-content .wb-bot-avatar');
    const look = avatar?.querySelector('.wb-bot-look');
    const svg = avatar?.querySelector('svg');
    if (look) look.style.transform = 'translate(0px, 0px) rotate(0deg) scaleX(1)';
    if (svg) svg.style.transform = 'translate(0px, 0px)';
  }, { passive: true });
  let wbClickTimer = null;
  document.addEventListener('click', e => {
    const avatar = e.target?.closest?.('#workbench-content .wb-bot-avatar');
    if (!avatar) return;
    clearTimeout(wbClickTimer);
    wbClickTimer = setTimeout(() => {
      if (avatar.classList.contains('is-sleeping')) {
        wbBotSay(avatar, wbLabel('wake_tip'), 'anim-sleep-poke', 1600);
      } else if (avatar.classList.contains('is-working')) {
        const lines = wbLabel('busy_lines').split('|');
        wbBotSay(avatar, lines[Math.floor(Math.random() * lines.length)], 'anim-boop', 1500);
      } else {
        const lines = wbLabel('idle_lines').split('|');
        wbBotSay(avatar, lines[Math.floor(Math.random() * lines.length)], 'anim-boop', 1500);
      }
    }, 210);
  });
  document.addEventListener('dblclick', e => {
    const avatar = e.target?.closest?.('#workbench-content .wb-bot-avatar');
    if (!avatar) return;
    clearTimeout(wbClickTimer);
    if (avatar.classList.contains('is-sleeping')) {
      wbBotSay(avatar, wbLabel('sleep_tip'), 'anim-sleep-poke', 1800);
    } else {
      const lines = wbLabel('happy_lines').split('|');
      wbBotSay(avatar, lines[Math.floor(Math.random() * lines.length)], 'anim-party', 1900);
    }
  });
}
function wbElapsed(iso) {
  if (!iso) return '';
  const sec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (!Number.isFinite(sec)) return '';
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
function wbRenderTaskRow(task, canManage) {
  const st = wbStateInfo(task);
  const open = WORKBENCH_UI.expandedTask === task.id;
  const indicator = st.key === 'running'
    ? '<span class="wb-spin wb-spin-sm" aria-hidden="true"></span>'
    : st.key === 'done'
      ? '<span class="wb-ico is-done">✓</span>'
      : st.key === 'blocked'
        ? '<span class="wb-ico is-blocked">!</span>'
        : st.key === 'pending'
          ? '<span class="wb-ico is-pending">•</span>'
          : '<span class="wb-ico is-idle"></span>';
  let opBtn = '';
  if (canManage) {
    if (st.key === 'running') {
      opBtn = `<button type="button" class="wb-row-btn is-live" data-wb-open-logs="1">${wbLabel('logs')}</button>`;
    } else if (st.key === 'blocked') {
      opBtn = `<button type="button" class="wb-row-btn is-warn" data-wb-retry="${escAttr(task.id)}"${WORKBENCH_UI.actionBusy ? ' disabled' : ''}>↻ ${wbLabel('retry')}</button>`;
    } else if (st.key === 'pending') {
      opBtn = `<button type="button" class="wb-row-btn is-muted" data-wb-cancel="${escAttr(task.id)}"${WORKBENCH_UI.actionBusy ? ' disabled' : ''}>✕ ${wbLabel('cancel')}</button>`;
    } else if (st.key === 'idle' && task.inPlan) {
      opBtn = `<button type="button" class="wb-row-btn" data-wb-run-one="${escAttr(task.id)}"${WORKBENCH_UI.actionBusy ? ' disabled' : ''}>▶ ${wbLabel('single')}</button>`;
    }
  }
  const hasDetail = Boolean(task.summary || task.prompt || (task.artifacts && task.artifacts.length));
  const detailHtml = open && hasDetail ? `<div class="wb-row-detail">${task.summary ? `<div class="wb-detail-block"><span>${wbLabel('result')}</span><p>${escHtml(task.summary)}</p></div>` : ''}${task.artifacts && task.artifacts.length ? `<div class="wb-detail-block"><span>${wbLabel('evidence')}</span><div class="wb-arts">${task.artifacts.map(a => `<code>${escHtml(a)}</code>`).join('')}</div></div>` : ''}${task.prompt ? `<div class="wb-detail-block"><span>${wbLabel('instructions')}</span><p class="wb-prompt-text">${escHtml(task.displayPrompt || task.prompt)}</p>${task.displayPrompt ? `<details><summary>${wbLabel('original')}</summary><p class="wb-prompt-text">${escHtml(task.prompt)}</p></details>` : ''}</div>` : ''}</div>` : '';
  return `<div class="wb-row is-${st.key}${open ? ' is-open' : ''}"><div class="wb-row-main" data-wb-toggle="${escAttr(task.id)}">${indicator}<code class="wb-row-id">${escHtml(task.id)}</code><span class="wb-row-title">${escHtml(task.title)}</span><span class="wb-pill is-${st.key}">${escHtml(st.label)}</span></div><div class="wb-row-ops">${opBtn}</div>${detailHtml}</div>`;
}
function wbPlanPicker(plans, selected) {
  if (!plans.length) return '';
  const current = plans.find(p => p.name === selected) || plans[0];
  const name = p => p.name === 'full-game-acceptance-plan.json' ? wbLabel('full_plan')
    : p.name.replace(/\.json$/i, '').replace(/[-_]+/g, ' ').trim() || p.name;
  const count = p => `<span class="wb-plan-size">${escHtml(wbLabel('plan_size',{n:p.count}))}</span>`;
  const face = `<svg width="17" height="17" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="2.5" width="15" height="15" rx="3"/><path d="m5.5 7 1 1 2-2m2.5 1h3m-8.5 5 1 1 2-2m2.5 1h3"/></svg><span class="wb-plan-name">${escHtml(name(current))}</span>${count(current)}`;
  const title = escAttr(`${wbLabel('plan')} · ${current.name}`);
  if (plans.length === 1) return `<span class="wb-plan-face" title="${title}">${face}</span>`;
  const options = plans.map(p => `<button type="button" data-wb-plan="${escAttr(p.name)}" aria-current="${p === current}"><span><b>${escHtml(name(p))}</b><small>${escHtml(p.name)}</small></span>${count(p)}<i aria-hidden="true">${p === current ? '✓' : ''}</i></button>`).join('');
  return `<details class="wb-plan-picker"><summary class="wb-plan-face" title="${title}">${face}</summary><div class="wb-plan-options"><strong>${wbLabel('plan')}</strong>${options}</div></details>`;
}
document.addEventListener('click', event => {
  const picker = document.querySelector('.wb-plan-picker[open]');
  if (picker && !picker.contains(event.target)) picker.open = false;
});
function renderWorkbench() {
  const root = $('workbench-content'); if (!root) return;
  const projects = workbenchProjects();
  if (!projects.length) {
    root.innerHTML = `<div class="wb-empty">${escHtml(t('workbench_empty'))}</div>`;
    return;
  }
  const canManage = !BOOT.static && !BOOT.readonly;
  const dispatch = WORKBENCH_DISPATCH;
  const project = projects[0];
  // A previous plan may reuse these IDs for different tests. Keep its queue separate.
  const planned = new Map((dispatch?.planTasks || []).map(task => [task.id, task]));
  const queue = dispatch?.tasks || [];
  const conflicts = queue.filter(task => planned.has(task.id) && task.title && task.title !== planned.get(task.id).title);
  const conflictIds = new Set(conflicts.map(task => task.id));
  const merged = dispatch ? wbMergeTasks({...dispatch, tasks:queue.filter(task => !conflictIds.has(task.id))}) : [];
  const allTasks = planned.size ? merged.filter(task => task.inPlan) : merged;
  const tasksByItem = {};
  const unlinkedTasks = planned.size ? merged.filter(task => !task.inPlan) : [];
  const allItems = project.groups.flatMap(g => g.tasks);
  const allItemIds = new Set(allItems.map(x => x.id));
  allTasks.forEach(tk => {
    if (tk.progress_item && allItemIds.has(tk.progress_item)) (tasksByItem[tk.progress_item] ||= []).push(tk);
    else unlinkedTasks.push(tk);
  });

  const totalCount = allTasks.length || allItems.length;
  const doneCount = allTasks.length ? allTasks.filter(x => x.status === 'done').length : allItems.filter(x => x.progress === 100).length;
  const runningTask = allTasks.find(x => x.status === 'running') || dispatch?.activeTask || null;
  const blockedCount = allTasks.filter(x => wbStateInfo(x).key === 'blocked').length;
  const pendingCount = allTasks.filter(x => x.status === 'pending').length;
  const overallPct = workbenchProjectStats(project).percent;
  const isRunning = Boolean(runningTask || (dispatch?.running > 0));
  const plans = Array.isArray(dispatch?.plans) ? dispatch.plans : [];
  if (plans.length && !plans.some(p => p.name === WORKBENCH_UI.selectedPlan)) {
    WORKBENCH_UI.selectedPlan = plans.find(p => p.name === dispatch?.selectedPlan)?.name || plans[0].name;
  }

  // Top Header + Controls
  const serviceOk = dispatch?.serviceOnline !== false;
  const grokAwake = dispatch?.grokHost?.awake;
  const grokMs = dispatch?.grokHost?.latencyMs;
  const piRun = Boolean(dispatch?.piAgent?.running || runningTask || (dispatch?.running > 0));
  const botState = piRun ? 'working' : (grokAwake === true ? 'online' : grokAwake === false ? 'sleeping' : 'unknown');
  const botStatusLabel = botState === 'working'
    ? `${wbLabel('working')}${grokMs != null ? ` (${grokMs}ms)` : ''}`
    : botState === 'online'
      ? `${wbLabel('ready')}${grokMs != null ? ` · ${grokMs}ms` : ''}`
      : botState === 'sleeping'
        ? wbLabel('sleep_auto')
        : wbLabel('checking');
  const piStatusLabel = piRun
    ? `${wbLabel('running')} ${runningTask?.id || dispatch?.piAgent?.taskId || ''}${dispatch?.piAgent?.startedAt ? ` · ${wbLabel('elapsed')} ${wbElapsed(dispatch.piAgent.startedAt)}` : ''}`
    : botState === 'sleeping'
      ? wbLabel('standby')
      : wbLabel('waiting');
  const statusChip = piRun
    ? `<span class="wb-chip is-running"><span class="wb-spin wb-spin-xs"></span> ${wbLabel('running')} · ${escHtml(runningTask?.id || '')}</span>`
    : !serviceOk
      ? `<span class="wb-chip is-err">${wbLabel('offline')}</span>`
      : grokAwake === true
        ? `<span class="wb-chip is-ok"><i class="wb-dot"></i> grok-bot ${wbLabel('online')}</span>`
        : `<span class="wb-chip is-idle"><i class="wb-dot"></i> grok-bot ${wbLabel(botState)}</span>`;

  let statusStripHtml = '';
  if (dispatch) {
    const wakeBtn = canManage && botState === 'sleeping'
      ? `<button type="button" class="wb-row-btn" id="wb-wake-btn"${WORKBENCH_UI.actionBusy ? ' disabled' : ''}>⚡ ${wbLabel('wake')}</button>`
      : '';
    const piLogBtn = canManage && piRun
      ? `<button type="button" class="wb-row-btn is-live" id="wb-pi-logs">${wbLabel('view_logs')}</button>`
      : '';
    statusStripHtml = `<section class="wb-status-strip">
      <div class="wb-node-card is-${botState}">
        ${wbGrokBotSvg(botState)}
        <div class="wb-node-info">
          <div class="wb-node-head"><b>Grok Bot</b><span class="wb-pill is-${botState === 'working' ? 'running' : botState === 'online' ? 'done' : 'idle'}">${wbLabel(botState === 'working' ? 'running' : botState)}</span></div>
          <small>${escHtml(botStatusLabel)}</small>
        </div>
        ${wakeBtn}
      </div>
      <div class="wb-node-card is-${piRun ? 'working' : 'idle'}">
        <span class="wb-pi-avatar${piRun ? ' is-working' : ''}">${piRun ? '<span class="wb-spin"></span>' : 'π'}</span>
        <div class="wb-node-info">
          <div class="wb-node-head"><b>Pi Agent</b><span class="wb-pill is-${piRun ? 'running' : 'idle'}">${wbLabel(piRun ? 'running' : 'available')}</span></div>
          <small>${escHtml(piStatusLabel)}</small>
        </div>
        ${piLogBtn}
      </div>
      <div class="wb-node-card wb-queue-card">
        <div class="wb-q-metric"><b>${dispatch.running || 0}</b><span>${wbLabel('running')}</span></div>
        <div class="wb-q-metric"><b>${dispatch.pending ?? pendingCount}</b><span>${wbLabel('pending')}</span></div>
        <div class="wb-q-metric${blockedCount ? ' is-warn' : ''}"><b>${queue.filter(x => wbStateInfo(x).key === 'blocked').length}</b><span>${wbLabel('blocked')}</span></div>
        <div class="wb-q-metric is-ok"><b>${queue.filter(x => x.status === 'done').length}</b><span>${wbLabel('done')}</span></div>
      </div>
    </section>`;
  }

  let heroControls = '';
  if (canManage) {
    const planPicker = wbPlanPicker(plans, WORKBENCH_UI.selectedPlan);
    const playText = wbLabel(isRunning ? 'run_logs' : blockedCount > 0 ? 'resume' : 'play');
    const playCls = isRunning ? ' is-running' : blockedCount > 0 ? ' is-warn' : '';
    heroControls = `<div class="wb-actions">${planPicker}<button type="button" class="wb-hero-play${playCls}" id="wb-play-btn"${(!serviceOk || WORKBENCH_UI.actionBusy || (!isRunning && (!plans.length || conflicts.length))) ? ' disabled' : ''}>${isRunning ? '<span class="wb-spin"></span>' : '<span>▶</span>'}<span>${escHtml(playText)}</span></button><button type="button" class="wb-tool-btn${WORKBENCH_UI.logsOpen ? ' is-on' : ''}" id="wb-logs-btn">${wbLabel('logs')}</button><button type="button" class="wb-tool-btn${WORKBENCH_UI.formOpen ? ' is-on' : ''}" id="wb-form-btn">+ ${wbLabel('dispatch')}</button><button type="button" class="wb-icon-btn" id="wb-refresh-btn" title="${t('refresh')}">↻</button></div>`;
  }

  let bannerHtml = conflicts.length ? `<details class="wb-drawer"><summary>${wbLabel('conflicts',{n:conflicts.length})}</summary>${conflicts.map(old => `<p><code>${escHtml(old.id)}</code> · ${escHtml(wbStateInfo(old).label)} · ${escHtml(old.displayTitle || wbCopy(old,'title'))}</p>`).join('')}</details>` : '';
  if (canManage && WORKBENCH_UI.lastError) {
    bannerHtml += `<div class="wb-banner is-err"><span class="wb-ico is-err">!</span><div class="wb-banner-copy"><b>${wbLabel('action_failed')}</b><span>${escHtml(WORKBENCH_UI.lastError)}</span></div><button type="button" class="wb-icon-btn" id="wb-err-close">✕</button></div>`;
  }
  if (isRunning || blockedCount > 0) {
    const blockedFirst = allTasks.find(x => wbStateInfo(x).key === 'blocked');
    bannerHtml += isRunning
      ? `<div class="wb-banner is-running"><span class="wb-spin"></span><div class="wb-banner-copy"><b>${wbLabel('running')} · ${escHtml(runningTask?.id || '')}</b><span>${escHtml(runningTask?.title || '')}</span></div>${canManage ? `<button type="button" class="wb-row-btn is-live" id="wb-banner-logs">${wbLabel('view_logs')}</button>` : ''}</div>`
      : `<div class="wb-banner is-blocked"><span class="wb-ico is-blocked">!</span><div class="wb-banner-copy"><b>${wbLabel('paused',{n:blockedCount})}</b><span>${escHtml(blockedFirst?.id || '')} · ${escHtml((blockedFirst?.summary || blockedFirst?.title || '').slice(0, 120))}</span></div>${canManage ? `<button type="button" class="wb-row-btn is-warn" data-wb-retry="${escAttr(blockedFirst?.id || '')}">↻ ${wbLabel('retry_one')}</button>` : ''}</div>`;
  }

  let drawersHtml = '';
  if (canManage && WORKBENCH_UI.formOpen) {
    const itemOpts = `<option value="">${wbLabel('unbound')}</option>` + allItems.map(it => `<option value="${escAttr(it.id)}">${escHtml(it.id)} · ${escHtml(it.key.slice(0, 34))}</option>`).join('');
    drawersHtml += `<form class="wb-drawer wb-form" id="wb-submit-form"><div class="wb-drawer-head"><b>${wbLabel('new')}</b><button type="button" class="wb-icon-btn" id="wb-form-close">✕</button></div><div class="wb-form-grid"><input type="text" name="title" placeholder="${wbLabel('title')}" maxlength="120" required><select name="progress_item">${itemOpts}</select><input type="text" name="workdir" value="mir2ei-test-reports" placeholder="${wbLabel('dir')}"></div><textarea name="prompt" rows="4" placeholder="${wbLabel('prompt')}" required></textarea><div class="wb-form-foot"><label><input type="checkbox" name="require_verdict" checked> ${wbLabel('receipt')} (verdict.json)</label><button type="submit" class="wb-hero-play"${WORKBENCH_UI.actionBusy ? ' disabled' : ''}><span>▶</span><span>${wbLabel('submit')}</span></button></div></form>`;
  }
  if (canManage && WORKBENCH_UI.logsOpen) {
    const ld = WORKBENCH_UI.logsData;
    const remoteText = WORKBENCH_UI.logsBusy && !ld ? wbLabel('loading') : (ld?.remoteLog || wbLabel('no_logs'));
    const brokerText = ld?.brokerLog || '';
    drawersHtml += `<section class="wb-drawer wb-logs"><div class="wb-drawer-head"><b>grok-bot · ${wbLabel('logs')}</b><span class="wb-drawer-meta">${ld ? wbLabel(ld.remoteOk ? 'connected' : 'unreachable') : ''}</span><button type="button" class="wb-row-btn" id="wb-logs-refresh"${WORKBENCH_UI.logsBusy ? ' disabled' : ''}>↻ ${t('refresh')}</button><button type="button" class="wb-icon-btn" id="wb-logs-close">✕</button></div><pre class="wb-pre">${escHtml(remoteText)}</pre>${brokerText ? `<details class="wb-broker-log"><summary>${wbLabel('broker_log')}</summary><pre class="wb-pre">${escHtml(brokerText)}</pre></details>` : ''}</section>`;
  }

  // Left Sidebar: All + Phases + Status Filter
  const oldNav = root.querySelector('.wb-nav');
  const navScroll = oldNav?.scrollTop || 0;
  const focused = document.activeElement;
  const restoreSearch = focused === root.querySelector('#wb-find');
  const focusKey = focused?.closest('.wb-sidebar') ? focused.dataset.focusKey : '';
  const ui = WORKBENCH_UI;
  const meter = pct => `<span class="wb-meter" aria-hidden="true"><i style="width:${pct}%"></i></span>`;
  const overview = `<button type="button" class="wb-overview" data-wb-phase="all" data-focus-key="all" title="${escAttr(wbLabel('progress_note'))}">
    <b>${wbLabel('all_phases')}</b><strong>${overallPct}%</strong>${meter(overallPct)}<small>${t('workbench_items_count',{done:doneCount,total:totalCount})}</small></button>`;
  const sectionRow = (type, id, code, label, full, stats, expanded, state, hasChildren) => {
    const selected = type === 'phase' && ui.selectedPhase === id;
    const hint = `${full} · ${wbLabel('progress_note')} ${stats.done}/${stats.total}`;
    return `<div class="wb-node wb-${type}-node${selected ? ' is-selected' : ''}">
      <button type="button" data-wb-${type}="${escAttr(id)}" data-focus-key="${escAttr(id)}" ${hasChildren ? `aria-expanded="${expanded}"` : ''} title="${escAttr(hint)}">
        <span class="wb-arrow" aria-hidden="true"></span><span class="wb-code">${escHtml(code)}</span>
        <span class="wb-caption">${escHtml(label)}</span><span class="wb-number">${stats.percent}%</span>
        <span class="wb-meta">${meter(stats.percent)}<small>${stats.done}/${stats.total}</small>${state ? `<small class="is-${state}">${wbLabel(state)}</small>` : ''}</span>
      </button>
      <button class="wb-locate" type="button" data-wb-locate="${escAttr(id)}" data-focus-key="loc-${escAttr(id)}" title="${wbLabel('locate')}" aria-label="${escAttr(wbLabel('locate') + ': ' + label)}">↗</button></div>`;
  };
  const normalize = s => s.normalize('NFKC').toLowerCase();
  function directory() {
    const query = normalize(ui.search.trim());
    const filtering = ui.statusFilter !== 'all';
    const auto = Boolean(query || filtering);
    const isOpen = id => auto ? !ui.hiddenMatches.has(id) : ui.branches.has(id);
    const stateOf = (tasks,items) => tasks.some(x => x.status === 'running') ? 'running'
      : tasks.some(x => wbStateInfo(x).key === 'blocked') || items.some(x => x.status === 'blocked') ? 'blocked' : '';
    const stats = (tasks,items,pct) => ({percent:pct, total:tasks.length || items.length,
      done:tasks.length ? tasks.filter(x => x.status === 'done').length : items.filter(x => x.progress === 100).length});
    return project.groups.map((group,idx) => {
      const open = isOpen(group.id);
      const children = group.tasks.map(mod => {
        const tasks = tasksByItem[mod.id] || [];
        const key = 'wb_' + mod.id;
        const label = t(key) === key ? mod.key : t(key);
        const match = normalize(`${group.nameKey} ${mod.id} ${mod.key} ${label}`).includes(query);
        const rows = tasks.filter(task => wbMatchesFilter(task,ui.statusFilter) && (match || normalize(`${task.title} ${task.id}`).includes(query)));
        if (!rows.length && (filtering || !match)) return '';
        const expanded = isOpen(mod.id);
        const button = sectionRow('module',mod.id,mod.id.split('-').pop().toUpperCase(),label,mod.key,
          stats(tasks,[mod],mod.progress),expanded,stateOf(tasks,[mod]),tasks.length);
        if (!open || !expanded) return button;
        return button + `<div class="wb-leaves">${rows.map(task => {
          const st = wbStateInfo(task);
          const code = task.title.match(/^M\d+-\d+\s+/i)?.[0] || '';
          return `<button type="button" class="wb-leaf is-${st.key}" data-wb-jump="${escAttr(task.id)}" data-focus-key="${escAttr(task.id)}" aria-current="${ui.expandedTask === task.id}" title="${escAttr(task.title + ' · ' + st.label)}"><i aria-hidden="true"></i><span>${escHtml(code.trim().split('-').pop())}</span><b>${escHtml(task.title.slice(code.length))}</b><span class="wb-sr">${escHtml(st.label)}</span></button>`;
        }).join('')}</div>`;
      }).join('');
      if (!children) return '';
      const tasks = group.tasks.flatMap(mod => tasksByItem[mod.id] || []);
      return sectionRow('phase',group.id,String(idx+1).padStart(2,'0'),group.nameKey.replace(/^Wave\s+[\d–-]+\s*[:：·]\s*/i,''),group.nameKey,
        stats(tasks,group.tasks,workbenchGroupStats(group).percent),open,stateOf(tasks,group.tasks),true)
        + (open ? `<div class="wb-branches">${children}</div>` : '');
    }).join('') || `<div class="wb-empty">${wbLabel('empty')}</div>`;
  }
  const filterHtml = allTasks.length ? `<select id="wb-status" aria-label="${wbLabel('filter')}" data-focus-key="status">${['all','running','blocked','done','todo'].map(k => `<option value="${k}"${ui.statusFilter === k ? ' selected' : ''}>${wbLabel(k)} (${allTasks.filter(task => wbMatchesFilter(task,k)).length})</option>`).join('')}</select>` : '';

  // Right Main Feed: ALL visible phases -> modules -> concrete sub-tasks
  const visibleGroups = WORKBENCH_UI.selectedPhase === 'all'
    ? project.groups
    : project.groups.filter(g => g.id === WORKBENCH_UI.selectedPhase);

  const feedHtml = visibleGroups.map((group, gIdx) => {
    const modulesHtml = group.tasks.map(mod => {
      const subs = (tasksByItem[mod.id] || []).filter(tk => wbMatchesFilter(tk, WORKBENCH_UI.statusFilter));
      if (WORKBENCH_UI.statusFilter !== 'all' && !subs.length) return '';
      const allSubs = tasksByItem[mod.id] || [];
      const mDone = allSubs.filter(x => x.status === 'done').length;
      const mPct = mod.progress;
      const mRunning = allSubs.some(x => x.status === 'running');
      const mBlocked = allSubs.some(x => wbStateInfo(x).key === 'blocked') || mod.status === 'blocked';
      const mState = mRunning ? 'running' : mPct === 100 ? 'done' : mBlocked ? 'blocked' : mPct > 0 ? 'pending' : 'idle';
      const mLabel = mState === 'idle' ? t('workbench_planned') : mState === 'pending' ? t('workbench_active') : wbLabel(mState);
      const rowsHtml = subs.length
        ? `<div class="wb-rows">${subs.map(s => wbRenderTaskRow(s, canManage && !conflictIds.has(s.id))).join('')}</div>`
        : (!canManage ? '' : `<div class="wb-rows-empty">${wbLabel('no_sub')}</div>`);
      return `<section data-wb-section="${escAttr(mod.id)}" class="wb-module${mRunning ? ' is-running' : ''}${mBlocked ? ' is-blocked' : ''}"><header class="wb-mod-head"><code class="wb-mod-id">${escHtml(mod.id.toUpperCase())}</code><div class="wb-mod-title"><b>${escHtml(mod.key)}</b></div><div class="wb-mod-meta"><span class="wb-mod-count">${allSubs.length ? `${mDone}/${allSubs.length}` : `${mod.progress}%`}</span><div class="wb-bar"><i style="width:${mPct}%"></i></div><span class="wb-pill is-${mState}">${mLabel}</span></div></header>${rowsHtml}</section>`;
    }).filter(Boolean).join('');
    if (!modulesHtml) return '';
    return `<div class="wb-wave"><div class="wb-wave-head"><span>WAVE ${String(project.groups.indexOf(group) + 1).padStart(2, '0')}</span><h4>${escHtml(group.nameKey)}</h4>${group.summaryKey ? `<p>${escHtml(group.summaryKey)}</p>` : ''}</div>${modulesHtml}</div>`;
  }).filter(Boolean).join('');

  const filteredUnlinked = WORKBENCH_UI.selectedPhase === 'all' ? unlinkedTasks.filter(tk => wbMatchesFilter(tk, WORKBENCH_UI.statusFilter)) : [];
  const extraHtml = canManage && filteredUnlinked.length
    ? `<div class="wb-wave"><div class="wb-wave-head"><span>QUEUE</span><h4>${wbLabel('other')} (${filteredUnlinked.length})</h4></div><section class="wb-module"><div class="wb-rows">${filteredUnlinked.map(s => wbRenderTaskRow(s, canManage)).join('')}</div></section></div>`
    : '';

  root.innerHTML = `
    <div class="wb-shell">
      <header class="wb-top">
        <div class="wb-top-left">
          <div class="wb-top-row"><h3>${escHtml(project.nameKey)}</h3>${statusChip}</div>
          <p class="wb-top-sub">${escHtml(project.summaryKey)}</p>
          <div class="wb-top-prog"><div class="wb-bar wb-bar-lg"><i style="width:${overallPct}%"></i></div><span><b>${overallPct}%</b> · ${t('workbench_items_count',{done:doneCount,total:totalCount})}${pendingCount ? ` · ${wbLabel('pending')} ${pendingCount}` : ''}</span></div>
        </div>
        ${heroControls}
      </header>
      ${statusStripHtml}
      ${bannerHtml}
      ${drawersHtml}
      <div class="wb-body">
        <aside class="wb-sidebar">
          <div class="wb-nav-top"><b>${wbLabel('directory')}</b>${filterHtml}<button type="button" id="wb-fold" data-focus-key="fold" title="${wbLabel('collapse')}" aria-label="${wbLabel('collapse')}"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m4 2 4 4 4-4M4 14l4-4 4 4"/></svg></button></div>
          <input type="search" id="wb-find" autocomplete="off" placeholder="${wbLabel('search')}" aria-label="${wbLabel('search')}" value="${escAttr(ui.search)}">
          ${overview}
          <nav class="wb-nav" aria-label="${wbLabel('directory')}">${directory()}</nav>
        </aside>
        <main class="wb-main">${feedHtml || `<div class="wb-empty">${wbLabel('empty')}</div>`}${extraHtml}</main>
      </div>
    </div>`;

  // Bindings
  const nav = root.querySelector('.wb-nav');
  nav.scrollTop = navScroll;
  const search = root.querySelector('#wb-find');
  if (restoreSearch) {
    search.focus({preventScroll:true});
    search.setSelectionRange(focused.selectionStart, focused.selectionEnd);
  } else if (focusKey) root.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`)?.focus({preventScroll:true});
  search.oncompositionstart = () => { search.dataset.composing = '1'; };
  search.oncompositionend = () => { delete search.dataset.composing; };
  search.addEventListener('input', () => {
    ui.search = search.value;
    ui.hiddenMatches.clear();
    nav.innerHTML = directory();
    nav.scrollTop = 0;
  });
  search.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if (e.key === 'Enter') nav.querySelector('[data-wb-jump]')?.click();
    if (e.key === 'ArrowDown') { e.preventDefault(); nav.querySelector('button')?.focus(); }
  });
  root.querySelector('#wb-fold').onclick = () => {
    ui.branches.clear();
    ui.hiddenMatches = new Set(project.groups.map(group => group.id));
    nav.innerHTML = directory();
    nav.scrollTop = 0;
  };
  root.querySelector('#wb-status')?.addEventListener('change', e => {
    ui.statusFilter = e.target.value;
    ui.selectedPhase = 'all';
    ui.hiddenMatches.clear();
    nav.scrollTop = 0;
    renderWorkbench();
  });
  function jump(id) {
    const group = project.groups.find(g => g.id === id || g.tasks.some(mod => mod.id === id || (tasksByItem[mod.id] || []).some(task => task.id === id)));
    const mod = group?.tasks.find(item => item.id === id || (tasksByItem[item.id] || []).some(task => task.id === id));
    ui.selectedPhase = group?.id || 'all';
    ui.expandedTask = mod && id !== mod.id ? id : '';
    if (group) ui.branches.add(group.id);
    if (mod) ui.branches.add(mod.id);
    if (id === 'all') { ui.search = ''; ui.statusFilter = 'all'; ui.hiddenMatches.clear(); }
    renderWorkbench();
    const target = ui.expandedTask ? root.querySelector(`[data-wb-toggle="${CSS.escape(id)}"]`)
      : mod ? root.querySelector(`[data-wb-section="${CSS.escape(id)}"]`) : root.querySelector('.wb-main');
    target?.scrollIntoView({block:'start'});
  }
  root.querySelector('.wb-overview').onclick = () => jump('all');
  nav.addEventListener('keydown', e => {
    if (!['ArrowDown','ArrowUp','ArrowRight','ArrowLeft','Home','End'].includes(e.key) || e.altKey || e.metaKey || e.ctrlKey) return;
    const row = e.target.closest('button:not(.wb-locate)');
    if (!row) return;
    const rows = [...nav.querySelectorAll('button:not(.wb-locate)')];
    const index = rows.indexOf(row);
    const expanded = row.getAttribute('aria-expanded');
    e.preventDefault();
    if ((e.key === 'ArrowRight' && expanded === 'false') || (e.key === 'ArrowLeft' && expanded === 'true')) return row.click();
    if (e.key === 'ArrowLeft') return row.closest('.wb-leaves,.wb-branches')?.previousElementSibling?.querySelector('button')?.focus();
    if (e.key === 'ArrowRight' && !expanded) return;
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : index + (e.key === 'ArrowUp' ? -1 : 1);
    rows[next]?.focus();
  });
  nav.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    const {wbPhase, wbModule, wbJump, wbLocate} = button.dataset;
    const id = wbPhase || wbModule;
    if (!button.hasAttribute('aria-expanded')) return jump(wbJump || wbLocate || id);
    const set = ui.search.trim() || ui.statusFilter !== 'all' ? ui.hiddenMatches : ui.branches;
    if (set.has(id)) set.delete(id); else set.add(id);
    const top = button.getBoundingClientRect().top;
    nav.innerHTML = directory();
    const next = nav.querySelector(`[data-focus-key="${CSS.escape(id)}"]`);
    next.focus({preventScroll:true});
    nav.scrollTop += next.getBoundingClientRect().top - top;
  });
  root.querySelectorAll('[data-wb-toggle]').forEach(el => el.addEventListener('click', () => {
    const id = el.dataset.wbToggle;
    WORKBENCH_UI.expandedTask = WORKBENCH_UI.expandedTask === id ? '' : id;
    renderWorkbench();
  }));
  const picker = root.querySelector('.wb-plan-picker');
  picker?.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      picker.open = false;
      picker.querySelector('summary').focus();
    }
  });
  picker?.addEventListener('focusout', e => {
    if (e.relatedTarget && !picker.contains(e.relatedTarget)) picker.open = false;
  });
  picker?.addEventListener('click', e => {
    const plan = e.target.closest('[data-wb-plan]')?.dataset.wbPlan;
    if (!plan) return;
    picker.open = false;
    picker.querySelector('summary').focus();
    if (plan === WORKBENCH_UI.selectedPlan || root.dataset.busy) return;
    loadWorkbench(true, plan);
  });
  const openLogs = () => { WORKBENCH_UI.logsOpen = true; renderWorkbench(); loadWorkbenchLogs(); scheduleWorkbenchPoll(); };
  root.querySelector('#wb-play-btn')?.addEventListener('click', () => {
    if (isRunning) openLogs();
    else if (WORKBENCH_UI.selectedPlan) wbRunAction({ action: 'play', plan: WORKBENCH_UI.selectedPlan });
  });
  root.querySelector('#wb-banner-logs')?.addEventListener('click', openLogs);
  root.querySelector('#wb-pi-logs')?.addEventListener('click', openLogs);
  root.querySelector('#wb-wake-btn')?.addEventListener('click', () => wbRunAction({ action: 'wake' }));
  root.querySelectorAll('[data-wb-open-logs]').forEach(b => b.addEventListener('click', openLogs));
  root.querySelector('#wb-logs-btn')?.addEventListener('click', () => {
    WORKBENCH_UI.logsOpen = !WORKBENCH_UI.logsOpen;
    renderWorkbench();
    if (WORKBENCH_UI.logsOpen) loadWorkbenchLogs();
    scheduleWorkbenchPoll();
  });
  root.querySelector('#wb-err-close')?.addEventListener('click', () => { WORKBENCH_UI.lastError = ''; renderWorkbench(); });
  root.querySelector('#wb-logs-close')?.addEventListener('click', () => { WORKBENCH_UI.logsOpen = false; renderWorkbench(); scheduleWorkbenchPoll(); });
  root.querySelector('#wb-logs-refresh')?.addEventListener('click', () => loadWorkbenchLogs());
  root.querySelector('#wb-refresh-btn')?.addEventListener('click', () => loadWorkbench(true));
  root.querySelector('#wb-form-btn')?.addEventListener('click', () => { WORKBENCH_UI.formOpen = !WORKBENCH_UI.formOpen; renderWorkbench(); });
  root.querySelector('#wb-form-close')?.addEventListener('click', () => { WORKBENCH_UI.formOpen = false; renderWorkbench(); });
  root.querySelector('#wb-submit-form')?.addEventListener('submit', e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    wbRunAction({
      action: 'submit', title: fd.get('title'), prompt: fd.get('prompt'),
      workdir: fd.get('workdir'), progress_item: fd.get('progress_item') || '',
      require_verdict: fd.get('require_verdict') === 'on',
    }).then(ok => { if (ok) { WORKBENCH_UI.formOpen = false; renderWorkbench(); } });
  });
  root.querySelectorAll('[data-wb-run-one]').forEach(b => b.addEventListener('click', () => wbRunAction({ action: 'run_one', plan: WORKBENCH_UI.selectedPlan, id: b.dataset.wbRunOne })));
  root.querySelectorAll('[data-wb-retry]').forEach(b => b.addEventListener('click', () => wbRunAction({ action: 'retry', id: b.dataset.wbRetry })));
  root.querySelectorAll('[data-wb-cancel]').forEach(b => b.addEventListener('click', () => wbRunAction({ action: 'cancel', id: b.dataset.wbCancel })));
}
function loadWorkbenchLogs() {
  if (BOOT.static || BOOT.readonly || WORKBENCH_UI.logsBusy) return;
  WORKBENCH_UI.logsBusy = true;
  renderWorkbench();
  fetch('/api/workbench/logs?lines=80', {cache:'no-store', signal:AbortSignal.timeout(9000)})
    .then(r => r.ok ? r.json() : Promise.reject(new Error('logs failed')))
    .then(data => { WORKBENCH_UI.logsData = data; })
    .catch(() => {})
    .finally(() => { WORKBENCH_UI.logsBusy = false; renderWorkbench(); });
}
function wbRunAction(payload) {
  if (BOOT.static || BOOT.readonly || WORKBENCH_UI.actionBusy) return Promise.resolve(false);
  WORKBENCH_UI.actionBusy = true;
  WORKBENCH_UI.lastError = '';
  renderWorkbench();
  return fetch('/api/workbench/action', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  })
    .then(r => r.text().then(raw => {
      let data = null;
      try { data = raw ? JSON.parse(raw) : null; } catch (_) {}
      const ok = r.ok && data && data.ok !== false;
      const detail = !ok
        ? `POST /api/workbench/action (${payload.action || '?'}) → HTTP ${r.status}: ${data?.error || data?.code || data?.msg || (raw || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180) || r.statusText}`
        : '';
      return {ok, data, detail};
    }))
    .then(({ok, data, detail}) => {
      if (!ok) WORKBENCH_UI.lastError = detail;
      if (typeof uiNotice === 'function') {
        uiNotice(ok ? (data.retried ? `${wbLabel('retried')} ${data.retried}` : data.id ? `${wbLabel('submitted')} ${data.id}` : wbLabel('queued',{n:(data.submitted || []).length})) : detail);
      }
      return ok;
    })
    .catch(err => {
      const detail = `POST /api/workbench/action (${payload.action || '?'}) ${wbLabel('network')}: ${err?.name || 'Error'}: ${err?.message || String(err)}`;
      WORKBENCH_UI.lastError = detail;
      if (typeof uiNotice === 'function') uiNotice(detail);
      return false;
    })
    .finally(() => { WORKBENCH_UI.actionBusy = false; loadWorkbench(true); });
}
function scheduleWorkbenchPoll() {
  clearTimeout(WORKBENCH_UI.pollTimer);
  WORKBENCH_UI.pollTimer = null;
  if (BOOT.static || BOOT.readonly || curCat !== 'workbench') return;
  const interval = (WORKBENCH_UI.logsOpen || (WORKBENCH_DISPATCH?.running > 0) || (WORKBENCH_DISPATCH?.pending > 0)) ? 5000 : 12000;
  WORKBENCH_UI.pollTimer = setTimeout(() => {
    if (curCat !== 'workbench') return;
    // Keep the input intact while the IME owns an unfinished composition.
    if (document.activeElement?.matches('#wb-find[data-composing]') || document.querySelector('.wb-plan-picker[open]')) return scheduleWorkbenchPoll();
    loadWorkbench(true);
    if (WORKBENCH_UI.logsOpen) loadWorkbenchLogs();
  }, interval);
}
function loadWorkbench(silent = false, requestedPlan = WORKBENCH_UI.selectedPlan) {
  const root = $('workbench-content'); if (!root || root.dataset.busy) return;
  if (BOOT.static) {
    if (BOOT.workbenchSnapshot?.document?.version === 1) WORKBENCH_DOCUMENT = BOOT.workbenchSnapshot.document;
    if (BOOT.workbenchSnapshot?.dispatch) WORKBENCH_DISPATCH = BOOT.workbenchSnapshot.dispatch;
    renderWorkbench();
    return;
  }
  root.dataset.busy = '1';
  const langQ = '?lang=' + encodeURIComponent(LANG);
  const planQ = langQ + (requestedPlan ? '&plan=' + encodeURIComponent(requestedPlan) : '');
  const reqs = [
    fetch('/api/workbench' + langQ, {cache:'no-store', signal:AbortSignal.timeout(4000)}).then(r => r.ok ? r.json() : null).catch(() => null),
    (!BOOT.static && !BOOT.readonly)
      ? fetch('/api/workbench/dispatch' + planQ, {cache:'no-store', signal:AbortSignal.timeout(5000)}).then(r => r.ok ? r.json() : null).catch(() => null)
      : Promise.resolve(null),
  ];
  Promise.all(reqs)
    .then(([docPayload, dispPayload]) => {
      if (docPayload?.document?.version === 1) WORKBENCH_DOCUMENT = docPayload.document;
      else if (!silent) WORKBENCH_DOCUMENT = null;
      if (dispPayload) {
        WORKBENCH_DISPATCH = dispPayload;
        if (dispPayload.selectedPlan) WORKBENCH_UI.selectedPlan = dispPayload.selectedPlan;
      }
      renderWorkbench();
      scheduleWorkbenchPoll();
    })
    .finally(() => { delete root.dataset.busy; });
}
const EXTENSION_TABS = BOOT.static || BOOT.readonly ? ['nodes', 'mcp', 'skills'] : ['nodes', 'local-models', 'files', 'mcp', 'skills'];
let extensionTab = 'nodes', extensionNodesBusy = false, extensionLibraryRequest = null;
let nasPath = '', nasFilesBusy = false, nasTrashMode = false, nasTrashPath = '', nasColumns = [], nasCleanupPoll = null;
function setCat(c, save) {
  if(c === "tmux" || c === "goal") { prState().tab="tasks"; c="activity"; }
  if (c === "network") {
    filter = "tailscale";
    c = "svc";
  }
  curCat = c;
  syncConnbarVisibility();
  document.querySelectorAll("#catbar .cat").forEach(b => b.classList.toggle("active", b.dataset.cat === c));
  const keep = new Set((CAT_SELS[c] || []).map(s => document.querySelector(s)).filter(Boolean));
  document.querySelectorAll("#pages > *").forEach(el => el.classList.toggle("cat-off", !keep.has(el)));
  if (c === "home") { requestAnimationFrame(drawChart); refreshHomeUsage(); refreshGithubHeatmap(); renderMonthCalendar(); }
  if (c === "activity") {
    const ap = $("activity-page");
    if (ap) ap.hidden = false;
    renderActivityPage();
  }
  if (c === "tmux" || c === "goal") {
    const tp = $("tmux-panel");
    if (tp) tp.hidden = false;
    tmuxInitSubnav();
    renderTmuxPage();
  }
  if (c === "usage") initUsagePage();
  if (c === 'workbench') { const wp = $('workbench-page'); if (wp) { wp.hidden = false; wp.classList.remove('cat-off'); } renderWorkbench(); loadWorkbench(); }
  if (c === "svc") {
    const sp = $("svc-page");
    if (sp) sp.hidden = false;
    applyFilter();
    loadSvcSubview();
  }
  if (c === "agent" || c === "manage") {
    const ap = $("agents-page");
    if (ap) ap.hidden = false;
    initAgentsPage();
  }
  if (save !== false) saveDashboardRoute(c);
  schedulePublicGithub();
}
function saveDashboardRoute(cat) {
  const q = new URLSearchParams({ cat });
  if (cat === 'activity') q.set('tab', prState().tab);
  if (cat === 'extensions' && extensionTab !== 'nodes') q.set('tab', extensionTab);
  if (cat === 'agent') q.set('atab', curAgentTab);
  if (cat === 'usage') q.set('utab', curUsageTab);
  if (cat === 'svc') {
    q.set('view', svcView.tab);
    if (svcView.tab === 'manage' && filter === 'watchdog') q.set('mode', filter);
    if (svcView.tab === 'svc' && filter !== 'user') q.set('filter', filter);
  }
  const url = new URL(location.href);
  url.hash = q.toString();
  if (url.href !== location.href) history.pushState(null, '', url);
}
function catFromHash() {
  const m = location.hash.match(/^#cat=([a-z]+)/);
  let c = m && m[1] ? m[1] : null;
  if (c === "all") c = "home";
  if (c === "goal" || c === "tmux") { prState().tab="tasks"; c="activity"; }
  const legacySvcView = c === 'log' ? 'logs' : c === 'network' ? 'network' : null;
  if (legacySvcView) c = 'svc';
  if (c === "manage" || c === "tools") c = "agent";
  const query=new URLSearchParams(location.hash.slice(1));
  if(c==="agent" && ["usage","magpie-usage"].includes(query.get("atab"))){curUsageTab=query.get("atab");c="usage";}
  if(c==='usage') { const utab=query.get('utab') || query.get('atab'); curUsageTab=USAGE_TABS.includes(utab)?utab:'magpie-usage'; }
  if(c==='agent') curAgentTab = ['routing','groups'].includes(query.get('atab')) ? query.get('atab') : 'routing';
  if (c === 'svc') {
    const view = legacySvcView || query.get('view');
    svcView.tab = ['manage','network','cron','logs'].includes(view) ? view : 'svc';
    const listFilter = query.get('filter');
    filter = svcView.tab === 'manage' ? (query.get('mode') === 'watchdog' ? 'watchdog' : 'manage') :
      svcView.tab === 'network' ? 'tailscale' :
      svcView.tab === 'svc' && ['user','web','docker','system','paused','all'].includes(listFilter) ? listFilter : 'user';
  }
  const subtab=query.get('tab');
  if (c === 'extensions') extensionTab = EXTENSION_TABS.includes(subtab) ? subtab : 'nodes';
  if(c === 'activity') prState().tab = ['feed','prs','tasks'].includes(subtab) ? subtab : ['goal','tmux'].includes(query.get('cat')) ? 'tasks' : 'feed';
  return CATS.some(x => x[0] === c) ? c : null;
}
function loadExtensions() {
  const panel = $('extensions-page'), nav = $('extensions-subnav'), button = $('extensions-refresh');
  if (!panel || !nav || !button) return;
  panel.hidden = false;
  button.hidden = false;
  $('extensions-tab-local-models').hidden = !EXTENSION_TABS.includes('local-models');
  $('extensions-tab-files').hidden = !EXTENSION_TABS.includes('files');
  if (!nav.dataset.bound) {
    nav.dataset.bound = '1';
    const select = tab => {
      extensionTab = tab;
      saveDashboardRoute('extensions');
      loadExtensions();
    };
    nav.addEventListener('click', e => {
      const tab = e.target.closest('[data-ext-tab]')?.dataset.extTab;
      if (EXTENSION_TABS.includes(tab) && tab !== extensionTab) select(tab);
    });
    nav.addEventListener('keydown', e => {
      if (!e.target.matches('[data-ext-tab]')) return;
      const i = EXTENSION_TABS.indexOf(extensionTab);
      const count = EXTENSION_TABS.length;
      const next = {ArrowLeft: (i + count - 1) % count, ArrowRight: (i + 1) % count, Home: 0, End: count - 1}[e.key];
      if (typeof next !== 'number') return;
      e.preventDefault();
      const tab = EXTENSION_TABS[next];
      select(tab);
      $('extensions-tab-' + tab).focus();
    });
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        if (BOOT.static) await loadStaticMachineSnapshot(true);
        if (extensionTab === 'local-models') await loadLocalModels();
        else loadExtensions();
      } finally { button.disabled = false; }
    });
  }
  for (const tab of EXTENSION_TABS) {
    const selected = tab === extensionTab;
    const btn = $('extensions-tab-' + tab);
    btn.classList.toggle('active', selected);
    btn.setAttribute('aria-selected', String(selected));
    btn.tabIndex = selected ? 0 : -1;
    $('extensions-view-' + tab).hidden = !selected;
  }
  if (extensionTab === 'nodes') loadExtensionNodes();
  else if (extensionTab === 'local-models') loadLocalModels();
  else if (extensionTab === 'files') { initNasFiles(); loadNasFiles(); }
  else loadExtensionLibrary(extensionTab);
}

let localModelsBusy = false;
async function loadLocalModels() {
  if (BOOT.static || BOOT.readonly || localModelsBusy) return;
  const list = $('local-models-list'), status = $('local-models-status');
  if (!list || !status) return;
  localModelsBusy = true;
  list.setAttribute('aria-busy', 'true');
  status.textContent = t('a_loading');
  try {
    const response = await fetch('/api/extensions/local-models', withSessionOptions({
      cache:'no-store', signal:AbortSignal.timeout(20000),
    }));
    if (response.status === 401) {
      list.replaceChildren();
      const session = await requestAuth('session').catch(() => null);
      status.textContent = t(session?.available ? 'auth_required' : 'extensions_models_private');
      if (session?.available) {
        const login = document.createElement('button');
        login.type = 'button';
        login.className = 'btn';
        login.textContent = t('btn_login');
        login.onclick = async () => {
          login.disabled = true;
          try { await requestAuth('login'); }
          catch (_) { status.textContent = t('auth_unavailable'); login.disabled = false; return; }
          await loadLocalModels();
        };
        list.append(login);
      }
      return;
    }
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (!data.ok || !Array.isArray(data.devices)) throw new Error();
    const label = state => t('extensions_models_' + state);
    const badge = state => `<span class="ext-state" data-state="${state === 'ready' ? 'running' : 'unknown'}">${escHtml(label(state))}</span>`;
    const field = (key, value) => `<div><dt>${escHtml(label(key))}</dt><dd>${value}</dd></div>`;
    const address = value => `<code>${escHtml(value)}</code>`;
    const model = row => {
      const context = Number.isInteger(row.context) && row.context > 0
        ? row.context % 1024 === 0 ? `${row.context / 1024}K` : row.context.toLocaleString(LOCALE_TAG) : null;
      return `<li><strong>${escHtml(row.name)}</strong><ul class="ext-model-facts">${[
        typeof row.loaded === 'boolean' && t(row.loaded ? 'cx_loaded' : 'cx_downloaded'),
        context && `${label('context')}: ${context}`,
        typeof row.vision === 'boolean' && `${label('vision')}: ${label(row.vision ? 'enabled' : 'disabled')}`,
      ].filter(Boolean).map(text => `<li>${escHtml(text)}</li>`).join('')}</ul></li>`;
    };
    list.innerHTML = data.devices.map(device => `<section class="ext-node"><div class="ext-node-head"><h3>${escHtml(device.name)}</h3>${badge(device.status)}</div>
      ${device.services?.length ? device.services.map(service => `<div class="ext-model-service"><div class="ext-tool"><strong>${service.kind === 'ollama' ? 'Ollama' : 'OpenAI-compatible'}</strong>${badge(service.status)}</div>
        ${service.status === 'ready' ? `<dl class="ext-model-endpoints">${field('api', address(service.api))}${service.web ? field('web', address(service.web)) : ''}</dl>
          ${service.models.length ? `<ul class="ext-model-list">${service.models.map(model).join('')}</ul>` : `<p class="page-hint">${escHtml(label('no_models'))}</p>`}` : ''}</div>`).join('') : ''}</section>`).join('');
    status.textContent = `${t('extensions_sampled', {time:new Date(data.sampledAt * 1000).toLocaleString(LOCALE_TAG)})} · ${label('loopback')}`;
  } catch (_) {
    list.replaceChildren();
    status.textContent = t('extensions_unavailable');
  } finally {
    list.setAttribute('aria-busy', 'false');
    localModelsBusy = false;
  }
}

function nasPathUrl(path) { return (nasTrashMode ? '/api/nas/trash' : '/api/nas/files') + '?path=' + encodeURIComponent(path || '') + '&lang=' + encodeURIComponent(LANG); }
function nasDownloadUrl(path) { return '/api/nas/download?path=' + encodeURIComponent(path) + (nasTrashMode ? '&trash=1' : ''); }
function nasJoin(path, name) { return [path, name].filter(Boolean).join('/'); }
function nasDate(seconds) { return seconds ? new Date(seconds * 1000).toLocaleString(LOCALE_TAG) : '—'; }
function renderNasDisk(disk) {
  const el = $('nas-disk'); if (!el || !disk) return;
  el.hidden = false;
  el.innerHTML = `<div><strong>${escHtml(t('nas_disk'))}</strong><span>${fmtBytes(disk.used)} / ${fmtBytes(disk.total)}</span></div><div class="nas-disk-track"><i style="width:${Math.min(100, Math.max(0, Number(disk.percent) || 0))}%"></i></div><small>${escHtml(t('nas_used'))} ${Number(disk.percent || 0).toLocaleString(LOCALE_TAG)}% · ${escHtml(t('nas_free'))} ${fmtBytes(disk.free)}</small>`;
}
function renderNasBreadcrumbs() {
  const nav = $('nas-breadcrumbs'); if (!nav) return;
  const current = nasTrashMode ? nasTrashPath : nasPath;
  const parts = current ? current.split('/') : [];
  const links = [['', nasTrashMode ? t('nas_trash_title') : t('nas_root')], ...parts.map((part, i) => [parts.slice(0, i + 1).join('/'), part])];
  nav.innerHTML = links.map(([path, label], i) => `${i ? '<span aria-hidden="true">/</span>' : ''}<button type="button" data-nas-path="${escAttr(path)}"${i === links.length - 1 ? ' aria-current="page"' : ''}>${escHtml(label)}</button>`).join('');
}
function renderNasToolbar() {
  $('nas-upload').hidden = nasTrashMode; $('nas-new-folder').hidden = nasTrashMode; $('nas-trash-view').hidden = nasTrashMode; $('nas-trash-back').hidden = !nasTrashMode; $('nas-empty-trash').hidden = !nasTrashMode;
}
function renderNasCleanup(cleanup) {
  const button = $('nas-empty-trash'), status = $('nas-files-status');
  if (!button) return;
  const running = cleanup?.state === 'running';
  button.disabled = running;
  button.setAttribute('aria-busy', running ? 'true' : 'false');
  if (running && status) status.textContent = t('nas_trash_cleaning', {removed: cleanup.removed || 0, total: cleanup.total || 0});
  if (cleanup?.state === 'failed' && status) status.textContent = t('nas_trash_failed');
}
function renderNasColumn(data, index) {
  const columnPath = data.path || '';
  const title = columnPath ? columnPath.split('/').pop() : (nasTrashMode ? t('nas_trash_title') : t('nas_root'));
  const entries = data.entries || [];
  const rows = entries.length ? entries.map(row => {
    const path = nasJoin(columnPath, row.name), isDir = row.kind === 'directory', selected = nasColumns[index + 1]?.path === path;
    const meta = isDir ? t('nas_folder') : `${t('nas_file')} · ${fmtBytes(row.size)}`;
    const actions = isDir ? '' : `<a class="btn nas-file-action" href="${nasDownloadUrl(path)}" download title="${escAttr(t('nas_download'))}">${icon('download',13)}</a>`;
    const controls = nasTrashMode ? actions : `${actions}<button type="button" class="btn nas-file-action" data-nas-rename="${escAttr(path)}" title="${escAttr(t('nas_rename'))}">${icon('edit',13)}</button><button type="button" class="btn nas-file-action danger" data-nas-trash="${escAttr(path)}" title="${escAttr(t('nas_delete'))}">${icon('trash',13)}</button>`;
    return `<article class="nas-file-row${selected ? ' is-selected' : ''}" data-nas-entry="${escAttr(path)}"><button type="button" class="nas-file-main"${isDir ? ` data-nas-open="${escAttr(path)}"` : ''}><span class="nas-file-icon">${icon(isDir ? 'folder' : 'file', 17)}</span><span class="nas-file-name"><strong>${escHtml(row.name)}</strong><small>${escHtml(meta)} · ${escHtml(nasDate(row.modified))}</small></span></button><div class="nas-file-actions">${controls}</div></article>`;
  }).join('') : `<p class="nas-column-empty">${escHtml(t(nasTrashMode ? 'nas_trash_empty' : 'nas_empty'))}</p>`;
  return `<section class="nas-column" data-nas-column="${index}" aria-label="${escAttr(title)}"><h3 class="nas-column-title">${icon('folder',14)} <span>${escHtml(title)}</span></h3><div class="nas-column-list">${rows}</div></section>`;
}
function renderNasFiles() {
  const list = $('nas-files-list'); if (!list) return;
  const current = nasColumns[nasColumns.length - 1];
  if (current?.disk) renderNasDisk(current.disk);
  renderNasBreadcrumbs(); renderNasToolbar();
  list.innerHTML = nasColumns.length ? nasColumns.map(renderNasColumn).join('') : `<p class="gempty">${escHtml(t('nas_unavailable'))}</p>`;
}
async function fetchNasData(path) {
  const response = await fetch(nasPathUrl(path), withSessionOptions({cache:'no-store', signal:AbortSignal.timeout(20000)}));
  if (response.status === 401) { const error = new Error('auth'); error.status = 401; throw error; }
  const data = await response.json(); if (!response.ok || !data.ok) throw new Error('nas');
  return data;
}
async function loadNasFiles(path = (nasTrashMode ? nasTrashPath : nasPath)) {
  if (nasFilesBusy) return;
  const list = $('nas-files-list'), status = $('nas-files-status'); if (!list || !status) return;
  nasFilesBusy = true; list.setAttribute('aria-busy', 'true'); status.textContent = t('nas_loading');
  const note = $('nas-files-note'); if (note) note.textContent = t(nasTrashMode ? 'nas_trash_title' : 'nas_hidden_note');
  if (nasTrashMode) nasTrashPath = path || ''; else nasPath = path || '';
  try {
    const parts = path ? path.split('/') : [], columns = [];
    for (let i = 0; i <= parts.length; i++) {
      const data = await fetchNasData(parts.slice(0, i).join('/'));
      columns.push(data); nasColumns = columns.slice(); renderNasFiles();
    }
    status.textContent = `${t('extensions_sampled', {time:nasDate(columns.at(-1).sampledAt)})} · ${t('nas_files_hint')}`;
  } catch (error) {
    nasColumns = [];
    if (error.status === 401) { status.textContent = t('auth_required'); list.innerHTML = authReadNotice(); list.querySelector('[data-auth-open]')?.addEventListener('click', () => requestAuth('login')); }
    else { list.innerHTML = `<p class="gempty">${escHtml(t('nas_unavailable'))}</p>`; status.textContent = ''; }
  } finally { list.setAttribute('aria-busy', 'false'); nasFilesBusy = false; }
}
async function loadNasTrash(path = '') {
  nasTrashMode = true; nasTrashPath = path; await loadNasFiles(path);
  const response = await fetch('/api/nas/trash/status?lang=' + encodeURIComponent(LANG), withSessionOptions({cache:'no-store'})).catch(() => null);
  const data = response?.ok ? await response.json().catch(() => null) : null;
  if (data?.cleanup?.state === 'running') waitNasCleanup(false).catch(() => {});
}
function leaveNasTrash() { nasTrashMode = false; nasTrashPath = ''; if (nasCleanupPoll) { clearTimeout(nasCleanupPoll); nasCleanupPoll = null; } loadNasFiles(nasPath); }
async function emptyNasTrash() {
  if ($('nas-empty-trash')?.disabled || !await uiConfirm(t('nas_empty_trash_confirm'))) return;
  try {
    const data = await nasAction({action:'empty_trash', confirm:true});
    if (data.state === 'running') await waitNasCleanup(true);
    await loadNasFiles('');
    uiNotice(t('nas_trash_emptied'));
  } catch (error) {
    renderNasCleanup({state:'failed'});
    uiNotice(error.message === 'cleanup_failed' ? t('nas_trash_failed') : nasErrorMessage(error));
  }
}
async function waitNasCleanup(notify = true) {
  if (nasCleanupPoll) return nasCleanupPoll;
  nasCleanupPoll = (async () => {
    for (let attempt = 0; attempt < 1800; attempt++) {
      const response = await fetch('/api/nas/trash/status?lang=' + encodeURIComponent(LANG), withSessionOptions({cache:'no-store'}));
      const data = await response.json();
      const cleanup = data.cleanup;
      renderNasCleanup(cleanup);
      if (!cleanup || cleanup.state !== 'running') {
        if (cleanup?.state === 'failed') throw new Error('cleanup_failed');
        return cleanup;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error('cleanup_timeout');
  })();
  try { return await nasCleanupPoll; }
  finally { nasCleanupPoll = null; }
}
function nasErrorMessage(error) {
  const code = error?.code || error?.message || '';
  const key = `nas_error_${code}`;
  return t(key) !== key ? t(key) : t('nas_action_failed');
}
async function nasAction(body) {
  const r = await apiPost('/api/nas/files/action', body), data = await r.json().catch(() => ({}));
  if (!r.ok || !data.ok) { const error = new Error(data.code || 'unknown'); error.code = data.code || 'unknown'; error.status = r.status; throw error; }
  return data;
}
async function nasPrompt(label) { return await uiPrompt(label); }
async function nasUpload() {
  const input = document.createElement('input'); input.type = 'file'; input.multiple = true;
  input.onchange = async () => {
    let uploaded = true;
    for (const file of input.files || []) {
      $('nas-files-status').textContent = t('nas_uploading');
      const url = '/api/nas/upload?path=' + encodeURIComponent(nasPath) + '&name=' + encodeURIComponent(file.name);
      try {
        const response = await fetch(url, withSessionOptions({method:'PUT', headers:{'Content-Type':'application/octet-stream'}, body:file}));
        if (!response.ok) { uploaded = false; break; }
      } catch (_) { uploaded = false; break; }
    }
    await loadNasFiles();
    uiNotice(t(uploaded ? 'nas_uploaded' : 'nas_action_failed'));
  };
  input.click();
}
function initNasFiles() {
  const panel = $('extensions-view-files'); if (!panel || panel.dataset.bound) return;
  panel.dataset.bound = '1'; $('nas-refresh')?.addEventListener('click', () => loadNasFiles()); $('nas-upload')?.addEventListener('click', nasUpload); $('nas-trash-view')?.addEventListener('click', () => loadNasTrash()); $('nas-trash-back')?.addEventListener('click', leaveNasTrash); $('nas-empty-trash')?.addEventListener('click', emptyNasTrash);
  $('nas-new-folder')?.addEventListener('click', async () => { const name = await nasPrompt(t('nas_prompt_folder')); if (!name) return; try { await nasAction({action:'mkdir', path:nasPath, name}); await loadNasFiles(); } catch (error) { uiNotice(nasErrorMessage(error)); } });
  panel.addEventListener('click', async event => {
    const open = event.target.closest('[data-nas-open]'); if (open) { loadNasFiles(open.dataset.nasOpen); return; }
    const crumb = event.target.closest('[data-nas-path]'); if (crumb) { loadNasFiles(crumb.dataset.nasPath); return; }
    if (nasTrashMode) return;
    const rename = event.target.closest('[data-nas-rename]'); if (rename) { const name = await nasPrompt(t('nas_prompt_rename')); if (!name) return; try { await nasAction({action:'rename', path:rename.dataset.nasRename, name}); await loadNasFiles(); } catch (error) { uiNotice(nasErrorMessage(error)); } return; }
    const trash = event.target.closest('[data-nas-trash]'); if (trash) { const name = trash.dataset.nasTrash.split('/').pop(); if (!await uiConfirm(t('nas_confirm_delete', {name}))) return; try { await nasAction({action:'trash', path:trash.dataset.nasTrash, confirm:true}); await loadNasFiles(); } catch (error) { uiNotice(nasErrorMessage(error)); } }
  });
}

let extensionSkillAgent = 'all';
let extensionUsageWindow = '7';
let extensionUsageData = null;

// Public catalog + real skill usage, read-only. The snapshot carries only
// display names, short descriptions and aggregate counts; nothing here can
// open a skill body, an MCP command or a project path.
async function loadExtensionUsage(days) {
  if (BOOT.static) {
    const catalog = BOOT.extensionCatalog;
    return catalog?.ok ? (catalog.skillUsage || {}) : {};
  }
  try {
    const data = await tlGet('/api/magpie/native/sessions/overview?days=' + encodeURIComponent(days));
    return data && typeof data === 'object' ? { [days]: { calls: data?.skills?.calls, count: data?.skills?.count, top: data?.skills?.top } } : {};
  } catch (_) { return {}; }
}

async function loadExtensionLibrary(tab) {
  const view = $('extensions-view-' + tab);
  if (!view) return;
  if (BOOT.static) {
    const catalog = BOOT.extensionCatalog;
    const rows = catalog?.ok && Array.isArray(catalog[tab]) ? catalog[tab] : null;
    if (!rows) { view.innerHTML = `<p class="gempty">${escHtml(t('extensions_library_unavailable'))}</p>`; return; }
    extensionUsageData = catalog.skillUsage || {};
    renderExtensionCatalog(view, tab, {rows, agents: catalog.agents || [], static: true, sampledAt: catalog.sampledAt, hidden: catalog.hidden?.[tab]});
    return;
  }
  view.innerHTML = `<p class="page-hint" role="status">${escHtml(t('a_loading'))}</p>`;
  try {
    extensionLibraryRequest ||= fetch('/api/extensions/library', withSessionOptions({
      cache: 'no-store', signal: AbortSignal.timeout(12000),
    })).then(async response => {
      if (!response.ok) throw new Error('Library unavailable');
      return response.json();
    }).finally(() => { extensionLibraryRequest = null; });
    const data = await extensionLibraryRequest;
    if (!data?.ok || !Array.isArray(data[tab])) throw new Error('Invalid library catalog');
    if (tab === 'skills' && !extensionUsageData?.[extensionUsageWindow]) {
      const usage = await loadExtensionUsage(extensionUsageWindow);
      extensionUsageData = { ...(extensionUsageData || {}), ...usage };
    }
    renderExtensionCatalog(view, tab, {rows: data[tab], agents: data.agents || [], static: false, sampledAt: Math.floor(Date.now() / 1000)});
  } catch (_) {
    view.innerHTML = `<p class="gempty">${escHtml(t('extensions_library_unavailable'))}</p>`;
  }
}

function extensionUsageCard(tab, mode) {
  if (tab !== 'skills') return '';
  const usage = extensionUsageData || {};
  const window = usage[extensionUsageWindow];
  const names = new Set(mode.rows.map(row => row.name));
  const calls = Number.isSafeInteger(window?.calls) && window.calls >= 0 ? window.calls : null;
  const rows = (Array.isArray(window?.top) ? window.top : []).filter(row => names.has(row?.name) &&
    Number.isSafeInteger(row.calls) && row.calls > 0 && row.calls <= calls &&
    Number.isSafeInteger(row.sessions) && row.sessions >= 0 && row.sessions <= row.calls);
  const head = `<div class="ext-usage-head"><div><h3 class="title-with-icon">${icon('spark', 15)} ${escHtml(t('extensions_usage_title'))}</h3>
    <p class="page-hint">${escHtml(t('extensions_usage_hint'))}</p></div>
    <div class="page-subnav ext-usage-window" role="group" aria-label="${escAttr(t('extensions_usage_window'))}">
      ${['7', '30'].map(day => `<button type="button" class="page-subnav-btn${extensionUsageWindow === day ? ' active' : ''}" data-ext-window="${day}" aria-pressed="${extensionUsageWindow === day}">${escHtml(t(day === '7' ? 'mp_period_7d' : 'mp_period_30d'))}</button>`).join('')}
    </div></div>`;
  const total = calls === null ? '' : `<p class="page-hint">${escHtml(t('extensions_usage_total', {n: calls.toLocaleString(LOCALE_TAG)}))}</p>`;
  if (!rows.length) return `<section class="ext-usage" data-ext-usage>${head}${total}<p class="page-hint">${escHtml(t(calls === null ? 'extensions_usage_unavailable' : 'extensions_usage_no_rank'))}</p></section>`;
  const peak = Math.max(1, ...rows.map(row => Number(row.calls) || 0));
  const list = rows.map(row => {
    const share = Math.max(2, Math.round(100 * (Number(row.calls) || 0) / peak));
    return `<li><span class="ext-usage-name" title="${escAttr(row.name)}">${escHtml(row.name)}</span>
      <span class="ext-usage-track" aria-hidden="true"><i style="width:${share}%"></i></span>
      <span class="ext-usage-num">${escHtml(t('extensions_usage_calls', {n: Number(row.calls).toLocaleString(LOCALE_TAG)}))}</span>
      <span class="ext-usage-sess">${escHtml(t('extensions_usage_sessions', {n: Number(row.sessions).toLocaleString(LOCALE_TAG)}))}</span></li>`;
  }).join('');
  return `<section class="ext-usage" data-ext-usage>${head}<ol class="ext-usage-list">${list}</ol>${total}</section>`;
}

function renderExtensionCatalog(view, tab, mode) {
  const agentNames = new Map((mode.agents || []).map(agent => [agent.id, agent.name]));
  const agentChip = (id, label, count, active) =>
    `<button type="button" class="chip${active ? ' active' : ''}" aria-pressed="${active}" data-ext-agent="${escAttr(id)}">${escHtml(label)} <span>${count}</span></button>`;
  if (tab === 'skills' && !mode.rows.some(row => (row.agents || []).includes(extensionSkillAgent))) extensionSkillAgent = 'all';
  const visible = () => mode.rows.filter(row =>
    tab !== 'skills' || extensionSkillAgent === 'all' || (row.agents || []).includes(extensionSkillAgent));
  const chips = () => {
    if (tab !== 'skills' || !mode.agents.length) return '';
    const counts = new Map();
    for (const row of mode.rows) for (const agent of row.agents || []) counts.set(agent, (counts.get(agent) || 0) + 1);
    const order = [...mode.agents].filter(agent => counts.has(agent.id)).sort((a, b) => (counts.get(b.id) - counts.get(a.id)) || a.name.localeCompare(b.name));
    return `<div class="filters ext-library-cats" role="group" aria-label="${escAttr(t('extensions_skill_category'))}">${agentChip('all', t('extensions_library_all'), mode.rows.length, extensionSkillAgent === 'all')}${order.map(agent => agentChip(agent.id, agent.name, counts.get(agent.id), extensionSkillAgent === agent.id)).join('')}</div>`;
  };
  const rowHtml = row => {
    const agents = (row.agents || []).slice(0, 6).map(agent => agentNames.get(agent) || agent);
    const extra = (row.agents || []).length - agents.length;
    const meta = [
      tab === 'mcp' && Number.isSafeInteger(row.agentCount) ? t('extensions_library_agents', {n: row.agentCount}) : '',
      tab === 'skills' && agents.length ? agents.join(' · ') + (extra > 0 ? ` +${extra}` : '') : '',
      tab === 'skills' && !agents.length ? t('extensions_library_agents', {n: 0}) : '',
      !mode.static ? t(row.managed ? 'extensions_library_managed' : 'extensions_library_found') : '',
    ].filter(Boolean);
    return `<li class="ext-library-entry"><div class="ext-library-title"><strong>${escHtml(row.name)}</strong>${tab === 'mcp' && row.transport ? `<span class="ext-transport">${escHtml((row.transport || '').toUpperCase())}</span>` : ''}</div>
      ${row.description ? `<p>${escHtml(row.description)}</p>` : ''}
      ${meta.length ? `<small>${escHtml(meta.join(' · '))}</small>` : ''}</li>`;
  };
  const stamp = Number.isSafeInteger(mode.sampledAt) && mode.sampledAt > 0
    ? new Date(mode.sampledAt * 1000).toLocaleString(LOCALE_TAG) : '';
  view.innerHTML = `${tab === 'skills' ? '<div data-ext-ranking></div>' : ''}
    <div class="ext-catalog-tools"><p class="page-hint" role="status" data-ext-count></p></div>
    ${mode.static && Number.isSafeInteger(mode.hidden) && mode.hidden > 0 ? `<p class="page-hint">${escHtml(t('extensions_catalog_hidden', {n:mode.hidden}))}</p>` : ''}
    ${tab === 'mcp' ? `<p class="page-hint ext-catalog-note">${escHtml(t('extensions_mcp_note'))}</p>` : ''}
    ${chips()}<ul class="ext-library-list"></ul>`;
  const list = view.querySelector('.ext-library-list'), status = view.querySelector('[data-ext-count]');
  const draw = () => {
    const rows = visible();
    status.textContent = t('extensions_library_count', {n:rows.length}) + (stamp
      ? ' · ' + t(mode.static ? 'extensions_catalog_static' : 'extensions_catalog_live', {time:stamp}) : '');
    list.innerHTML = rows.map(rowHtml).join('') || `<li class="gempty">${escHtml(t('extensions_library_empty'))}</li>`;
  };
  const filters = [...view.querySelectorAll('[data-ext-agent]')];
  for (const chip of filters) chip.addEventListener('click', () => {
    extensionSkillAgent = chip.dataset.extAgent;
    for (const button of filters) {
      button.classList.toggle('active', button === chip);
      button.setAttribute('aria-pressed', String(button === chip));
    }
    draw();
  });
  const rank = view.querySelector('[data-ext-ranking]');
  if (rank) {
    const drawRank = () => { rank.innerHTML = extensionUsageCard(tab, mode); };
    drawRank();
    rank.addEventListener('click', async event => {
      const next = event.target.closest('[data-ext-window]')?.dataset.extWindow;
      if (!['7', '30'].includes(next)) return;
      extensionUsageWindow = next;
      if (!BOOT.static && !extensionUsageData?.[next]) {
        const usage = await loadExtensionUsage(next);
        extensionUsageData = {...extensionUsageData, ...usage};
      }
      const focused = rank.contains(document.activeElement);
      drawRank();
      if (focused) rank.querySelector(`[data-ext-window="${next}"]`)?.focus({preventScroll:true});
    });
  }
  draw();
}

async function loadExtensionNodes() {
  const list = $('extensions-nodes'), status = $('extensions-status');
  if (!list || !status || extensionNodesBusy) return;
  extensionNodesBusy = true;
  status.textContent = t('a_loading');
  try {
    const data = BOOT.static ? BOOT.extensionsData : await tlGet('/api/extensions');
    if (!data?.ok || !Array.isArray(data.nodes)) throw new Error('Extensions unavailable');
    const names = {cindy:'Cindy', magpie:'Magpie', hermes:'Hermes', orca:'Orca', svc:'SVC', tmux:'tmux', kitty:'Kitty'};
    const badge = state => `<span class="ext-state" data-state="${escAttr(state)}">${escHtml(t('extensions_' + state))}</span>`;
    function nodeHeading(node) {
      const os = (node.os || '').toLowerCase();
      const [osIcon, label] = os === 'linux' ? ({debian:['debian','Debian'], hx90:['nixos','NixOS']}[node.name] || ['linux','Linux']) :
        ({ios:['phone','iOS'], macos:['apple','macOS'], android:['android','Android'], windows:['generic','Windows']}[os] || ['generic', '']);
      const platform = [label, node.osVersion].filter(Boolean).join(' ');
      const network = Array.isArray(node.addresses) ? node.addresses.join(' · ') :
        node.addressesMasked ? t('extensions_address_hidden') : '';
      return `<div class="ext-node-head"><div class="ext-node-identity"><span class="cx-os-icon" data-os-icon="${osIcon}" aria-hidden="true"></span><div><h3>${escHtml(node.name)}</h3>
        <small>${escHtml([platform, node.clientVersion && 'Tailscale ' + node.clientVersion].filter(Boolean).join(' · ') || '—')}</small></div></div>${badge(node.online ? 'online' : 'offline')}</div>
        ${network ? `<p class="ext-node-address"><span>${escHtml(t('cx_fleet_addresses'))}</span> <code>${escHtml(network)}</code></p>` : ''}`;
    }
    list.innerHTML = data.nodes.map(node => `<section class="ext-node">${nodeHeading(node)}
      ${node.tools.length ? `<ul>${node.tools.filter(tool => Object.hasOwn(names, tool.tool)).map(tool => `<li><div class="ext-tool"><strong>${names[tool.tool]}</strong>${tool.version ? `<code>${escHtml(tool.version)}</code>` : ''}${badge(tool.state)}</div>${tool.services.length ? `<div class="ext-units">${tool.services.map(unit => `<span><code>${escHtml(unit.name)}</code> ${badge(unit.state)}</span>`).join('')}</div>` : ''}</li>`).join('')}</ul>` : `<p class="page-hint">${escHtml(t('extensions_' + (node.status === 'ok' ? 'empty' : node.status)))}</p>`}</section>`).join('');
    status.textContent = t(BOOT.static ? 'extensions_snapshot' : 'extensions_sampled', {time:new Date(data.sampledAt * 1000).toLocaleString(LANG)});
  } catch (_) {
    list.replaceChildren();
    status.textContent = t('extensions_unavailable');
  } finally { extensionNodesBusy = false; }
}
function restoreDashboardRoute(first = false) {
  const c = catFromHash() || 'home';
  if (isMobile()) setPage(CATS.findIndex(x => x[0] === c), { first, route: false, force: true });
  else setCat(c, false);
}
window.addEventListener('hashchange', () => restoreDashboardRoute());
(function buildCatbar() {
  const bar = $("catbar");
  if (!bar) return;
  bar.innerHTML = CATS.map(([id, key]) => `<button class="cat" type="button" data-cat="${id}">${t(key)}</button>`).join("");
  bar.addEventListener("click", (e) => {
    const b = e.target.closest(".cat");
    if (!b || b.dataset.cat === curCat) return;
    setCat(b.dataset.cat);
    scrollTo(0, 0);
  });
})();

// 横滚 chips 容器渐隐(.filters): 溢出才加 hf-ov, 滚动位置决定左/右缘渐隐;
// 桌面 .filters 是 wrap 布局永不溢出 → 天然不触发(一处逻辑全站生效)
(function setupFiltersFade() {
  const upd = (el) => {
    const max = el.scrollWidth - el.clientWidth;
    el.classList.toggle("hf-ov", max > 1);
    el.classList.toggle("hf-l", el.scrollLeft > 1);
    el.classList.toggle("hf-r", el.scrollLeft < max - 1);
  };
  document.querySelectorAll(".filters, .agent-subnav").forEach(el => {
    upd(el);
    el.addEventListener("scroll", () => upd(el), { passive: true });
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => upd(el));
      ro.observe(el);
      [...el.children].forEach(ch => ro.observe(ch));   // chips 计数/文案变化也重算
    }
    window.addEventListener("resize", () => upd(el));
  });
})();

// --- 静态快照: 所有脱敏占位符打马赛克(只读, 不可取消) ---
// BOOT.redactRe 由服务端按语言生成(privacy.redact_marker_re), 覆盖全部占位文案
// BOOT.redactRe 由服务端按语言生成, 覆盖全部脱敏占位符; 兜底正则兜住发布器后处理产生的标记
const FALLBACK_REDACT_RE = "\\[[^\\[\\n]{0,60}?(?:\\u5df2\\u8131\\u654f|\\u5df2\\u9690\\u85cf|\\u5df2\\u5c4f\\u853d|\\u975e\\u516c\\u958b|redacted|hidden)\\]|\\b[A-Za-z0-9]{1,4}\\*{3}[A-Za-z0-9]{0,3}|\\*{3}REDACTED\\*{3}";
let _redactRe = null;
if (BOOT.static && BOOT.redactRe) {
  try { _redactRe = new RegExp(BOOT.redactRe, "g"); } catch (e) { _redactRe = null; }
}
if (!_redactRe) _redactRe = new RegExp(FALLBACK_REDACT_RE, "g");
// Tmux 页豁免前端马赛克: 该页数据层已整体脱敏(会话匿名/预览屏蔽/字段占位),
// 占位文本保持可读以便分辨会话与窗口; 其余页面照常打码
const REDACT_EXEMPT_SELS = ["#tmux-panel"];
function redactExemptEl() {
  for (const sel of REDACT_EXEMPT_SELS) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  return null;
}
function applyStaticRedaction(root) {
  if (!_redactRe || !root) return;
  const exempt = redactExemptEl();
  if (exempt) {
    // 还原 Tmux 页上已套的马赛克 span, 让占位文本可见
    exempt.querySelectorAll(".redact-mosaic").forEach(sp => sp.replaceWith(document.createTextNode(sp.textContent || "")));
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      const p = n.parentNode;
      if (p && p.nodeType === 1 && p.classList.contains("redact-mosaic")) return NodeFilter.FILTER_REJECT;
      if (exempt && exempt.contains(n)) return NodeFilter.FILTER_REJECT;
      _redactRe.lastIndex = 0;
      return (n.nodeValue && _redactRe.test(n.nodeValue)) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    }
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  nodes.forEach(n => {
    const text = n.nodeValue;
    _redactRe.lastIndex = 0;
    let m;
    const frag = document.createDocumentFragment();
    let last = 0;
    while ((m = _redactRe.exec(text)) !== null) {
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      const span = document.createElement("span");
      span.className = "redact-mosaic";
      span.textContent = m[0];
      span.title = m[0];
      frag.appendChild(span);
      last = m.index + m[0].length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    n.parentNode.replaceChild(frag, n);
  });
}
let _redactTimer = null;
function schedStaticRedaction() {
  clearTimeout(_redactTimer);
  _redactTimer = setTimeout(() => applyStaticRedaction(document.body), 150);
}
if (BOOT.static) {
  document.body.classList.add("is-static", "masking");
  $("rtMask")?.remove();
  $("mp-btn-mask")?.remove();
  for (const id of ['btn-refresh-quota', 'btn-ts-netcheck', 'btn-tmux-new-open', 'btn-tmux-sheet-kill', 'btn-tmux-sheet-live', 'tmux-sheet-bar']) $(id)?.remove();
  if (_redactRe) {
    schedStaticRedaction();
    new MutationObserver(schedStaticRedaction).observe(document.body, {
      childList: true, subtree: true, characterData: true
    });
  }
}

// --- 启动 ---
mountActivityTasks();
setInterval(() => {
  if (document.hidden) return;
  if (isMobile() ? page === 0 : curCat === 'home') {
    if (BOOT.static) load(false);
    else refreshHomeUsage();
  }
  if (isMobile() ? page === 3 : curCat === 'usage') refreshUsagePage();
}, PUBLIC_GITHUB_INTERVAL);
if (BOOT.static) {
  window.addEventListener('focus', () => {
    if (!document.hidden) load(false);
    schedulePublicGithub();
  });
  document.addEventListener('visibilitychange', () => schedulePublicGithub());
}
const publicMobileRefresh = $('mobile-public-refresh');
if (BOOT.static && publicMobileRefresh) {
  const refresh = publicMobileRefresh;
  refresh.hidden = false;
  refresh.addEventListener('click', async () => {
    if (refresh.disabled) return;
    refresh.disabled = true;
    refresh.setAttribute('aria-busy', 'true');
    try { await triggerSharedRefresh(); }
    finally { refresh.disabled = false; refresh.removeAttribute('aria-busy'); }
  });
}
regroupPages();
restoreDashboardRoute(true);
applyThemeMeta();
if (isMobile()) applyAutoSec();
const homeLink = document.querySelector('.h-home-link');
if (homeLink) {
  homeLink.href = location.pathname + location.search + '#cat=home';
  homeLink.addEventListener('click', e => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (curVmDetailId) closeVmDetail(false);
    if (isMobile()) {
      setPage(0);
      document.querySelector('main').scrollTop = 0;
    } else {
      setCat('home');
      scrollTo(0, 0);
    }
  });
}
initLogAgentPicker();   // 延后到这里: escHtml 等 const 已初始化(避免 TDZ 崩整页)
initLanguageMenu();
bindRepoShareDialog();
initLoginButton();
initMagpieConnectionCard();
initMagpieUpdate();
initGrokWake();
setupMagpieLinks();
renderMonthCalendar();
bindGithubYearPills();
load(!BOOT.static);
loadMachines();
renderConnbar();   // 顶栏只读状态
// AI 清理: 首页面板按钮 + 弹层关闭(独立于工具页惰性初始化, 首页直达)
$("hp-aiclean-run")?.addEventListener("click", aiCleanHome);
$("aiclean-modal-close")?.addEventListener("click", aiCloseModal);
$("aiclean-modal")?.addEventListener("click", e => { if (e.target.id === "aiclean-modal") aiCloseModal(); });
$("aiclean-modal-rerun")?.addEventListener("click", aiRerun);
aiStatusChip();
hydrateFragments();

// ================= TaskHub：任务（Issue）/ 执行日志 =================
// 数据来自本机 TaskHub 引擎(经 svc-dashboard 后端 /api/th/* 转发)；界面完全复用
// 仪表盘的样式与组件，任务只是"活动"里的一个小 tab。


async function thGet(path) {
  try {
    const r = await fetch(path, { cache: "no-store" });
    return await r.json();
  } catch (e) {
    return { ok: false, msg: String(e) };
  }
}

function thAgo(iso) {
  if (!iso) return "—";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!isFinite(s)) return "—";
  if (s < 60) return `刚刚`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

function thStateLabel(state) {
  const map = { queued: `排队`, starting: `启动中`, running: `运行中`, waiting_user: `运行中`,
                succeeded: `完成`, failed: `失败`, cancelled: `已停止`, lost: `已丢失` };
  return map[state] || state || "—";
}

function thHostChip(run) {
  if (!run) return "";
  const hosts = (TH.hosts && TH.hosts.hosts) || [];
  const h = hosts.find(x => x.id === (run.host || "")) || {};
  const on = h.online !== false;
  return `<span class="chip th-chip th-host ${on ? "th-on" : "th-off"}" title="${on ? escHtml(t("th_online")) : escHtml(t("th_offline"))}">
    ${icon("host", 12)}${escHtml(h.label || run.host || t("th_local"))}</span>`;
}

function thStateChip(run) {
  if (!run) return "";
  return `<span class="chip th-chip th-st th-${escHtml(run.state || "")}">${escHtml(thStateLabel(run.state))}</span>`;
}

function tmuxSetTab() { thRenderTasks(); }

function tmuxInitSubnav() {
  const bar = $("tmux-subnav");
  if (bar && !bar.dataset.wired) {
    bar.dataset.wired = "1";
    bar.addEventListener("click", ev => {
      const btn = ev.target.closest(".page-subnav-btn");
      if (!btn || !btn.dataset.ttab) return;
      const tab = btn.dataset.ttab;
      bar.querySelectorAll(".page-subnav-btn").forEach(b => b.classList.toggle("active", b === btn));
      const vTasks = $("tmux-view-tasks");
      const vSessions = $("tmux-view-sessions");
      if (tab === "tasks") {
        if (vTasks) { vTasks.hidden = false; vTasks.style.display = ""; }
        if (vSessions) { vSessions.hidden = true; vSessions.style.display = "none"; }
        thRenderTasks();
      } else {
        if (vTasks) { vTasks.hidden = true; vTasks.style.display = "none"; }
        if (vSessions) { vSessions.hidden = false; vSessions.style.display = ""; }
        if (typeof renderTmuxPage === "function") renderTmuxPage();
      }
    });
  }

  // 绑定全量刷新按钮
  const btnRefresh = $("btn-th-refresh-all");
  if (btnRefresh && !btnRefresh.dataset.wired) {
    btnRefresh.dataset.wired = "1";
    btnRefresh.addEventListener("click", () => {
      const vTasks = $("tmux-view-tasks");
      if (vTasks && !vTasks.hidden) {
        TH.health = null;
        thRenderTasks();
      } else if (typeof renderTmuxPage === "function") {
        renderTmuxPage();
      }
    });
  }

  thRenderTasks();
  thStartWatcher();
  thUpdateTmuxBadge();
}

async function thUpdateTmuxBadge() {
  const b = $("n-ttab-sessions");
  if (!b) return;
  const d = BOOT.static ? BOOT.tmuxData : await thGet("/api/tmux").catch(() => null);
  if (d && d.sessions) {
    b.textContent = String(d.sessions.length);
  }
}

/* GitHub 没有 webhook 到内网，所以列表靠轮询保持新鲜：
   45s 一次 gh issue list，只有数量/状态/run 发生变化才重绘，避免打扰正在看的详情。 */
function thStartWatcher() {
  if (TH.watch || BOOT.static) return;
  TH.watch = setInterval(async () => {
    if (document.hidden || TH.busy) return;
    const pane = $("tmux-view-tasks");
    if (!pane || pane.offsetParent === null) return;
    TH.busy = true;
    try {
      await thRenderTasks(true);
    } finally { TH.busy = false; }
  }, 45000);
}

function thEnsureBase() {
  return Promise.all([
    TH.hosts ? Promise.resolve(TH.hosts) : thGet("/api/th/hosts").then(d => (TH.hosts = d)),
    TH.health ? Promise.resolve(TH.health) : thGet("/api/th/health").then(d => (TH.health = d)),
  ]);
}

/* 桌面左右两列各自滚动：容器高度 = 视口 - 面板顶部，窗口尺寸变化时重算 */
function thFitSplit() {
  const split = document.querySelector("#tmux-panel .th-split");
  if (!split) return;
  if (!window.matchMedia("(min-width: 701px)").matches) {
    split.style.removeProperty("--th-split-h");
    return;
  }
  let top = 0, el = split;
  while (el) { top += el.offsetTop; el = el.offsetParent; }
  const apply = extra => split.style.setProperty(
    "--th-split-h", Math.max(320, Math.round(window.innerHeight - top - 18 - extra)) + "px");
  apply(0);
  requestAnimationFrame(() => {
    const over = document.scrollingElement.scrollHeight - window.innerHeight;
    if (over > 0) apply(over);
  });
}
window.addEventListener("resize", () => {
  clearTimeout(TH.fitT);
  TH.fitT = setTimeout(thFitSplit, 120);
});

const TH_ACTIVE = new Set(["queued", "starting", "running", "waiting_user"]);
const TH_DISPATCH_KEY = "svc-th-dispatch";   // 上次派发选的执行者 / 机器
const TH_STAGE_ORDER = ["analyze", "plan", "implement", "test", "commit", "pr", "done"];

function thHostName(run) {
  if (!run) return "";
  const hosts = (TH.hosts && TH.hosts.hosts) || [];
  const h = hosts.find(x => x.id === run.host) || {};
  return h.label || run.host || t("th_local");
}

function thCardMeta(parts) {
  return `<div class="th-meta">${parts.filter(Boolean).map(x => `<span>${x}</span>`).join('<i class="th-dot"></i>')}</div>`;
}

function thPercent(run) {
  if (!run) return 0;
  if (typeof run.progress === "number" && run.progress > 0) return Math.min(100, run.progress);
  const idx = TH_STAGE_ORDER.indexOf(run.stage || "");
  return idx < 0 ? 0 : Math.round(((idx + 1) / TH_STAGE_ORDER.length) * 100);
}

function thFormatDuration(sec) {
  if (!sec || sec < 0) return "";
  const s = Math.round(sec);
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem ? `${m}分${rem}秒` : `${m}分钟`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return `${h}小时${rm}分`;
}

// chezmoi Issues replaces TaskHub dispatch in the task pane.
async function thRenderTasks(silent = false) {
  if (!$('th-tasks') || CI.busy) return;
  CI.busy = true;
  if (TH.timer) { clearInterval(TH.timer); TH.timer = null; }
  try {
    const data = BOOT.static ? (await loadStaticGithubSnapshot()).chezmoiIssues || BOOT.chezmoiIssues : await thGet('/api/chezmoi/issues');
    if (data?.ok) CI.data = data;
    else CI.data = CI.data ? {...CI.data, stale:true} : data;
  } catch(e) { CI.data = CI.data ? {...CI.data, stale:true} : {ok:false}; }
  finally { CI.busy = false; }
  const signature = JSON.stringify(CI.data);
  if (silent && signature === CI.signature) return;
  CI.signature = signature;
  ciRenderList();
}
function ciIssueKey(issue, index) { return BOOT.static || CI.data?.publicSnapshot ? index : issue.number; }
function ciItems() {
  return (CI.data?.items || []).map((i,index)=>({...i, key:ciIssueKey(i,index)}));
}
function ciFiltered() {
  return ciItems().filter(i=>(CI.state==='ALL' || i.state===CI.state) && (CI.data?.publicSnapshot || !CI.label || i.labels?.includes(CI.label)))
    .sort((a,b)=>CI.sort==='comments' ? (b.comments?.length||0)-(a.comments?.length||0) : String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')));
}
function ciRenderList() {
  const box=$('th-tasks'); if(!box)return;
  $('tmux-panel')?.classList.add('ci-mode');
  const data=CI.data || {}, publicOnly=BOOT.static || !!data.publicSnapshot, items=ciItems(), filtered=ciFiltered();
  const badge = $('n-ttab-tasks');
  if (BOOT.static && data.error === 'private_repository_unavailable') {
    if (badge) badge.textContent = '';
    CI.selected = null;
    $('th-detail')?.replaceChildren();
    box.innerHTML = `<p class="gempty">${escHtml(t('ci_private_tasks'))}</p>`;
    ciLayout();
    return;
  }
  if (badge) badge.textContent = items.filter(i=>i.state==='OPEN').length;
  box.innerHTML=`<div class="ci-toolbar"><div class="filters">${['OPEN','CLOSED','ALL'].map(s=>`<button type="button" class="chip ${CI.state===s?'active':''}" data-ci-state="${s}">${escHtml(t('ci_'+s.toLowerCase()))} ${items.filter(i=>s==='ALL'||i.state===s).length}</button>`).join('')}</div>
    ${publicOnly?'':`<details class="ci-label-filter"><summary>${escHtml(t('ci_labels'))}${CI.label?' · '+escHtml(CI.label):''}</summary><div class="filters"><button type="button" class="chip" data-ci-label="">${escHtml(t('ci_all'))}</button>${[...new Set(items.flatMap(i=>i.labels||[]))].sort().map(l=>`<button type="button" class="chip ${CI.label===l?'active':''}" data-ci-label="${escAttr(l)}">${escHtml(l)}</button>`).join('')}</div></details>`}
    ${data.ok ? `<p class="page-hint">${data.stale?'⚠ ':''}${data.updated_at?escHtml(new Date(data.updated_at*1000).toLocaleString(LOCALE_TAG)):''}${data.stale?' · '+escHtml(t('ci_stale')):''}</p>` : ''}</div>
    ${filtered.length?filtered.map(i=>`<button type="button" class="th-card th-row ci-row ${CI.selected===i.key?'selected':''}" data-ci-open="${i.key}"><div class="ci-meta"><span class="ci-status ${i.state==='CLOSED'?'closed':''}">${icon(i.state==='CLOSED'?'ok':'dot',12)} ${escHtml(t('ci_'+i.state.toLowerCase()))}</span>${publicOnly?'':`<span>#${i.number}</span><time>${escHtml(new Date(i.updatedAt).toLocaleDateString(LOCALE_TAG))}</time>`}</div><div class="th-title">${escHtml(i.title)}</div>${!publicOnly?`<div class="ci-row-foot"><span>${escHtml((i.labels||[]).join(' · '))}</span><span>${icon('doc',11)} ${i.comments?.length||0}</span></div>`:`<div class="th-excerpt">${escHtml(i.excerpt||'')}</div>`}</button>`).join(''):`<div class="gempty">${escHtml(t(data.ok?'ci_empty':'ci_failed'))}</div>`}`;
  box.querySelectorAll('[data-ci-state]').forEach(b=>b.addEventListener('click',()=>{CI.state=b.dataset.ciState;CI.selected=null;ciRenderList();}));
  box.querySelectorAll('[data-ci-label]').forEach(b=>b.addEventListener('click',()=>{CI.label=b.dataset.ciLabel;CI.selected=null;ciRenderList();}));
  box.querySelectorAll('[data-ci-open]').forEach(b=>b.addEventListener('click',()=>{CI.selected=Number(b.dataset.ciOpen);CI.detailTab="body";ciRenderDetail();ciLayout();ciSetDetailTab("body");}));
  if (!filtered.some(i=>i.key===CI.selected)) CI.selected=null;
  if (CI.selected===null && matchMedia('(min-width:701px)').matches && filtered.length) CI.selected=filtered[0].key;
  ciRenderDetail();ciLayout();thFitSplit();
}
function ciLayout() {
  const mobile=matchMedia('(max-width:700px)').matches;
  const list=$('th-tasks'),detail=$('th-detail');
  if(list)list.hidden=mobile && CI.selected!==null;
  if(detail)detail.hidden=mobile && CI.selected===null;
  document.querySelectorAll('[data-ci-open]').forEach(b=>b.classList.toggle('selected',Number(b.dataset.ciOpen)===CI.selected));
}
window.addEventListener('resize',()=>{if(CI.data)ciLayout();});
function ciSafeUrl(url) { return /^https:\/\/github\.com\//.test(url||'') ? escAttr(url) : '#'; }
function ciInline(text) {
  return escHtml(text).replace(/`([^`]+)`/g,'<code>$1</code>').replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,'<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}
function ciMarkdown(text) {
  let code=false;const html=[];
  for(const line of String(text||'').split('\n')) {
    if(/^\s*```/.test(line)){html.push(code?'</code></pre>':'<pre><code>');code=!code;continue;}
    if(code){html.push(escHtml(line)+'\n');continue;}
    const task=line.match(/^\s*[-*] \[([ xX])\] (.*)/);
    if(task){html.push(`<div class="ci-check"><input type="checkbox" disabled ${task[1].trim()?'checked':''}> <span>${ciInline(task[2])}</span></div>`);continue;}
    const heading=line.match(/^(#{1,6}) (.*)/);
    if(heading){html.push(`<h3 class="title-with-icon">${icon('doc', 14)} <span>${ciInline(heading[2])}</span></h3>`);continue;}
    html.push(line?`<div class="ci-line">${ciInline(line)}</div>`:'<br>');
  }
  if(code)html.push('</code></pre>');return html.join('');
}
function ciRenderDetail() {
  const detail=$('th-detail');if(!detail)return;
  const i=ciItems().find(i=>i.key===CI.selected);
  if(!i){detail.innerHTML=`<div class="gempty">${escHtml(t('ci_select'))}</div>`;return;}
  const back=`<button type="button" class="th-btn ci-back" id="ci-back">${icon('back',13)} ${escHtml(t('ci_back'))}</button>`;
  if(BOOT.static || CI.data?.publicSnapshot){detail.innerHTML=`${back}<h2 class="title-with-icon">${icon('ok', 16)} <span>${escHtml(i.title)}</span></h2><p>${escHtml(i.excerpt||'')}</p><div class="gempty">${escHtml(t('ci_public'))}</div>`;}
  else {
    const comments=i.comments||[];
    detail.innerHTML=`${back}<header class="th-head"><div class="ci-meta"><span class="ci-status ${i.state==='CLOSED'?'closed':''}">${escHtml(t('ci_'+i.state.toLowerCase()))}</span><span>#${i.number} · ${escHtml(i.author?.login||'')}</span><a href="${ciSafeUrl(i.url)}" target="_blank" rel="noopener">GitHub ↗</a></div><h2 class="title-with-icon">${icon('ok', 16)} <span>${escHtml(i.title)}</span></h2><div class="ci-tags">${(i.labels||[]).map(l=>`<span class="chip">${escHtml(l)}</span>`).join('')}</div><p class="page-hint">${escHtml(t('ci_assignees'))}: ${escHtml((i.assignees||[]).join(', ')||'—')}${i.milestone?' · '+escHtml(i.milestone.title):''} · ${escHtml(new Date(i.updatedAt).toLocaleString(LOCALE_TAG))}${i.stateReason?' · '+escHtml(i.stateReason):''}</p><nav class="ci-detail-nav"><button type="button" class="th-btn" data-ci-jump="ci-body">${escHtml(t('ci_body'))}</button><button type="button" class="th-btn" data-ci-jump="ci-comments">${escHtml(t('ci_comments'))} (${comments.length})</button></nav></header>
    <section class="th-sec" id="ci-body"><h3 class="title-with-icon">${icon('doc', 15)} ${escHtml(t('ci_body'))}</h3><div class="th-prose ci-prose">${ciMarkdown(i.body||'—')}</div></section>
    <section class="th-sec" id="ci-comments"><h3 class="title-with-icon">${icon('chat', 15)} ${escHtml(t('ci_comments'))} (${comments.length})</h3>${comments.length?comments.map(c=>`<article class="ci-comment"><div class="ci-meta"><b>${escHtml(c.author?.login||'ghost')}</b><a href="${ciSafeUrl(c.url)}" target="_blank" rel="noopener">${escHtml(new Date(c.createdAt).toLocaleString(LOCALE_TAG))}</a></div><div class="th-prose ci-prose">${ciMarkdown(c.body)}</div></article>`).join(''):`<div class="gempty">${escHtml(t('ci_no_comments'))}</div>`}<a class="th-btn" href="${ciSafeUrl(i.url)}" target="_blank" rel="noopener">${escHtml(t('ci_github'))} ↗</a></section>`;
  }
  detail.querySelectorAll('[data-ci-jump]').forEach(b=>b.addEventListener('click',()=>ciSetDetailTab(b.dataset.ciJump === 'ci-comments' ? 'comments' : 'body')));
  ciSetDetailTab(CI.detailTab, false);
  $('ci-back')?.addEventListener('click',()=>{CI.selected=null;ciLayout();});
}

function ciSetDetailTab(tab, scroll = true) {
  CI.detailTab=tab;
  for(const name of ['body','comments']) {
    const section=$('ci-'+name);
    if(section){section.hidden=name!==tab;section.style.display=name===tab?'':'none';}
  }
  document.querySelectorAll('[data-ci-jump]').forEach(b=>b.classList.toggle('active',b.dataset.ciJump==='ci-'+tab));
  if(isMobile() && page===1) {
    requestAnimationFrame(()=>{
      applyPagesX(false);
      if(scroll){const main=document.querySelector('main'),head=$('th-detail');if(main && head)main.scrollTop+=head.getBoundingClientRect().top-main.getBoundingClientRect().top-12;}
    });
  } else if(scroll) {
    const column=document.querySelector('.th-col-detail');if(column)column.scrollTop=0;
  }
}

// One service subview stays selected across refreshes and viewport changes.
function syncSvcView() {
  const bar = $("svc-subnav");
  bar?.querySelectorAll("[data-sv]").forEach(b => {
    const active = b.dataset.sv === svcView.tab;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  });
  const toolbar = $("filters");
  if (toolbar) { toolbar.hidden = svcView.tab !== "svc"; toolbar.style.display = toolbar.hidden ? "none" : ""; }
  const modes = $("svc-manage-tools");
  if (modes) modes.hidden = svcView.tab !== "manage";
  document.querySelectorAll("[data-svc-sort]").forEach(b=>b.classList.toggle("active",b.dataset.svcSort === svcView.sort));
}
function systemLogPriorityName(priority) {
  return ["syslog_emergency","syslog_alert","syslog_critical","syslog_error","syslog_warning","syslog_notice","syslog_info","syslog_debug"][priority] || "syslog_info";
}
async function loadSystemLog() {
  const body = $("logbody");
  if (!body || BOOT.static || svcView.systemLogBusy) return;
  svcView.systemLogBusy = true;
  try {
    const priority = $("syslog-priority")?.value || "";
    const data = await tlGet(`/api/system-log?lines=200${priority ? `&priority=${encodeURIComponent(priority)}` : ""}`);
    if (!data?.ok) throw new Error(data?.msg || "journalctl failed");
    if (!data.entries?.length) { body.innerHTML = `<div class="gempty">${t("syslog_empty")}</div>`; return; }
    body.innerHTML = `<div class="syslog-list">${data.entries.map(e => {
      const n = Math.max(0, Math.min(7, Number(e.priority) || 0));
      const when = e.ts ? new Date(e.ts * 1000).toLocaleString(LOCALE_TAG) : "—";
      return `<article class="syslog-row p${n}"><div class="syslog-meta"><time>${escHtml(when)}</time><span class="syslog-priority p${n}">${escHtml(t(systemLogPriorityName(n)))}</span><span class="syslog-unit">${escHtml(e.unit || "system")}</span></div><pre>${escHtml(e.message || "")}</pre></article>`;
    }).join("")}</div>`;
  } catch (error) {
    body.innerHTML = error.code === "login_required" ? authReadNotice() : `<div class="gempty">${escHtml(t("syslog_unavailable", { msg: error.message || error }))}</div>`;
  } finally { svcView.systemLogBusy = false; }
}
function initSystemLogPage() {
  const lp = $("logpage");
  if (lp) { lp.hidden = false; lp.style.display = ""; }
  const body = $("logbody");
  if (BOOT.static) {
    if (body && !body.dataset.staticNotice) { body.innerHTML = `<div class="gempty">${t("syslog_static")}</div>`; body.dataset.staticNotice = "1"; }
    return;
  }
  const priority = $("syslog-priority"), refresh = $("syslog-refresh");
  if (priority && !priority.dataset.wired) { priority.dataset.wired = "1"; svcSelect(priority); priority.addEventListener("change", loadSystemLog); }
  if (refresh && !refresh.dataset.wired) { refresh.dataset.wired = "1"; refresh.addEventListener("click", loadSystemLog); }
  loadSystemLog();
  if (!svcView.systemLogTimer) svcView.systemLogTimer = setInterval(() => { if (svcView.tab === "logs" && !$("logpage")?.hidden && !document.hidden) loadSystemLog(); }, 15000);
}
function loadSvcSubview() {
  if (svcView.tab !== "logs" && svcView.systemLogTimer) { clearInterval(svcView.systemLogTimer); svcView.systemLogTimer = null; }
  if (svcView.tab === "cron") cronLoad();
  if (svcView.tab === "logs") initSystemLogPage();
}
function selectSvcView(want) {
  svcView.tab = want === "watchdog" ? "manage" : want;
  if (want === "network") filter = "tailscale";
  else if (["manage", "watchdog"].includes(want)) filter = want;
  else if (!["user","web","docker","system","paused","all"].includes(filter)) filter = "user";
  applyFilter(); loadSvcSubview(); saveDashboardRoute('svc');
}
function initSvcSubnav() {
  const bar = $("svc-subnav");
  if (!bar || bar.dataset.wired) return;
  bar.dataset.wired = "1";
  bar.addEventListener("click",e=>{const b=e.target.closest("[data-sv]");if(b)selectSvcView(b.dataset.sv);});
  $("svc-manage-tools")?.addEventListener("click",e=>{const b=e.target.closest("[data-svc-mode]");if(b)selectSvcView(b.dataset.svcMode);});
  $("svc-refresh")?.addEventListener("click",()=>load(false));
  document.querySelectorAll("[data-svc-sort]").forEach(b=>b.addEventListener("click",()=>{svcView.sort=b.dataset.svcSort;applyFilter();}));
  syncSvcView();
}
document.addEventListener("DOMContentLoaded", initSvcSubnav);
setTimeout(initSvcSubnav, 800);

// Authored upstream PRs: all filters operate on the collector snapshot.
function prState() {
  return prState.value || (prState.value = { tab: 'feed', category: 'open', repo: '', query: '', data: null, busy: false });
}
function mountActivityTasks() {
  const host=$('activity-tasks'),panel=$('tmux-panel');
  if(host && panel && panel.parentElement!==host){panel.classList.remove('cat-off');host.appendChild(panel);}
}
function syncActivityTabs() {
  mountActivityTasks();
  const tab=prState().tab;
  document.querySelectorAll('#activity-subnav [data-acttab]').forEach(b=>{const active=b.dataset.acttab===tab;b.classList.toggle('active',active);b.setAttribute('aria-selected',String(active));});
  if($('pr-panel'))$('pr-panel').hidden=tab!=='prs';
  if($('activity-tasks'))$('activity-tasks').hidden=tab!=='tasks';
  if($('act-filters'))$('act-filters').hidden=tab!=='feed';
  if($('activity-body'))$('activity-body').hidden=tab!=='feed';
  const freshness = $('act-github-fresh');
  if (freshness) freshness.parentElement.hidden = tab !== 'feed';
}
function openActivityTasks() {
  prState().tab='tasks';
  if(isMobile()){setPage(1);renderActivityPage();}else setCat('activity');

}
function bindActivityTabs() {
  syncActivityTabs();
  const nav=$('activity-subnav');if(!nav || nav.dataset.bound)return;
  nav.dataset.bound='1';
  nav.addEventListener('click',e=>{
    const b=e.target.closest('[data-acttab]');if(!b)return;
    prState().tab=b.dataset.acttab;
    saveDashboardRoute('activity');
    renderActivityPage();
    schedulePublicGithub();
  });
}
function openPrNudge() {
  let dialog = $('pr-nudge-dialog');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'pr-nudge-dialog';
    dialog.setAttribute('aria-labelledby', 'pr-nudge-title');
    dialog.innerHTML = `<form method="dialog"><button class="btn" aria-label="${escAttr(t('pr_nudge_close'))}">×</button></form>
      <h3 id="pr-nudge-title" class="title-with-icon">${icon('bolt', 15)} ${escHtml(t('pr_nudge'))}</h3><p>${escHtml(t('pr_nudge_prompt'))}</p>
      <label><input id="pr-nudge-notify" type="checkbox" checked> ${escHtml(t('pr_nudge_notify'))}</label>
      <p id="pr-nudge-status" role="status"></p><div id="pr-nudge-result" hidden></div>
      <button class="btn pr-primary" id="pr-nudge-start" type="button">${escHtml(t('pr_nudge_start'))}</button>`;
    document.body.append(dialog);
  }
  if (dialog.open) return;
  dialog.showModal();
  const run = $('pr-nudge-start'), status = $('pr-nudge-status'), result = $('pr-nudge-result'), notify = $('pr-nudge-notify');
  const generation = (dialog.generation || 0) + 1;
  dialog.generation = generation;
  let needsLogin = false, tracking = false, statusRetries = 0, submitted = false, dismissOnAccept = false;
  status.textContent = t('st_loading');
  const current = () => dialog.generation === generation && (dialog.open || submitted);
  const announce = text => {
    status.textContent = text;
    const inline = $('pr-nudge-progress');
    if (inline && submitted) { inline.hidden = !text; inline.textContent = text; }
  };
  async function check(start = false) {
    if (!current()) return;
    run.disabled = true;
    let busy = false;
    try {
      const url = '/api/pullrequests/nudge?lang=' + encodeURIComponent(LANG);
      if (start && needsLogin) {
        await requestAuth('login');
        needsLogin = false;
        if (dialog.open && dialog.generation === generation) status.textContent = t('pr_nudge_signed_in');
        return;
      }
      if (start) {
        submitted = dismissOnAccept = true;
        announce(t('pr_nudge_running'));
        result.hidden = true;
      }
      let response, data;
      try {
        response = await fetch(url, withSessionOptions({cache:'no-store', signal:AbortSignal.timeout(12000), ...(start ? {
          method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({notify:notify.checked})
        } : {})}));
        if (response.status === 401) throw new Error('login_required');
        if (response.status === 403) throw new Error('origin_rejected');
        data = await response.json();
      } catch (e) {
        if (['login_required','origin_rejected'].includes(e.message)) throw e;
        throw new Error('pr_nudge_connection');
      }
      if (!current()) return;
      if (response.status >= 500 && !data?.code) throw new Error('pr_nudge_connection');
      if (!response.ok || data?.ok === false) throw new Error(data?.code || 'pr_nudge_failed');
      if (!['idle','running','notifying','done','failed','empty'].includes(data?.state)) throw new Error('pr_nudge_connection');
      if (tracking && data.state === 'idle') {
        tracking = false;
        throw new Error('pr_nudge_connection');
      }
      statusRetries = 0;
      needsLogin = false;
      const delivery = ['sent','failed','unconfigured'].includes(data.notification) ? t(data.notification === 'sent' ? 'pr_nudge_sent' : `pr_nudge_notify_${data.notification}`) : '';
      busy = tracking = ['running','notifying'].includes(data.state);
      if (busy) submitted = true;
      announce(data.state === 'done' ? [t('pr_nudge_done', {n:data.count}), delivery].filter(Boolean).join(' · ') : data.state === 'idle' ? '' : t(`pr_nudge_${data.state}`));
      result.hidden = !data.report;
      if (!result.hidden) result.textContent = data.report;
      if (dismissOnAccept && (busy || data.state === 'done') && dialog.open) dialog.close();
      dismissOnAccept = false;
      if (busy) setTimeout(() => check(), 2000);
    } catch (e) {
      if (!current()) return;
      if (!needsLogin && e.message === 'pr_nudge_connection' && statusRetries++ < 4) {
        if (start) tracking = true;
        busy = true;
        announce(t('pr_nudge_reconnecting'));
        // A lost POST response does not mean the job failed. Only retry the read.
        setTimeout(() => check(), 2000);
        return;
      }
      dismissOnAccept = false;
      needsLogin = ['login_required','origin_rejected'].includes(e.message) || needsLogin;
      announce(t(needsLogin ? (e.message === 'login_required' ? 'auth_required' : 'auth_unavailable') : ['pr_nudge_stale','pr_nudge_limit','pr_nudge_connection'].includes(e.message) ? e.message : 'pr_nudge_failed'));
    } finally {
      if (dialog.generation === generation) {
        run.disabled = busy;
        run.textContent = t(needsLogin ? 'btn_login' : 'pr_nudge_start');
      }
    }
  }
  result.hidden = true;
  run.onclick = () => { statusRetries = 0; check(true); };
  check();
}
async function loadPullRequests() {
  const state = prState(), panel = $('pr-panel');
  if (!panel || state.busy) return;
  if (BOOT.static) return renderPublicPullRequests();
  state.busy = true;
  if (!state.data) panel.innerHTML = `<div class="gempty">${escHtml(t('a_loading'))}</div>`;
  try {
    state.data = await tlGet('/api/pullrequests');
  } catch (e) { state.data = state.data ? {...state.data, stale:true} : {ok:false}; }
  finally { state.busy = false; }
  mountPullRequests(panel, state);
  updatePullRequests();
}
function mountPullRequests(panel, state) {
  panel.innerHTML = `<div class="pr-desk-head"><div><h3 class="title-with-icon">${icon('pull_request', 15)} ${escHtml(t('pr_title'))}</h3><p class="page-hint" id="pr-fresh"></p></div>
    <div class="pr-desk-actions"><button class="btn" id="pr-refresh" type="button">${escHtml(t('refresh'))}</button>${BOOT.static ? '' : `<button class="btn pr-primary" id="pr-nudge" type="button">${escHtml(t('pr_nudge'))}</button>`}</div></div>
    ${BOOT.static ? '' : '<p id="pr-nudge-progress" class="page-hint" role="status" hidden></p>'}
    <div id="pr-summary" class="pr-summary"></div>
    <div class="page-tools pr-tools"><select id="pr-repo" aria-label="${escAttr(t('pr_repo'))}"></select>
    </div><div class="pr-filters" id="pr-filters"></div><div id="pr-list"></div>`;
  svcSelect($('pr-repo'));
  $('pr-repo').addEventListener('change', e=>{state.repo=e.target.value;renderPullRequests();});
  $('pr-refresh')?.addEventListener('click', BOOT.static ? () => schedulePublicGithub(true) : loadPullRequests);
  $('pr-nudge')?.addEventListener('click', openPrNudge);
  for (const id of ['pr-summary', 'pr-filters']) $(id).addEventListener('click', e => {
    const button = e.target.closest('[data-prcat]');
    if (!button) return;
    state.category = button.dataset.prcat;
    renderPullRequests();
    $(id).querySelector(`[data-prcat="${state.category}"]`)?.focus({preventScroll:true});
  });
}
function updatePullRequests() {
  const { data, repo } = prState();
  const select = $('pr-repo');
  const repos = new Set((data?.items || []).map(p => p.repo));
  if (repo) repos.add(repo);
  select.replaceChildren(new Option(t('pr_repo'), ''), ...[...repos].sort().map(r => new Option(r, r)));
  select.value = repo;
  svcSelectSync(select);
  renderPullRequests();
}
function renderPullRequests() {
  const state=prState(), d=state.data || {}, list=$('pr-list');
  if (!list) return;
  const items=(d.items || []).filter(p=>!state.repo || p.repo===state.repo);
  const matches=(p,c)=> c==='all' || (c==='open' ? !['merged','closed'].includes(p.category) : p.category===c);
  const filterButton = (c, style) => `<button type="button" class="${style}" data-prcat="${c}" aria-pressed="${state.category === c}"><span>${escHtml(t('pr_'+c))}</span><b>${items.filter(p=>matches(p,c)).length.toLocaleString(LANG)}</b></button>`;
  $('pr-summary').innerHTML = d.ok ? ['open','action','review','merged'].map(c=>filterButton(c,'pr-stat')).join('') : '';
  $('pr-filters').innerHTML = d.ok ? ['all','ready','draft','closed'].map(c=>filterButton(c,'pr-filter')).join('') : '';
  if (!BOOT.static) $('pr-fresh').textContent= !d.ok ? '' : `${d.stale || d.error ? '⚠ '+t('pr_stale')+' · ' : ''}${d.updated_at ? new Date(d.updated_at*1000).toLocaleString() : ''}${d.truncated ? ' · '+t('pr_truncated') : ''}`;
  if(!d.ok){list.innerHTML=`<div class="gempty">${escHtml(t('pr_unavailable'))}</div>`;return;}
  const visible=items.filter(p=>matches(p,state.category));
  const groups=['action','review','ready','draft','merged','closed'];
  list.innerHTML=groups.map(c=>{
    const prs=visible.filter(p=>p.category===c);
    if(!prs.length)return '';
    return `<section class="pr-group" data-pr-tone="${c}"><h4>${icon(({action:'warn', review:'chat', ready:'check', draft:'file', merged:'branch', closed:'close'})[c], 14)} ${escHtml(t('pr_'+c))}<span>${prs.length}</span></h4>${prs.map(p=>{
      const review=p.reviewDecision==='APPROVED'?'pr_approved':p.reviewDecision==='CHANGES_REQUESTED'?'pr_changes':'pr_review';
      const ci=p.ci==='SUCCESS'?'pr_ci_ok':p.ci==='FAILURE'||p.ci==='ERROR'?'pr_ci_fail':p.ci?'pr_ci_wait':'pr_ci_none';
      const url=/^https:\/\/github\.com\//.test(p.url||'')?p.url:'#';
      const updated = new Date(p.updatedAt);
      return `<article class="pr-card"><div class="pr-meta"><span>${escHtml(p.repo)} <b>#${Number(p.number)}</b></span><time>${Number.isFinite(updated.getTime()) ? escHtml(updated.toLocaleDateString(LANG)) : '—'}</time></div><a class="pr-title" href="${escAttr(url)}" target="_blank" rel="noopener">${escHtml(p.title)} <span aria-hidden="true">↗</span></a><div class="pr-signals">${!['merged','closed'].includes(c) ? `<span>${escHtml(t(review))}</span><span class="${ci==='pr_ci_fail'?'pr-danger':ci==='pr_ci_ok'?'pr-success':''}">${escHtml(t(ci))}</span>${p.mergeable==='CONFLICTING'?`<span class="pr-danger">${escHtml(t('pr_conflict'))}</span>`:''}` : ''}<span class="pr-diff"><b>+${Number(p.additions)||0}</b> <em>−${Number(p.deletions)||0}</em></span>${Number(p.comments)>0 ? `<span>${Number(p.comments)} ${escHtml(t('pr_comments'))}</span>` : ''}</div></article>`;
    }).join('')}</section>`;
  }).join('') || `<div class="gempty">${escHtml(t('pr_empty'))}</div>`;
}

async function refreshGithubHeatmap(force = false) {
  if (BOOT.static) return;
  refreshHomePr(force);
  const host=$("hp-github-chart");if(!host || githubHeatmapBusy || (!force && Date.now()-githubHeatmapAt<60000))return;
  githubHeatmapBusy=true;
  try {
    const d=await tlGet('/api/github/contributions');
    githubHeatmapAt=Date.now();
    if(!d?.ok){if(!host.children.length)host.innerHTML=`<div class="gempty">${escHtml(t('a_loading'))}</div>`;if (!githubHeatmapData?.ok) githubHeatmapData = null; renderHomeRepoRanks(); return;}
    githubHeatmapData=d;
    renderHomeRepoRanks();
    renderGithubHeatmap();
    renderMonthCalendar();
  } catch(e){console.warn('GitHub calendar unavailable');}finally{githubHeatmapBusy=false;}
}

function ensureGithubDayTooltip() {
  if (!githubDayTooltip) {
    githubDayTooltip = document.createElement("div");
    githubDayTooltip.className = "gh-day-tooltip";
    githubDayTooltip.id = "gh-tip";
    githubDayTooltip.setAttribute("role", "tooltip");
    githubDayTooltip.hidden = true;
    document.body.appendChild(githubDayTooltip);
  }
  return githubDayTooltip;
}
function githubDayProjects(date) {
  return [...(githubCommitsByDay.get(date)?.values() || [])];
}
function hideGithubDayTooltip() {
  githubTipAnchor = null;
  githubTipPinned = false;
  if (githubDayTooltip) githubDayTooltip.hidden = true;
}
function positionGithubDayTooltip() {
  const tip = githubDayTooltip, cell = githubTipAnchor;
  if (!tip || tip.hidden || !cell) return;
  const rect = cell.getBoundingClientRect();
  const chart = cell.closest(".gh-scroll")?.getBoundingClientRect();
  const scrollport = cell.closest("main");
  const clip = scrollport && getComputedStyle(scrollport).overflowY !== "visible" ? scrollport.getBoundingClientRect() : null;
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
  const right = left + (viewport?.width ?? document.documentElement.clientWidth);
  const bottom = top + (viewport?.height ?? innerHeight);
  if (!cell.isConnected || !rect.width || rect.bottom <= Math.max(top, clip?.top ?? top) ||
      rect.top >= Math.min(bottom, clip?.bottom ?? bottom) ||
      rect.right <= Math.max(left, chart?.left ?? left) || rect.left >= Math.min(right, chart?.right ?? right)) {
    hideGithubDayTooltip();
    return;
  }
  tip.style.width = `${Math.min(320, right - left - 24)}px`;
  const fullHeight = tip.scrollHeight + tip.offsetHeight - tip.clientHeight;
  const aboveSpace = rect.top - top - 20, belowSpace = bottom - rect.bottom - 20;
  const above = fullHeight <= aboveSpace || (fullHeight > belowSpace && aboveSpace > belowSpace);
  tip.style.maxHeight = `${Math.max(0, above ? aboveSpace : belowSpace)}px`;
  const {width, height} = tip.getBoundingClientRect();
  tip.style.left = `${Math.max(left + 12, Math.min(right - width - 12, rect.left + (rect.width - width) / 2))}px`;
  tip.style.top = `${above ? rect.top - height - 8 : rect.bottom + 8}px`;
}
function showGithubDayTooltip(cell) {
  const tip = ensureGithubDayTooltip();
  const date = cell.dataset.ghDate;
  const contributions = cell.dataset.ghCount === "" ? null : Number(cell.dataset.ghCount) || 0;
  const projects = githubDayProjects(date).sort((a, b) => b.commits - a.commits || a.repo.localeCompare(b.repo));
  const publicCommits = projects.reduce((sum, project) => sum + project.commits, 0);
  const dateLabel = new Intl.DateTimeFormat(LANG, {
    weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone: "UTC",
  }).format(new Date(`${date}T12:00:00Z`));
  const loginPrefix = `${githubHeatmapData?.login || PUBLIC_GITHUB_OWNER}/`;
  const projectRows = projects.slice(0, 10).map(project => {
    const label = project.repo.startsWith(loginPrefix) ? project.repo.slice(loginPrefix.length) : project.repo;
    return `<li class="gh-tip-project"><div><b title="${escAttr(project.repo)}">${escHtml(label)}</b><span>${escHtml(t("gh_tip_project_commits", { n: project.commits }))}</span></div>` +
      (project.subject ? `<small>${escHtml(project.subject)}</small>` : "") + `</li>`;
  }).join("");
  const noProjects = projects.length ? "" : `<p class="gh-tip-empty">${escHtml(t(contributions === null ? "gh_tip_no_data" : "gh_tip_no_projects"))}</p>`;
  const updated = Number(githubHeatmapData?.activityUpdatedAt) > 0
    ? t("gh_tip_activity_updated", { time: new Date(githubHeatmapData.activityUpdatedAt * 1000).toLocaleString(LANG) }) : "";
  tip.innerHTML = `<div class="gh-tip-head"><time>${escHtml(dateLabel)}</time><div class="gh-tip-total"><span>${escHtml(t("gh_tip_total"))}</span><b>${contributions?.toLocaleString(LANG) ?? "—"}</b></div>` +
    `<small class="gh-tip-contributions">${escHtml(t("gh_tip_contribution_total", { n: publicCommits.toLocaleString(LANG) }))}</small></div>` +
    `<section class="gh-tip-detail"><h4>${icon('folder', 13)} ${escHtml(t("gh_tip_projects"))}<span>${projects.length}</span></h4>` +
    (projectRows ? `<ul>${projectRows}</ul>` + (projects.length > 10 ? `<p class="gh-tip-omitted">${escHtml(t("gh_tip_omitted", { n: (projects.length - 10).toLocaleString(LANG) }))}</p>` : "") : noProjects) +
    `<p class="gh-tip-note">${escHtml(t("gh_tip_recent_only"))}</p>${updated ? `<small class="gh-tip-updated">${escHtml(updated)}</small>` : ""}</section>`;
  tip.classList.toggle("is-pinned", githubTipPinned);
  tip.hidden = false;
  tip.scrollTop = 0;
  githubTipAnchor = cell;
  positionGithubDayTooltip();
}
function findGithubDayCell(target) {
  return target?.closest?.("#hp-github-chart [data-gh-date], #hp-cal-grid [data-gh-date]");
}
function bindGithubDayTooltip() {
  if (bindGithubDayTooltip.bound) return;
  bindGithubDayTooltip.bound = true;
  const host = document, findCell = findGithubDayCell;
  window.addEventListener("scroll", () => {
    if (!githubTipAnchor || githubTipFrame) return;
    githubTipFrame = requestAnimationFrame(() => {
      githubTipFrame = 0;
      positionGithubDayTooltip();
    });
  }, { capture: true, passive: true });
  window.addEventListener("resize", positionGithubDayTooltip);
  window.visualViewport?.addEventListener("resize", positionGithubDayTooltip);
  window.visualViewport?.addEventListener("scroll", positionGithubDayTooltip);
  const trackPointer = e => {
    if (e.pointerType === "touch") return;
    if (e.type === "pointermove") githubTipPointer = [e.clientX, e.clientY];
    const cell = findCell(e.target);
    if (!cell || cell === githubTipAnchor) return;
    githubTipPinned = false;
    showGithubDayTooltip(cell);
  };
  host.addEventListener("pointerover", trackPointer);
  host.addEventListener("pointermove", trackPointer);
  host.addEventListener("pointerout", e => {
    if (e.pointerType === "touch" || githubTipPinned) return;
    if (findCell(e.target) && !findCell(e.relatedTarget)) hideGithubDayTooltip();
  });
  host.addEventListener("click", e => {
    const cell = findCell(e.target);
    if (!cell) return;
    if (githubTipPinned && cell === githubTipAnchor) { hideGithubDayTooltip(); return; }
    githubTipPinned = true;
    showGithubDayTooltip(cell);
  });
  host.addEventListener("focusin", e => {
    const cell = findCell(e.target);
    if (cell && cell !== githubTipAnchor) { githubTipPinned = false; showGithubDayTooltip(cell); }
  });
  host.addEventListener("focusout", e => {
    if (findCell(e.target) && !findCell(e.relatedTarget) && !githubTipPinned) hideGithubDayTooltip();
  });
  document.documentElement.addEventListener("pointerleave", e => {
    if (e.pointerType === "touch") return;
    githubTipPointer = null;
    if (!githubTipPinned) hideGithubDayTooltip();
  });
  document.addEventListener("pointerdown", e => {
    if (!findCell(e.target) && !githubDayTooltip?.contains(e.target)) hideGithubDayTooltip();
  });
  document.addEventListener("keydown", e => { if (e.key === "Escape") hideGithubDayTooltip(); });
}
function renderGithubHeatmap() {
  const host = $("hp-github-chart"), data = githubHeatmapData;
  if (!host || !data?.ok) return;
  const pinnedDate = host.contains(githubTipAnchor) && githubTipPinned ? githubTipAnchor.dataset.ghDate : null;
  if (host.contains(githubTipAnchor)) hideGithubDayTooltip();
  githubCountByDay = new Map(data.weeks.flatMap(w => (w.contributionDays || []).map(day => [day.date, Number(day.contributionCount) || 0])));
  githubCommitsByDay = new Map();
  for (const item of Array.isArray(data.projectCommits) ? data.projectCommits : []) {
    const date = String(item.date || "");
    const repo = String(item.repo || "");
    const commits = Number(item.commits) || 0;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !repo || commits <= 0) continue;
    let projects = githubCommitsByDay.get(date);
    if (!projects) githubCommitsByDay.set(date, projects = new Map());
    const project = projects.get(repo) || { repo, commits: 0, subject: "" };
    project.commits += commits;
    projects.set(repo, project);
  }
  githubActivityByDay = new Map();
  const login = data.login || PUBLIC_GITHUB_OWNER;
  for (const event of Array.isArray(data.activityEvents) ? data.activityEvents : []) {
    if (!Number.isFinite(Number(event.ts)) || !event.repo) continue;
    const date = new Date(Number(event.ts) * 1000).toISOString().slice(0, 10);
    const repo = String(event.repo).includes("/") ? String(event.repo) : `${login}/${event.repo}`;
    let projects = githubActivityByDay.get(date);
    if (!projects) githubActivityByDay.set(date, projects = new Map());
    const previous = projects.get(repo);
    if (!previous || Number(event.ts) > previous.ts) projects.set(repo, { ts: Number(event.ts), subject: event.subject || "" });
  }
  for (const [date, projects] of githubCommitsByDay) {
    const activity = githubActivityByDay.get(date);
    if (activity) for (const project of projects.values()) project.subject = activity.get(project.repo)?.subject || "";
  }
  const years = Object.keys(data.years || {}).filter(y => /^\d{4}$/.test(y) && data.years[y]?.weeks?.length).sort().reverse();
  if (githubHeatmapYear !== "all" && !years.includes(githubHeatmapYear)) githubHeatmapYear = "all";
  const selected = githubHeatmapYear === "all" ? data : data.years[githubHeatmapYear];
  const yearBar = $("hp-gh-years");
  if (yearBar) yearBar.innerHTML = [...years.map(y => `<button type="button" class="hp-gh-year-pill${githubHeatmapYear === y ? " active" : ""}" data-year="${y}" aria-pressed="${githubHeatmapYear === y}">${y}</button>`),
    `<button type="button" class="hp-gh-year-pill${githubHeatmapYear === "all" ? " active" : ""}" data-year="all" aria-pressed="${githubHeatmapYear === "all"}">${escHtml(t("hp_github_last_year"))}</button>`].join("");
  const levels = ["NONE", "FIRST_QUARTILE", "SECOND_QUARTILE", "THIRD_QUARTILE", "FOURTH_QUARTILE"];
  const allDays = selected.weeks.flatMap(w => w.contributionDays || []);
  const activeDays = allDays.filter(day => Number(day.contributionCount) > 0);
  const hotDates = new Map([...activeDays].sort((a, b) => Number(b.contributionCount) - Number(a.contributionCount)).slice(0, 10).map((day, i) => [day.date, i]));
  const recentDates = new Map(activeDays.slice(-7).map((day, i) => [day.date, i]));
  let previousMonth = "", months = "";
  const weeks = selected.weeks.map((week, index) => {
    const days = week.contributionDays || [], firstDate = days[0]?.date;
    if (firstDate) {
      const month = firstDate.slice(0, 7);
      if (month !== previousMonth) {
        months += `<span style="grid-column:${index + 1}">${escHtml(new Intl.DateTimeFormat(LANG, { month: "short", timeZone: "UTC" }).format(new Date(`${firstDate}T12:00:00Z`)))}</span>`;
        previousMonth = month;
      }
    }
    return `<div class="gh-week" style="--gh-delay:${index * 24}ms">${Array.from({ length: 7 }, (_, weekday) => {
      const day = days.find(item => item.weekday === weekday);
      if (!day) return '<span class="gh-day gh-gap"></span>';
      const count = Number(day.contributionCount) || 0;
      const hot = hotDates.get(day.date), recent = recentDates.get(day.date);
      const extra = hot !== undefined ? " gh-hot" : recent !== undefined ? " gh-recent" : "";
      const pulse = hot !== undefined ? ` style="--pulse-delay:${1800 + hot * 420}ms"` : recent !== undefined ? ` style="--pulse-delay:${2100 + recent * 380}ms"` : "";
      const label = `${day.date} · ${count.toLocaleString(LANG)}`;
      return `<span class="gh-day gh-level-${Math.max(0, levels.indexOf(day.contributionLevel))}${extra}"${pulse} data-gh-date="${escAttr(day.date)}" data-gh-count="${count}" aria-describedby="gh-tip" role="img" aria-label="${escAttr(label)}"></span>`;
    }).join("")}</div>`;
  }).join("");
  const count = Number(selected.totalContributions).toLocaleString(LANG);
  const summary = githubHeatmapYear === "all" ? t("hp_github_count", { n: count }) : t("hp_github_year_count", { n: count, year: githubHeatmapYear });
  host.innerHTML = `<div class="gh-summary">${escHtml(summary)}</div><div class="gh-scroll"><div class="gh-calendar" style="--gh-weeks:${selected.weeks.length}"><div class="gh-months">${months}</div><div class="gh-weeks">${weeks}</div></div></div>` +
    `<div class="gh-foot"><span>${BOOT.static ? '' : escHtml(new Date(data.updated_at * 1000).toLocaleString(LANG))}</span><span class="gh-legend">${escHtml(t("hp_less"))}${levels.map((_, i) => `<i class="gh-day gh-level-${i}"></i>`).join("")}${escHtml(t("hp_more"))}</span></div>`;
  const calendar = host.querySelector(".gh-calendar");
  if (calendar) {
    calendar.classList.add("gh-ready");
    if (githubHeatmapAnimated) calendar.classList.add("gh-static");
  }
  bindGithubDayTooltip();
  restoreGithubDayTooltip(host, pinnedDate);
  githubHeatmapAnimated = true;
}

function restoreGithubDayTooltip(host, pinnedDate) {
  if (githubTipAnchor && !host.contains(githubTipAnchor)) return;
  const pinnedCell = pinnedDate && host.querySelector(`[data-gh-date="${CSS.escape(pinnedDate)}"]`);
  const hoveredCell = githubTipPointer && findGithubDayCell(document.elementFromPoint(...githubTipPointer));
  if (pinnedCell) {
    githubTipPinned = true;
    showGithubDayTooltip(pinnedCell);
  } else if (hoveredCell && host.contains(hoveredCell)) showGithubDayTooltip(hoveredCell);
}

function renderMonthCalendar() {
  const grid = $("hp-cal-grid");
  if (!grid) return;
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const titleEl = $("hp-cal-month-title");
  if (titleEl) titleEl.textContent = `${month + 1}/${year}`;

  const firstDay = new Date(year, month, 1);
  const lastDay = new Date(year, month + 1, 0);
  const totalDays = lastDay.getDate();

  let startDay = firstDay.getDay() - 1;
  if (startDay < 0) startDay = 6;

  const cells = [];
  for (let i = 0; i < startDay; i++) {
    cells.push('<span class="hp-cal-cell empty"></span>');
  }

  const todayDate = now.getDate();
  for (let d = 1; d <= totalDays; d++) {
    const isToday = d === todayDate;
    const date = `${year}-${String(month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const count = d <= todayDate ? githubCountByDay.get(date) : undefined;
    const cls = isToday ? "today" : count > 0 ? "active" : "";
    cells.push(`<button type="button" class="hp-cal-cell ${cls}" data-gh-date="${date}" data-gh-count="${count ?? ""}" aria-label="${date}" aria-describedby="gh-tip"${isToday ? ' aria-current="date"' : ""}><span class="hp-cal-num">${d}</span><span class="hp-cal-dot" aria-hidden="true"></span></button>`);
  }
  const markup = cells.join("");
  if (grid._calendarMarkup === markup) {
    if (grid.contains(githubTipAnchor)) showGithubDayTooltip(githubTipAnchor);
    return;
  }
  grid._calendarMarkup = markup;
  const pinnedDate = grid.contains(githubTipAnchor) && githubTipPinned ? githubTipAnchor.dataset.ghDate : null;
  if (grid.contains(githubTipAnchor)) hideGithubDayTooltip();
  grid.innerHTML = markup;
  bindGithubDayTooltip();
  restoreGithubDayTooltip(grid, pinnedDate);
}

function bindGithubYearPills() {
  const container = $("hp-gh-years");
  if (!container || container.dataset.bound) return;
  container.dataset.bound = "1";
  container.addEventListener("click", (e) => {
    const pill = e.target.closest(".hp-gh-year-pill");
    if (!pill) return;
    githubHeatmapYear=pill.dataset.year;
    renderGithubHeatmap();
  });
}

// Private pages refresh a small preview from the authenticated same-origin endpoint;
// public pages only load the already-blurred, scheduled snapshot.
(() => {
  const status = $('hp-remote-status'), image = $('hp-remote-image');
  if (!status || !image) return;
  if (BOOT.static) {
    image.addEventListener('load', () => { image.hidden = false; status.hidden = true; }, {once:true});
    image.addEventListener('error', () => { image.hidden = true; status.hidden = false; status.textContent = t('hp_remote_failed'); }, {once:true});
    image.src = (BOOT.remotePreviewUrl || '') + '?v=' + Date.now();
    if (image.complete && image.naturalWidth > 0) { image.hidden = false; status.hidden = true; }
    return;
  }
  let loading = false;
  async function loadPreview() {
    if (loading) return;
    loading = true;
    try {
      const response = await fetch('/api/console/home-desktop', withSessionOptions({cache:'no-store'}));
      if (!response.ok || !response.headers.get('content-type')?.startsWith('image/jpeg')) throw Error();
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const previous = image.dataset.objectUrl;
      image.dataset.objectUrl = url;
      image.onload = () => { image.hidden = false; status.hidden = true; if (previous) URL.revokeObjectURL(previous); };
      image.onerror = () => { URL.revokeObjectURL(url); image.hidden = true; status.hidden = false; status.textContent = t('hp_remote_failed'); };
      image.src = url;
    } catch (_) { status.hidden = false; status.textContent = t('hp_remote_failed'); }
    finally { loading = false; }
  }
  loadPreview();
  setInterval(() => { if (!document.hidden) loadPreview(); }, 15000);
})();

// 启动时把所有原生 select 替换为自绘下拉；旧 .select-model 保持隐藏数据源。
document.querySelectorAll("select").forEach(sel => {
  if (!sel.classList.contains("select-model")) svcSelect(sel, sel.classList.contains("tmux-sheet-select"));
});

(() => {
  "use strict";
  const boot = window.CONSOLE_BOOT;
  if (!boot) return;
  const withIncludedCredentials = options => {
    Object.defineProperty(options, "credentials", { value: "include", enumerable: true, configurable: true, writable: true });
    return options;
  };
  const $ = id => document.getElementById(id);
  const t = (key, vars = {}) => Object.entries(vars).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, String(v)), boot.t[key] || key);
  const esc = value => String(value ?? "—").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const bytes = value => {
    if (!Number.isFinite(value)) return "—";
    if (!value) return "0 B";
    const n = Math.max(0, Math.min(4, Math.floor(Math.log(value) / Math.log(1024))));
    return `${(value / 1024 ** n).toFixed(1)} ${["B","KB","MB","GB","TB"][n]}`;
  };
  const date = value => {
    if (value == null) return "—";
    const d = new Date(typeof value === "number" ? value * 1000 : value);
    return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString(boot.lang);
  };
  const panels = ["overview", "services", "manage", "network", "cron", "logs", "ollama", "cindy", "hermes"];
  const content = $("console-content");
  const overview = $("console-overview");
  const desktop = document.createElement('section');
  desktop.className = 'cx-overview cx-desktop';
  desktop.hidden = true;
  overview.before(desktop);
  let desktopUrl, desktopRequest = 0;

  function clearDesktop() {
    desktop.hidden = true;
    desktop.replaceChildren();
    if (desktopUrl) URL.revokeObjectURL(desktopUrl);
    desktopUrl = null;
  }
  async function updateDesktop(target) {
    const id = ++desktopRequest;
    if (!target?.local || !target.online) { clearDesktop(); return; }
    const current = () => id === desktopRequest && new URLSearchParams(location.hash.slice(1)).get('device') === target.id;
    try {
      const response = await fetch(`/api/console/desktop?device=${encodeURIComponent(target.id)}`, {cache:'no-store', signal:AbortSignal.timeout(7000)});
      if (!response.ok || response.headers.get('Content-Type') !== 'image/jpeg') throw Error();
      const url = new URL(response.headers.get('X-Console-noVNC'));
      if (url.protocol !== 'https:') throw Error();
      const image = await response.blob();
      if (!current()) return;
      const previous = desktopUrl;
      desktopUrl = URL.createObjectURL(image);
      if (desktop.hidden) {
        desktop.innerHTML = `<div class="cx-section-head">${heading('monitor', t('cx_desktop_preview'))}<a class="btn" target="_blank" rel="noopener noreferrer">${esc(t('cx_desktop_novnc'))} ↗</a></div><img alt="${esc(t('cx_desktop_preview'))}">`;
        desktop.hidden = false;
      }
      desktop.querySelector('a').href = url.href;
      desktop.querySelector('img').src = desktopUrl;
      if (previous) URL.revokeObjectURL(previous);
    } catch (_) { if (current()) clearDesktop(); }
  }
  window.addEventListener('hashchange', () => {
    if (new URLSearchParams(location.hash.slice(1)).get('device') !== device?.id) {
      desktopRequest++;
      clearDesktop();
    }
  });
  window.addEventListener('pagehide', () => { desktopRequest++; clearDesktop(); });
  let metricsRequest = 0;
  let fleet = [], fleetFilter = "all", fleetQuery = "";
  const fleetFilters = ["all", "online", "offline", "monitored"];
  let selected = "overview", device = null, loading = false, activeJob = false, timer = null, current = null;
  const subviews = new Set(['services','manage','network','cron','logs','ollama','cindy','hermes']);
  let confirmResolve = null, confirmFocus = null;
  const codeText = code => boot.t[`cx_${code}`] || t("cx_failed", { code: code || "network_error" });
  const notice = message => { $("console-status").textContent = message; $("console-status").hidden = !message; };

  async function request(path, body) {
    const response = await fetch(path, withIncludedCredentials({ cache: "no-store", ...(body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }) }));
    const data = await response.json();
    if (data.code === "login_required" || data.code === "origin_rejected") {
      location.replace(`/?lang=${encodeURIComponent(boot.lang)}&login=1${location.hash}`);
      throw Error("login_required");
    }
    if (!response.ok || data.ok === false) throw Error(data.code || "network_error");
    return data;
  }
  function confirmAction(message) {
    if (confirmResolve) return Promise.resolve(false);
    confirmFocus = document.activeElement;
    $("console-confirm-text").textContent = message;
    $("console-confirm").hidden = false;
    $("console-cancel").focus();
    return new Promise(resolve => { confirmResolve = resolve; });
  }
  function finishConfirm(result) {
    if (!confirmResolve) return;
    $("console-confirm").hidden = true;
    const resolve = confirmResolve;
    confirmResolve = null;
    confirmFocus?.focus();
    resolve(result);
  }
  $("console-cancel").addEventListener("click", () => finishConfirm(false));
  $("console-apply").addEventListener("click", () => finishConfirm(true));
  $("console-confirm").addEventListener("click", e => { if (e.target === e.currentTarget) finishConfirm(false); });
  document.addEventListener("keydown", e => {
    if (!confirmResolve) return;
    if (e.key === "Escape") { e.preventDefault(); finishConfirm(false); }
    if (e.key === "Tab") {
      e.preventDefault();
      (document.activeElement === $("console-cancel") ? $("console-apply") : $("console-cancel")).focus();
    }
  });

  function deviceIdentity(device) {
    const os = (device.os || "").toLowerCase();
    const names = [device.name, (device.dns || "").split(".")[0]].map(value => (value || "").toLowerCase());
    let icon = "generic", label = device.os;
    if (os === "ios") {
      icon = "phone";
      label = "iOS";
    } else if (["macos", "darwin", "ipados", "tvos"].includes(os)) {
      icon = "apple";
      if (os === "darwin") label = "macOS";
    } else if (os === "linux") {
      [icon, label] = [
        [/^(lmde\d*|linux[-_ ]?mint|mint)(?:$|[-_ ])/, "linuxmint", "Linux Mint"],
        [/^debian(?:$|[-_ ]|\d)/, "debian", "Debian"],
        [/^ubuntu(?:$|[-_ ]|\d)/, "ubuntu", "Ubuntu"],
        [/^nixos(?:$|[-_ ]|\d)/, "nixos", "NixOS"],
        [/^arch(?:linux)?(?:$|[-_ ])/, "archlinux", "Arch Linux"],
        [/^fedora(?:$|[-_ ]|\d)/, "fedora", "Fedora"],
      ].find(([pattern]) => names.some(name => pattern.test(name)))?.slice(1) ??
        (device.manageable && !device.local && names.includes("hx90") ? ["nixos", "NixOS"] : ["linux", "Linux"]);
    } else if (os === "android") icon = "android";
    return {label, badge: `<span class="cx-os-icon" data-os-icon="${icon}" aria-hidden="true"></span>`};
  }
  function renderDeviceCard(device) {
    const {label, badge} = deviceIdentity(device);
    const platform = [label, device.osVersion].filter(Boolean).join(' ');
    const addresses = device.addresses || [];
    const lastSeen = Date.parse(device.lastSeen) > 0 ? date(device.lastSeen) : null;
    return `<button type="button" class="cx-fleet-row" data-device="${esc(device.id)}">
      <span class="cx-fleet-identity">${badge}<span><strong>${esc(device.name)}</strong><small>${esc(device.dns)}</small>
        <span class="cx-fleet-tags">${device.local ? `<small>${esc(t('cx_this_device'))}</small>` : ''}${device.ssh ? '<small>SSH</small>' : ''}<small>${esc(t((device.manageable || device.macReadOnly) ? 'cx_fleet_enrolled' : 'cx_fleet_discovered'))}</small></span></span></span>
      <span class="cx-fleet-address">${addresses.map(address => `<span>${esc(address)}</span>`).join('') || '—'}</span>
      <span class="cx-fleet-platform"><span>${esc(platform || '—')}</span><small>${device.clientVersion ? `Tailscale ${esc(device.clientVersion)}` : '—'}</small></span>
      <span class="cx-fleet-status"><span class="cx-fleet-online" data-online="${device.online}">${esc(t(device.online ? 'cx_online' : 'cx_offline'))}</span>${!device.online && lastSeen ? `<small>${esc(t('cx_fleet_last_seen', {time:lastSeen}))}</small>` : ''}</span>
      <span class="cx-fleet-arrow" aria-hidden="true">›</span></button>`;
  }

  function fleetMatches(device, filter) {
    return filter === "all" || (filter === "online" && device.online) ||
      (filter === "offline" && !device.online) || (filter === "monitored" && (device.manageable || device.macReadOnly));
  }
  function renderFleetResults() {
    const grid = $("cx-fleet-results");
    if (!grid) return;
    const query = fleetQuery.trim().toLowerCase();
    const results = fleet.filter(d => fleetMatches(d, fleetFilter) &&
      [d.name, d.dns, d.os, deviceIdentity(d).label, ...(d.addresses || [])].some(value => (value || "").toLowerCase().includes(query)));
    content.querySelectorAll("[data-fleet-filter]").forEach(button => {
      button.setAttribute("aria-pressed", String(button.dataset.fleetFilter === fleetFilter));
    });
    $("cx-fleet-count").textContent = t("cx_fleet_count", {count: results.length, total: fleet.length});
    grid.innerHTML = results.length ? `<div class="cx-fleet-columns" aria-hidden="true"><span>${esc(t('cx_devices'))}</span><span>${esc(t('cx_fleet_addresses'))}</span><span>${esc(t('cx_fleet_platform'))}</span><span>${esc(t('cx_fleet_connection'))}</span></div>${results.map(renderDeviceCard).join('')}` : `<p class="gempty">${esc(t("cx_fleet_empty"))}</p>`;
  }
  function renderFleet(devices) {
    fleet = devices;
    content.innerHTML = `<div class="cx-section-head">${heading('devices', t('cx_fleet_title'))}<button class="btn" data-refresh>${esc(t("refresh"))}</button></div>
      <div class="cx-fleet-tools"><div class="cx-fleet-filters">${fleetFilters.map(filter => `<button type="button" class="btn" data-fleet-filter="${filter}" aria-pressed="false">${esc(t(`cx_fleet_${filter}`))} <b>${fleet.filter(d => fleetMatches(d, filter)).length}</b></button>`).join("")}</div>
      <input class="cx-fleet-search" id="cx-fleet-search" type="search" aria-label="${esc(t("cx_fleet_search"))}" placeholder="${esc(t("cx_fleet_search"))}" value="${esc(fleetQuery)}"></div>
      <p id="cx-fleet-count" class="page-hint" role="status"></p><div id="cx-fleet-results"></div>`;
    renderFleetResults();
  }

  function metricCard(label, percent, value, detail) {
    const meter = Number.isFinite(percent) ? `<progress max="100" value="${Math.max(0, Math.min(100, percent))}" aria-label="${esc(label)}"></progress>` : "";
    return `<div class="cx-metric"><span>${esc(label)}</span><strong>${esc(value)}</strong>${meter}<small>${esc(detail)}</small></div>`;
  }
  function capacity(label, data, action) {
    const {total, available, used = total - available} = data;
    const pct = total > 0 ? Math.round(100 * used / total) : null;
    const card = metricCard(label, pct, `${bytes(used)} / ${bytes(total)}${pct == null ? "" : ` · ${pct}%`}`, t("cx_metric_free", {size: bytes(available)}));
    return action ? `<button type="button" class="cx-maint-card" data-maint="${action}" aria-controls="console-maintenance">${card.replace(/^<div/, '<span').replace(/<\/div>$/, '</span>')}<small>${esc(t('cx_maintenance_open'))}</small></button>` : card;
  }
  async function updateOverview(target) {
    const id = ++metricsRequest;
    if (!target || selected !== 'overview') {
      desktopRequest++;
      clearDesktop();
      overview.hidden = true;
      return;
    }
    updateDesktop(target);
    overview.hidden = false;
    const head = `${heading('cpu', t('cx_overview'))}`;
    const {label: os} = deviceIdentity(target);
    const base = [os, target.dns].filter(Boolean).join(" · ");
    const status = key => `${head}<p class="page-hint">${esc(base)}</p><p role="status">${esc(t(key))}</p>`;
    if (!target.online || !(target.manageable || target.macReadOnly)) {
      overview.innerHTML = status(target.online ? "cx_metrics_unsupported" : "cx_device_offline");
      return;
    }
    if (overview.dataset.device !== target.id || !overview.querySelector(".cx-metrics")) overview.innerHTML = status("cx_metrics_loading");
    overview.dataset.device = target.id;
    const isCurrent = () => id === metricsRequest && new URLSearchParams(location.hash.slice(1)).get("device") === target.id;
    try {
      const data = await request(`/api/console/metrics?device=${encodeURIComponent(target.id)}`);
      if (!isCurrent()) return;
      const cpu = data.cpu;
      const pct = cpu.percent;
      overview.innerHTML = `${head}<p class="page-hint">${esc([os, data.kernel, target.dns].filter(Boolean).join(" · "))}</p>
        <div class="cx-metrics">${metricCard("CPU", pct, pct == null ? "—" : `${pct}%`, t("cx_metric_cpu_detail", {threads: cpu.threads ?? "—", load: cpu.load.toFixed(2)}))}
        ${capacity(t("cx_metric_memory"), data.memory, target.local ? 'memory' : null)}${capacity(data.disk.label || t("cx_metric_disk"), data.disk, target.local ? 'disk' : null)}${data.swap.total > 0 ? capacity("Swap", data.swap) : ""}</div>
        <p class="page-hint">${esc(t("cx_metrics_sampled", {time: date(data.sampledAt)}))}</p>`;
    } catch (error) {
      if (isCurrent()) overview.innerHTML = status(error.message === "device_offline" ? "cx_device_offline" : "cx_metrics_unavailable");
    }
  }

  const maintenance = $('console-maintenance');
  let maintenanceBusy = false;
  window.addEventListener('hashchange', () => { maintenance.hidden = true; });
  async function maintenanceAction(action) {
    const target = device;
    if (!target?.local || !target.online || maintenanceBusy || confirmResolve) return;
    maintenanceBusy = true;
    const hash = location.hash;
    try {
      if (action === 'apt_clean' && !await confirmAction(t('cx_maintenance_confirm'))) return;
      if (location.hash !== hash) return;
      maintenance.hidden = false;
      maintenance.textContent = t('cx_maintenance_loading');
      const result = await request(`/api/console/maintenance?lang=${encodeURIComponent(boot.lang)}`, {device: target.id, action, confirm: action === 'apt_clean'});
      if (location.hash !== hash) return;
      const facts = result.facts;
      maintenance.innerHTML = `${heading('activity', t('cx_maintenance_open'))}` + (action === 'apt_clean'
        ? `<p>${esc(t('cx_maintenance_done', {size: bytes(result.removedBytes)}))}</p>`
        : `<p>${esc(result.advice || codeText(result.adviceCode))}</p>` + (action === 'disk'
          ? `<p>${esc(t('cx_maintenance_cache', {size: bytes(facts.aptCacheBytes)}))}</p>${facts.aptCacheBytes > 0 ? `<button type="button" class="btn" data-clean>${esc(t('cx_maintenance_clean'))}</button>` : ''}`
          : `<p>${esc(t('cx_maintenance_memory'))}</p><button type="button" class="btn" data-ollama>Ollama</button>`));
      if (action === 'apt_clean') updateOverview(target);
    } catch (error) {
      if (location.hash === hash) maintenance.textContent = codeText(error.message);
    } finally { maintenanceBusy = false; }
  }
  overview.addEventListener('click', e => {
    const action = e.target.closest('[data-maint]')?.dataset.maint;
    if (action) maintenanceAction(action);
  });
  maintenance.addEventListener('click', e => {
    if (e.target.closest('[data-clean]')) maintenanceAction('apt_clean');
    if (e.target.closest('[data-ollama]')) {
      if (selected === 'ollama') content.scrollIntoView({block: 'start'});
      else location.hash = new URLSearchParams({device: device.id, panel: 'ollama'});
    }
  });

  const heading = (key, label, tag = 'h3') => `<${tag} class="title-with-icon">${boot.headingIcons?.[key] || ''} <span>${esc(label)}</span></${tag}>`;
  const panelIcons = {services:'server', manage:'tool', network:'network', cron:'clock', logs:'doc', ollama:'box', cindy:'bot', hermes:'bolt'};
  function renderSubview(view, data) {
    const title = {manage:t('cx_manage'),network:t('cx_network'),cron:t('cx_cron'),logs:t('cx_logs')}[view] || view;
    if (view === 'logs') {
      const entries = Array.isArray(data.entries) ? data.entries : [];
      content.innerHTML = `<div class="cx-section-head"><div>${heading('doc', title)}<p class="page-hint">${esc(t(device?.macReadOnly ? 'cx_mac_logs_scope' : 'cx_console_subview_hint'))}</p></div><button class="btn" data-refresh>${esc(t('refresh'))}</button></div><div class="cx-service-list">${entries.map(entry => `<article class="cx-log-entry"><div><strong>${esc(entry.unit)}</strong><time>${esc(entry.ts ? date(entry.ts) : '—')}</time></div><pre>${esc(entry.message)}</pre></article>`).join('') || `<p class="gempty">${esc(t('cx_subview_empty'))}</p>`}</div>`;
      return;
    }
    const rows = data.items;
    const source = row => row.scope === 'user' ? t('cx_scope_user') : t('cx_scope_system');
    const details = row => {
      if (view === 'network') return (row.addresses || []).join(' · ') || '—';
      if (view === 'manage') return [row.detail, row.sub].filter(Boolean).join(' · ') || '—';
      return [row.detail, row.kind === 'timer' && t('cx_task_next', {time:date(row.next)}), row.kind === 'timer' && t('cx_task_last', {time:date(row.last)})].filter(Boolean).join(' · ');
    };
    const partial = data.sources && (!data.sources.system || !data.sources.user);
    content.innerHTML = `<div class="cx-section-head"><div>${heading(panelIcons[view], title)}<p class="page-hint">${esc(t('cx_console_subview_hint'))}${view === 'manage' ? ` · ${esc(t('cx_manage_readonly'))}` : ''}</p></div><button class="btn" data-refresh>${esc(t('refresh'))}</button></div>
      ${partial ? `<p class="cx-note">${esc(t('cx_subview_partial'))}</p>` : ''}
      <div class="cx-service-list">${rows.map(row => `<article class="cx-log-entry cx-inspect-row"><div><strong>${esc(row.name)}</strong><small>${esc([view !== 'network' && source(row), row.kind, row.state].filter(Boolean).join(' · '))}</small></div><p>${esc(details(row))}</p></article>`).join('') || `<p class="gempty">${esc(t('cx_subview_empty'))}</p>`}</div>`;
  }
  function renderServices(data) {
    const rows = Array.isArray(data.services) ? data.services : [];
    content.innerHTML = `<div class="cx-section-head"><div>${heading('server', t('cx_services_title'))}<p class="page-hint">${esc(t('cx_services_hint'))}</p></div><button class="btn" data-refresh>${esc(t('refresh'))}</button></div><div class="cx-service-list">${rows.map(s => `<article class="cx-service-row"><div><strong>:${Number(s.port)}</strong><span>${esc(s.address || s.ip || '—')}</span></div><code>${esc(s.process || s.name || '—')}</code><span class="cx-badge active">${esc(t('cx_listening'))}</span></article>`).join('') || `<p class="gempty">${esc(t('cx_services_empty'))}</p>`}</div>`;
  }
  function renderModels(data) {
    const loaded = data.models.filter(m => m.loaded);
    content.innerHTML = `<div class="cx-section-head"><div>${heading('box', 'Ollama')}<p class="page-hint">${esc(t("cx_ollama_hint"))}</p></div><button class="btn" data-refresh>${esc(t("refresh"))}</button></div>
      <div class="cx-summary"><span>${esc(t("cx_downloaded"))}<b>${data.models.length}</b></span><span>${esc(t("cx_loaded"))}<b>${loaded.length}</b></span></div>
      <p class="cx-note">${esc(t(data.canUnload ? "cx_unload_warning" : "cx_unload_readonly"))}</p>
      <div class="cx-models">${data.models.map(m => `<article class="cx-model"><div class="cx-model-name">${heading('spark', m.name, 'h4')}<span class="cx-badge ${m.loaded ? "active" : ""}">${esc(t(m.loaded ? "cx_loaded" : "cx_downloaded"))}</span></div>
        <dl class="cx-fields"><div><dt>${esc(t("cx_size"))}</dt><dd>${esc(bytes(m.size))}</dd></div><div><dt>${esc(t("cx_vram"))}</dt><dd>${m.loaded ? esc(bytes(m.vram)) : "—"}</dd></div><div><dt>${esc(t("cx_expires"))}</dt><dd>${m.loaded ? esc(date(m.expiresAt)) : "—"}</dd></div></dl>
        ${m.loaded && data.canUnload ? `<button class="btn" data-unload="${esc(m.name)}">${esc(t("cx_unload"))}</button>` : ""}</article>`).join("") || `<div class="gempty">${esc(t("cx_no_models"))}</div>`}</div>`;
  }
  function renderUpdate(data) {
    const name = selected === "cindy" ? "Cindy" : "Hermes";
    const job = data.job;
    activeJob = job?.state === "running";
    content.innerHTML = `<div class="cx-section-head"><div>${heading(panelIcons[selected], name)}<p class="page-hint">${esc(t(selected === "cindy" ? "cx_cindy_hint" : "cx_hermes_hint"))}</p></div><button class="btn" data-refresh>${esc(t("refresh"))}</button></div>
      <dl class="cx-version-grid cx-fields"><div><dt>${esc(t("cx_installed"))}</dt><dd>${esc(data.installed)}</dd></div><div><dt>${esc(t("cx_available"))}</dt><dd>${esc(data.available)}</dd></div><div><dt>${esc(t("cx_source"))}</dt><dd>${esc(data.source)}</dd></div></dl>
      ${data.reason ? `<p class="cx-note">${esc(boot.t[`cx_${data.reasonCode}`] || data.reason)}</p>` : ""}
      <div class="cx-update-actions"><button class="btn" data-update ${!data.canUpdate || activeJob ? "disabled" : ""}>${esc(t("cx_update"))}</button><span class="page-hint">${esc(t("cx_update_warning"))}</span></div>
      <section class="cx-job" role="status">${heading('checklist', t('cx_job'), 'h4')}${job && job.state !== "idle" ? `<b>${esc(t(`cx_job_${job.state}`))}</b>${job.code ? `<p>${esc(codeText(job.code))}</p>` : ""}<dl class="cx-fields"><div><dt>${esc(t("cx_started"))}</dt><dd>${esc(date(job.startedAt))}</dd></div><div><dt>${esc(t("cx_finished"))}</dt><dd>${esc(date(job.finishedAt))}</dd></div></dl>` : `<p>${esc(t("cx_job_idle"))}</p>`}</section>`;
  }
  function updateNav() {
    document.querySelector(".console-nav").hidden = !device;
    document.querySelectorAll("[data-panel]").forEach(button => {
      const active = selected === button.dataset.panel;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
      button.disabled = false;
    });
  }
  function schedule() {
    clearTimeout(timer);
    timer = activeJob ? setTimeout(() => { if (!document.hidden) load(); else schedule(); }, 2500) : null;
  }
  async function load(action) {
    if (loading || confirmResolve) return;
    loading = true;
    const routeHash = location.hash;
    content.setAttribute("aria-busy", "true");
    updateNav();
    content.querySelectorAll("button").forEach(b => { b.disabled = true; });
    try {
      const inventory = await request("/api/console/devices");
      if (location.hash !== routeHash) return;
      const route = new URLSearchParams(routeHash.slice(1));
      const previous = device, wasOverview = !overview.hidden;
      device = inventory.devices.find(d => d.id === route.get("device")) || null;
      selected = panels.includes(route.get("panel")) ? route.get("panel") : "overview";
      $("console-device-head").innerHTML = device
        ? `<div class="cx-section-head"><button class="btn" type="button" data-devices>${esc(t("cx_devices"))}</button><h3 class="cx-device-title">${deviceIdentity(device).badge}<span>${esc(device.name)}</span></h3><span class="cx-fleet-online" data-online="${device.online}">${esc(t(device.online ? 'cx_online' : 'cx_offline'))}</span></div>` : "";
      updateNav();
      if (!device || selected !== 'overview' || !wasOverview || previous?.id !== device.id || previous.online !== device.online || action === 'refresh') updateOverview(device);
      if (!device) {
        activeJob = false; current = null;
        renderFleet(inventory.devices);
        return;
      }
      if (selected === 'overview') {
        activeJob = false; current = null;
        content.replaceChildren();
        return;
      }
      if (selected === 'network' && !(device.manageable || (device.macReadOnly && device.online))) {
        activeJob = false; current = null;
        renderSubview('network', {items:[{name:'Tailscale', addresses:device.addresses, state:t(device.online ? 'cx_online' : 'cx_offline')}]});
        return;
      }
      if (!device.online || !(device.manageable || device.macReadOnly)) throw Error(device.online ? "device_not_connected" : "device_offline");
      const target = encodeURIComponent(device.id);
      const data = selected === "services" ? await request(`/api/console/services?device=${target}`) : ['manage','network','cron','logs'].includes(selected) ? await request(`/api/console/subview?view=${selected}&device=${target}`) : selected === "ollama" ? await request(`/api/console/ollama?device=${target}`) : action === "check"
        ? await request("/api/console/updates/check", { component: selected, device: device.id })
        : await request(`/api/console/updates?component=${selected}&device=${target}`);
      if (location.hash !== routeHash) return;
      current = data;
      if (selected === "services") { activeJob = false; renderServices(data); }
      else if (['manage','network','cron','logs'].includes(selected)) { activeJob = false; renderSubview(selected, data); }
      else if (selected === "ollama") { activeJob = false; renderModels(data); }
      else renderUpdate(data);
    } catch (error) {
      if (location.hash !== routeHash) return;
      activeJob = false;
      current = null;
      content.innerHTML = `<div class="cx-empty">${heading(panelIcons[selected], ({services:t('cx_services_title'), manage:t('cx_manage'), network:t('cx_network'), cron:t('cx_cron'), logs:t('cx_logs'), ollama:'Ollama', cindy:'Cindy', hermes:'Hermes'})[selected])}<p>${esc(codeText(error.message))}</p><button class="btn" data-refresh>${esc(t("refresh"))}</button></div>`;
    } finally {
      loading = false;
      content.setAttribute("aria-busy", "false");
      updateNav();
      if (location.hash !== routeHash) choose();
      else schedule();
    }
  }
  function choose() {
    activeJob = false;
    clearTimeout(timer);
    notice("");
    load();
  }
  document.querySelector(".console-nav").addEventListener("click", e => {
    const panel = e.target.closest("[data-panel]")?.dataset.panel;
    if (panel && device && !confirmResolve) {
      const route = new URLSearchParams({ device: device.id, panel });
      if (location.hash === `#${route}`) { if (!loading) load(); }
      else {
        selected = panel;
        if (panel !== 'overview') updateOverview(null);
        updateNav();
        content.setAttribute('aria-busy', 'true');
        content.innerHTML = `<p class="gempty" role="status">${esc(t('a_loading'))}</p>`;
        location.hash = route.toString();
      }
    }
  });
  window.addEventListener("hashchange", () => { if (!loading) choose(); });
  content.addEventListener("click", async e => {
    if (loading || confirmResolve) return;
    const button = e.target.closest("button");
    if (!button) return;
    if (button.dataset.fleetFilter) { fleetFilter = button.dataset.fleetFilter; renderFleetResults(); return; }
    if (button.dataset.device) { location.hash = new URLSearchParams({ device: button.dataset.device, panel: "overview" }); return; }
    if (button.hasAttribute("data-refresh")) { notice(""); load("refresh"); return; }
    if (button.hasAttribute("data-check")) { notice(""); load("check"); return; }
    const model = button.dataset.unload;
    const update = button.hasAttribute("data-update");
    if (!model && !update) return;
    if (!device?.manageable || !device.online) return;
    const version = current?.available, component = selected, targetDevice = device;
    clearTimeout(timer);
    if (!await confirmAction(model ? t("cx_confirm_unload", {model: `${targetDevice.name} · ${model}`}) : t("cx_confirm_update", {name:`${targetDevice.name} · ${component}`,version}))) { schedule(); return; }
    loading = true; updateNav();
    button.disabled = true;
    try {
      const result = model ? await request("/api/console/ollama/unload", { model, confirm: true, device: targetDevice.id })
        : await request("/api/console/updates/start", { component, version, confirm: true, device: targetDevice.id });
      notice(model ? t(result.status === "unloaded" ? "cx_unloaded" : "cx_scheduled") : t("cx_job_running"));
    } catch (error) { notice(codeText(error.message)); }
    finally { loading = false; load(); }
  });
  content.addEventListener("input", e => {
    if (e.target.id === "cx-fleet-search") { fleetQuery = e.target.value; renderFleetResults(); }
  });
  $("console-device-head").addEventListener("click", e => { if (!loading && e.target.closest("[data-devices]")) location.hash = ""; });
  $("console-logout").addEventListener("click", async () => {
    const button = $("console-logout"); button.disabled = true;
    try { await request("/api/auth/logout", {}); location.replace(`/?lang=${boot.lang}`); }
    catch (e) { notice(codeText(e.message)); button.disabled = false; }
  });
  const expiry = $("console-expiry");
  expiry.dateTime = new Date(boot.expiresAt * 1000).toISOString();
  expiry.textContent = date(boot.expiresAt);
  window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && !loading) load("refresh"); });
  setInterval(() => {
    if (!document.hidden && device && !loading && !confirmResolve) {
      const route = new URLSearchParams(location.hash.slice(1));
      if (route.get("device") === device.id) {
        if (device.online && (device.manageable || device.macReadOnly)) { if (selected === 'overview') updateOverview(device); }
        else load("refresh");
      }
    }
  }, 30000);
  choose();
})();

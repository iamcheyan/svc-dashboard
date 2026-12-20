/* Magpie display component: actual page DOM, scoped styles, no browsing context.
 * Upstream's renderer runs with a component-local document and view state. Its
 * only data transport is readonly.js → the server's allowlisted read bridge.
 */
(() => {
  const sourceCache=new Map();
  const rawFetch=window.fetch.bind(window);
  const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const retryable=status=>status===408||status===425||status===429||status>=500;
  const assetCache=window.caches?.open('svc-magpie-native-assets-v1').catch(()=>null);
  // Asset URLs carry content hashes, so a persisted copy is both safe to show
  // immediately and replaced automatically when a new Magpie build is deployed.
  const text=url=>{
    if(!sourceCache.has(url))sourceCache.set(url,(async()=>{
      const path=new URL(url).pathname;
      try{
        const cache=await assetCache;
        const saved=await cache?.match(url);
        if(saved?.ok)return await saved.text();
      }catch(_){}
      let failure;
      for(let attempt=0;attempt<3;attempt++){
        try{
          const response=await rawFetch(url,{cache:attempt===0?'no-cache':'force-cache'});
          if(response.ok){
            const copy=response.clone(),body=await response.text();
            try{const cache=await assetCache;if(cache)cache.put(url,copy).catch(()=>{});}catch(_){}
            return body;
          }
          failure=new Error('Magpie asset unavailable: '+path);
          failure.status=response.status;
          if(!retryable(response.status))break;
        }catch(error){failure=error;}
        if(attempt<2)await pause(250*(attempt+1));
      }
      throw failure;
    })().catch(error=>{sourceCache.delete(url);throw error;}));
    return sourceCache.get(url);
  };
  const runtimeCSS=`
    :host { display:block; min-width:0; color:var(--text-title); font-family:inherit; }
    :host .mp-native-body input[type="search"] { display:none !important; }
    :host(.magpie-native-usage) .svc-static-note,
    :host(.magpie-native-usage) .usage-head > :is(#usageTab,#period,#sessRange,#ctxRange,.grow) { display:none !important; }
    :host(.magpie-native-usage) .usage-head { height:auto; min-height:34px; flex-wrap:wrap; }
    :host(.magpie-native-usage) .usage-head > .usage-cost { order:0; margin-left:0; }
    :host(.magpie-native-usage) .usage-head > .usage-refresh { order:1; margin-right:0; }
    :host(.magpie-native-usage) #usageRangeMenu:not([hidden]) {
      display:inline-flex; order:2; margin-left:auto; padding-inline:8px;
      font-size:13px; border:1px solid var(--svc-line); background:var(--svc-card);
    }
    @media (max-width:768px) {
      :host(.magpie-native-usage) #usageRangeMenu:not([hidden]) { min-height:44px; }
    }
    .mp-native-html { --bg:var(--svc-bg); --card:var(--svc-card); --card-2:var(--svc-hover); --fg:var(--svc-fg); --fg-2:var(--svc-text); --muted:var(--svc-muted); --faint:var(--svc-muted); --line:var(--svc-line); --line-2:var(--svc-line); --accent:var(--svc-accent); --font:var(--svc-font); --font-choice:var(--svc-font); --font-ui:var(--svc-font); color:var(--fg); font:13px/1.5 var(--svc-font); height:auto; min-width:0; }
    .mp-native-body { display:block !important; height:auto !important; min-height:0 !important; min-width:0 !important; width:100%; margin:0 !important; padding:0 !important; overflow:visible !important; background:transparent !important; font-family:var(--svc-font) !important; }
    .mp-native-body > .view { position:relative !important; inset:auto !important; width:100%; height:auto !important; min-height:0 !important; max-height:none !important; overflow:visible !important; margin:0 !important; padding:0 !important; }
    .mp-native-body > .view[hidden] { display:none !important; }
    :host(.magpie-snapshot-flow) .rt-wires path.lit { stroke-dasharray:3 5; animation:rtflow 1.5s linear infinite; }
    @media (prefers-reduced-motion:reduce) { :host(.magpie-snapshot-flow) .rt-wires path.lit { animation:none; } }
    :host(.magpie-topology-only) #view-routing > :not(.row-head):not(#rt),
    :host(.magpie-topology-only) #view-routing .row-head > button,
    :host(.magpie-topology-only) #rt > :not(.rt-top):not(.rt-stage):not(.rt-off) { display:none !important; }
    :host(.magpie-topology-only) #rt { margin-bottom:0; padding-inline:0; }
    :host(.magpie-topology-only) .rt-mode { display:none !important; }
    :host(.magpie-topology-only) .rt-stage { padding-block:12px; }
    .rt,.quota,.ctx-card,.usage-box,.sess-kpi,.us-kpi { border-radius:var(--svc-radius) !important; border-color:var(--svc-line); }
    .row-head .label { font-size:14px; font-weight:650; }
    .rt-mode,.rt-what,.ctx-head { line-height:1.55; }
    .row-head .note,.rt-mode,.rt-node small,.rt-accts em { font-size:11.5px; }
    .rt-accts li,.rt-req,.rt-act { font-size:13px; }
    .top,.side,.foot,#sideToggle,#prefs,#sync { display:none !important; }
    .modal { z-index:100; }
    /* Style bridge only: match svc surfaces even when native theme rules apply.
       Outer app.css cannot select elements inside this ShadowRoot. */
    .mp-native-html,.mp-native-html[data-theme] {
      --bg:var(--svc-bg); --card:var(--svc-card); --card-2:var(--bg-elev);
      --fg:var(--svc-fg); --fg-2:var(--svc-text);
      --muted:var(--svc-muted); --faint:var(--text-faint); --ctl-fg:var(--text-soft);
      --line:var(--svc-line); --line-2:var(--border-soft);
      --pill:var(--chip-bg); --pill-hover:var(--svc-hover); --pill-line:var(--svc-line);
      --pill-shadow:none; --card-edge:none;
      --seg-track:var(--svc-hover); --seg-thumb:var(--bg-elev);
      --seg-edge:inset 0 0 0 1px var(--svc-line);
      --accent:var(--svc-accent); --accent-soft:var(--accent-blue-bg); --accent-fg:#fff;
      --sel:var(--accent-blue-bg);
      --green:var(--c-green); --green-soft:var(--c-green-bg);
      --red:var(--c-red); --red-soft:var(--c-red-bg);
      --amber:var(--c-warn); --amber-soft:var(--c-warn-bg);
      --drift:var(--c-red); --drift-soft:var(--c-red-bg);
      --pop-bg:var(--bg-elev); --shadow:var(--glass-shadow);
      --font:var(--svc-font); --skel:var(--bg-hover);
    }
    .mp-native-html :is(.rt,.ctx-card,.usage-box,.subscription-card,.pq-card,.ctx-agent,.ctx-tune,.ctx-sess-list) {
      border-color:var(--svc-line); border-radius:var(--svc-radius);
      background:var(--svc-card); box-shadow:none;
    }
    .mp-native-html :is(.rt,.ctx-card,.usage-box) {
      padding:var(--card-pad-y) var(--card-pad-x); margin-bottom:var(--page-gap);
    }
    .mp-native-html :is(.rt-node,.rt-accts li) { border-radius:8px; }
    .mp-native-html .rt-hub { border-color:var(--svc-accent); box-shadow:none; }
    .mp-native-html .rt-hub i { background:var(--accent-soft); color:var(--accent-blue-tx); }
    .mp-native-html :is(.row-head .label,.subscription-head b,.ctx-head) {
      color:var(--svc-fg); font-size:14px; font-weight:600;
    }
    .mp-native-html :is(.row-head .note,.rt-mode,.rt-node small,.rt-accts em,.quota-reset) {
      color:var(--svc-muted); font-size:11.5px; line-height:1.5;
    }
    .mp-native-html :is(.seg,.sess-pick) { border-radius:8px; }
    .mp-native-html .seg button { font-size:12px; }
    .mp-native-html :is(.sess-kpi,.us-kpi) { font-variant-numeric:tabular-nums; }
    /* Keep the embedded views aligned with the open, rule-separated dashboard. */
    .mp-native-html :is(.rt,.ctx-card,.usage-box,.subscription-card,.pq-card,.ctx-agent,.ctx-tune,.ctx-sess-list) {
      background:transparent !important; border:0 !important; border-top:1px solid var(--svc-line) !important;
      border-radius:0 !important; box-shadow:none !important;
    }
    .mp-native-html :is(.rt-node,.rt-accts li,.quota,.sess-kpi,.us-kpi) { box-shadow:none !important; }
    .mp-native-html :is(.rt-reqs,.rt-acts) {
      height:auto !important; max-height:none !important; min-height:0 !important;
      overflow:visible !important; background:transparent !important; border:0 !important;
      border-radius:0 !important; box-shadow:none !important; padding:0 !important;
    }
    .mp-native-html .rt-acts { flex:none !important; columns:auto !important; }
    .mp-native-html .rt-req { border:0 !important; border-radius:0 !important; background:transparent !important; }
    .mp-native-html .rt-req + .rt-req { margin-top:6px !important; }
    .mp-native-html .rt-req:hover, .mp-native-html .rt-req[aria-pressed="true"] { background:var(--svc-hover) !important; }
    /* Mikata's existing-groups view keeps Magpie's editor and sorting. */
    [data-svc-group-edit] #view-groups { --accent-fg:var(--chip-on-tx); }
    [data-svc-group-edit] .rt-gsec > .row-head:first-child:empty { display:none; }
    [data-svc-group-edit] #view-groups :is(.rt-gfilter,input:not([type=checkbox],[type=radio],[type=range]),textarea,select) { color:var(--fg); background:var(--card-2); border:1px solid var(--line); border-radius:8px; }
    [data-svc-group-edit] #view-groups :is(.rt-gsec > .row-head:first-child > button,.rt-group > .text,.rt-gedit > .bar > button) { min-height:34px; padding-inline:10px; border-radius:8px; font-size:12px; font-weight:600; }
    [data-svc-group-edit] #view-groups :is(.rt-gsec > .row-head:first-child > button.text,.rt-group > .text,.rt-gedit > .bar > button.text:not(.danger)) { border:1px solid var(--line); background:var(--card); }
    [data-svc-group-edit] #view-groups :is(.rt-gnew,.rt-gedit > .bar > button.primary) { background:var(--chip-on-bg); color:var(--chip-on-tx); border:1px solid transparent; }
    [data-svc-group-edit] #view-groups :is(.rt-gnew,.rt-gedit > .bar > button.primary):not(:disabled):hover { filter:brightness(1.08); }
    [data-svc-group-edit] .list.rt-groups { margin:0; padding:0; border:0; border-radius:0; background:transparent; box-shadow:none; overflow:visible; }
    [data-svc-group-edit] .rt-groups > .rt-group { padding:14px 4px; gap:10px; border-color:var(--line-2); }
    [data-svc-group-edit] .rt-group > .text { color:var(--svc-accent); }
    [data-svc-group-edit] .rt-group > .text:hover { background:var(--svc-hover); }
    [data-svc-group-edit] .rt-group .nm { flex-wrap:wrap; gap:3px 8px; line-height:1.35; }
    [data-svc-group-edit] .rt-group .nm b { font-size:14px; font-weight:700; }
    [data-svc-group-edit] .rt-group .nm code.mdl { max-width:100%; overflow:hidden; text-overflow:ellipsis; border:1px solid var(--line-2); }
    [data-svc-group-edit] .rt-group .mem { color:var(--muted); font-size:11.5px; line-height:1.45; }
    [data-svc-group-edit] .rt-group .tags { gap:4px; }
    [data-svc-group-edit] .rt-group .tag { background:var(--card-2); }
    [data-svc-group-edit] .rt-group button.rt-groute { min-height:29px; color:var(--fg-2); }
    [data-svc-group-edit] #view-groups .rt-group > .rt-gon { display:none !important; }
    [data-svc-group-edit] .rt-groups > .rt-gedit { --ged-bg:var(--svc-card); background:var(--ged-bg); border:1px solid var(--svc-line); border-radius:var(--svc-radius); box-shadow:none; padding:14px; margin:4px 0; }
    [data-svc-group-edit] .rt-gedit .ehead { color:var(--fg); font-weight:700; border-bottom:1px solid var(--line-2); padding-bottom:8px; }
    [data-svc-group-edit] .rt-gedit > .bar { position:static; flex-wrap:wrap; border-top:1px solid var(--line-2); padding:10px 0 0; margin:4px 0 0; }
    [data-svc-group-edit] .rt-gedit :is(.inner,.fallback,.fbl,.fbrow,.segs) { min-width:0; }
    [data-svc-group-edit] .rt-gedit :is(.fbrow .n,.hint) { overflow-wrap:anywhere; }
    [data-svc-group-edit] .rt-gedit .segs { flex-wrap:wrap; }
    @media(max-width:760px) {
      [data-svc-group-edit] #view-groups :is(.rt-group > .text,.rt-gedit > .bar > button) { min-height:40px; }
      [data-svc-group-edit] .rt-groups > .rt-group:not(.rt-gpick) { display:grid; grid-template-columns:minmax(0,1fr) auto; padding:12px 2px; gap:6px; }
      [data-svc-group-edit] .rt-group:not(.rt-gpick) > .main { grid-area:1 / 1 / 2 / -1; }
      [data-svc-group-edit] .rt-groups > .rt-group.rt-gpick { display:flex; flex-wrap:wrap; }
      [data-svc-group-edit] .rt-group > .ics { grid-area:2 / 1 / 3 / 2; justify-self:start; }
      [data-svc-group-edit] .rt-group > .text { grid-area:2 / 2 / 3 / 3; }
      [data-svc-group-edit] .rt-group > .tags { grid-area:3 / 1 / 4 / -1; }
      [data-svc-group-edit] .rt-group .mem { white-space:normal; overflow-wrap:anywhere; }
      [data-svc-group-edit] .rt-group:not(.rt-gpick) .mem:first-of-type { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; }
      [data-svc-group-edit] .rt-gedit :is(input[type=text],input:not([type]),textarea) { min-width:0; max-width:100%; font-size:16px; }
      [data-svc-group-edit] .rt-gedit > .bar > button { min-height:44px; }
    }
    @media(max-width:768px) {
      .mp-native-html,.mp-native-html[data-theme] {
        --card-2:var(--app-control); --accent-soft:var(--app-tint);
        --seg-track:var(--app-control); --seg-thumb:var(--app-card);
      }
      .mp-native-html :is(.rt,.ctx-card,.usage-box,.subscription-card,.pq-card,.ctx-agent,.ctx-tune,.ctx-sess-list) {
        background:var(--svc-card) !important; border:1px solid var(--svc-line) !important;
        border-radius:var(--svc-radius) !important; padding:14px !important;
      }
      :host(.magpie-topology-only) #rt { padding-inline:14px !important; }
      .mp-native-html :is(.rt-node,.rt-accts li,.quota,.sess-kpi,.us-kpi) { border-radius:12px !important; }
      .mp-native-html .rt-req {
        background:var(--svc-card) !important; border-radius:16px !important;
        border:1px solid var(--svc-line) !important; padding:10px !important; min-width:0;
      }
      .mp-native-html .seg { border-radius:13px; }
      .mp-native-html :is(.seg button,.rt-bar button) { min-height:44px; }
      .mp-native-html :is(input:not([type=checkbox],[type=radio],[type=range]),select,textarea) { font-size:16px; }
      .mp-native-html .rt .rt-stage {
        grid-template-columns:repeat(2,minmax(0,1fr)); gap:16px 22px; min-width:0; padding:16px 0;
      }
      .mp-native-html .rt :is(.rt-srcs,.rt-hub) { min-width:0; }
      .mp-native-html .rt .rt-srcs { grid-column:1; grid-row:1; gap:8px; }
      .mp-native-html .rt .rt-hub { grid-column:2; grid-row:1; }
      .mp-native-html .rt .rt-srcs:empty + .rt-hub { grid-column:1 / -1; }
      .mp-native-html .rt .rt-accts { grid-column:1 / -1; padding-inline-start:12px; }
      .mp-native-html .rt .rt-accts li { min-width:0; }
    }
    .mp-native-html :is(button,input,select,textarea):focus-visible {
      outline:2px solid var(--focus); outline-offset:2px;
    }
  `;
  function cssScope(css,base){
    return css.replace(/:root/g,'.mp-native-html')
      .replace(/(^|[\s,>+~(])html(?=[\s.#:[>,+~{)])/gm,'$1.mp-native-html')
      .replace(/(^|[\s,>+~(])body(?=[\s.#:[>,+~{)])/gm,'$1.mp-native-body')
      .replace(/url\((['"]?)(?!data:|https?:|blob:|#)([^)'"\s]+)\1\)/g,(_,quote,path)=>`url("${new URL(path,base).href}")`);
  }
  function tokens(host){
    const s=getComputedStyle(document.documentElement);
    const map={'--svc-bg':'--bg','--svc-card':'--bg-panel','--svc-hover':'--bg-hover','--svc-fg':'--text-title','--svc-text':'--text','--svc-muted':'--text-dim','--svc-line':'--border','--svc-accent':'--accent','--svc-radius':'--card-radius'};
    const mobile={'--svc-bg':'--app-bg','--svc-card':'--app-card','--svc-hover':'--app-control','--svc-fg':'--app-ink','--svc-text':'--app-ink','--svc-muted':'--app-muted','--svc-line':'--app-line','--svc-accent':'--app-accent','--svc-radius':'--app-radius'};
    for(const [to,from] of Object.entries(map)) {
      const fallback=s.getPropertyValue(from).trim() || (to==='--svc-radius'?'12px':'#888');
      host.style.setProperty(to,`var(${mobile[to]}, ${fallback})`);
    }
    host.style.setProperty('--svc-font',getComputedStyle(document.body).fontFamily);
  }
  window.mountSvcMagpie=async(host,options)=>{
    host.magpieDispose?.();
    const base=new URL('static/magpie-native/',location.href).href;
    const version=window.__BOOT__?.magpieNativeVersion;
    const markup=await text(base+'index.html'+(version?'?v='+encodeURIComponent(version):''));
    const parsed=new DOMParser().parseFromString(markup,'text/html');
    const scripts=[...parsed.querySelectorAll('script[src]')].map(s=>s.getAttribute('src'));
    const css=[...parsed.querySelectorAll('link[rel="stylesheet"]')].map(s=>s.getAttribute('href'));
    const [code,styles]=await Promise.all([Promise.all(scripts.map(src=>text(new URL(src,base).href))),Promise.all(css.map(src=>text(new URL(src,base).href)))]);
    const root=host.shadowRoot || host.attachShadow({mode:'open'});root.replaceChildren();tokens(host);
    host.classList.toggle('magpie-topology-only', !!options.topologyOnly);
    host.classList.toggle('magpie-snapshot-flow', !!options.showSnapshotFlow);
    const html=document.createElement('div');html.className='mp-native-html';
    if(options.groupEditor)html.setAttribute('data-svc-group-edit','');
    const head=document.createElement('div');head.hidden=true;
    const body=document.createElement('div');body.className='mp-native-body';
    for(const script of parsed.querySelectorAll('script'))script.remove();
    body.append(...parsed.body.childNodes);html.append(head,body);
    const sheet=document.createElement('style');sheet.textContent=styles.map(s=>cssScope(s,base)).join('\n')+'\n'+runtimeCSS;root.append(sheet,html);
    let ready='loading',disposed=false;
    const timers=new Set(),intervals=new Set(),rafs=new Set(),requests=new Set(),listeners=[];
    const eventWindow=new EventTarget();
    const own={SVC_MAGPIE_SNAPSHOT:options.snapshot || null};
    own.SVC_MAGPIE_SOURCE = options.source || 'pve';
    own.SVC_MAGPIE_UNAVAILABLE = unavailable => {
      if (typeof options.onUnavailable === 'function') options.onUnavailable(unavailable);
    };
    const url=new URL('index.html',base);url.searchParams.set('view',options.view);url.searchParams.set('locale',options.lang);url.searchParams.set('theme',options.theme);
    if(options.source)url.searchParams.set('source',options.source);
    if(options.view==='usage')url.searchParams.set('tab',options.usageTab || 'usage');
    if(options.groupEditor)url.searchParams.set('groupEditor','1');
    const locationProxy=new Proxy(url,{get(target,key){if(key==='reload')return ()=>host.magpieReload();const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;},set(target,key,value){return Reflect.set(target,key,value,target);}});
    const attrs=(element,property)=>{
      const descriptor=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element),property);
      if(!descriptor?.set || !descriptor.get)return element;
      Object.defineProperty(element,property,{configurable:true,get:()=>descriptor.get.call(element),set:value=>descriptor.set.call(element,new URL(String(value),base).href)});
      return element;
    };
    const makeElement=(tag,...args)=>{
      const node=document.createElement(tag,...args);
      if(tag.toLowerCase()==='img' || tag.toLowerCase()==='script')attrs(node,'src');
      if(tag.toLowerCase()==='link')attrs(node,'href');
      if(tag.toLowerCase()==='a'){
        const descriptor=Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype,'href');
        Object.defineProperty(node,'href',{get:()=>descriptor.get.call(node),set:value=>{const target=new URL(String(value),base);if(target.origin===location.origin && target.pathname.startsWith('/api/'))target.pathname='/api/magpie/native/'+target.pathname.slice(5);descriptor.set.call(node,target.href);}});
        const click=node.click.bind(node);node.click=()=>{if(own.SVC_MAGPIE_SNAPSHOT && node.href.includes('/api/'))return;click();};
      }
      return node;
    };
    const docProps={};
    const doc=new Proxy(docProps,{get(target,key){
      if(Object.prototype.hasOwnProperty.call(target,key))return Reflect.get(target,key);
      if(key==='body')return body;if(key==='head')return head;if(key==='documentElement')return html;
      if(key==='baseURI'||key==='URL')return url.href;if(key==='readyState')return ready;
      if(key==='currentScript')return {src:base+'start.js'};
      if(key==='activeElement')return root.activeElement || body;
      if(key==='styleSheets')return [sheet.sheet].filter(Boolean);
      if(key==='scripts')return [];
      if(key==='hidden')return document.hidden;
      if(key==='querySelector')return selector=>root.querySelector(selector==='body'?'.mp-native-body':selector==='html'||selector===':root'?'.mp-native-html':selector);
      if(key==='querySelectorAll')return selector=>root.querySelectorAll(selector);
      if(key==='getElementById')return id=>root.querySelector('#'+CSS.escape(id));
      if(key==='createElement')return makeElement;
      if(key==='addEventListener')return (...args)=>root.addEventListener(...args);
      if(key==='removeEventListener')return (...args)=>root.removeEventListener(...args);
      if(key==='dispatchEvent')return e=>root.dispatchEvent(e);
      const value=Reflect.get(document,key,document);return typeof value==='function'?value.bind(document):value;
    }});
    const local=new Proxy(localStorage,{get(target,key){if(['getItem','setItem','removeItem'].includes(key))return (name,...args)=>target[key]('svc-native:'+name,...args);const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;},set(target,key,value){target.setItem('svc-native:'+String(key),value);return true;}});
    const scopedHistory={state:null,replaceState(state,_,next){this.state=state;if(next)url.href=new URL(next,url).href;},pushState(state,_,next){this.replaceState(state,_,next);}};
    const scope=new Proxy(own,{has(target,key){return key!=='scope' && (key in target || key in window);},get(target,key){if(key===Symbol.unscopables)return undefined;if(key in target)return target[key];return Reflect.get(window,key,window);},set(target,key,value){target[key]=value;return true;}});
    Object.assign(own,{window:scope,self:scope,globalThis:scope,parent:window,top:scope,document:doc,location:locationProxy,history:scopedHistory,localStorage:local,fetch:(input,options={})=>{const controller=new AbortController();requests.add(controller);return rawFetch(input,{...options,signal:options.signal?AbortSignal.any([options.signal,controller.signal]):controller.signal}).finally(()=>requests.delete(controller));},
      SVC_ASSET_BASE:base,
      Image:function(...args){return attrs(new window.Image(...args),'src');},
      queueMicrotask:window.queueMicrotask.bind(window),scrollTo:window.scrollTo.bind(window),scrollBy:window.scrollBy.bind(window),
      getComputedStyle:window.getComputedStyle.bind(window),matchMedia:window.matchMedia.bind(window),getSelection:window.getSelection.bind(window),
      addEventListener(type,fn,opt){
        // Native click handlers inspect the clicked node (including inside menus).
        // The window relay loses that target, so listen inside the component.
        if(type==='click'){
          root.addEventListener(type,fn,opt);listeners.push(()=>root.removeEventListener(type,fn,opt));return;
        }
        eventWindow.addEventListener(type,fn,opt);
        if(!['message','load'].includes(type)){const relay=()=>eventWindow.dispatchEvent(new Event(type));window.addEventListener(type,relay,opt);listeners.push(()=>window.removeEventListener(type,relay,opt));}
      },
      removeEventListener(type,...args){(type==='click'?root:eventWindow).removeEventListener(type,...args);},dispatchEvent:e=>eventWindow.dispatchEvent(e),
      setTimeout(fn,ms,...args){const id=window.setTimeout(()=>{timers.delete(id);if(!disposed)fn(...args);},ms);timers.add(id);return id;},clearTimeout(id){timers.delete(id);window.clearTimeout(id);},
      setInterval(fn,ms,...args){const id=window.setInterval(()=>{if(!disposed)fn(...args);},ms);intervals.add(id);return id;},clearInterval(id){intervals.delete(id);window.clearInterval(id);},
      requestAnimationFrame(fn){const id=window.requestAnimationFrame(time=>{rafs.delete(id);if(!disposed)fn(time);});rafs.add(id);return id;},cancelAnimationFrame(id){rafs.delete(id);window.cancelAnimationFrame(id);},
    });
    const visible=()=>root.dispatchEvent(new Event('visibilitychange'));
    document.addEventListener('visibilitychange',visible);listeners.push(()=>document.removeEventListener('visibilitychange',visible));
    host.magpieControl=message=>{
      if(message.type==='svc-magpie-theme'){options.theme=message.theme;html.dataset.theme=message.theme;tokens(host);}
      if(options.view==='usage' && message.type==='svc-magpie-usage-tab'){
        const tab=root.getElementById('usageTab')?.querySelector(`button[data-seg="${CSS.escape(message.tab)}"]`);
        if(tab && !tab.classList.contains('on')){
          own.closeProtoMenu?.();
          tab.click();
        }
      }
      eventWindow.dispatchEvent(new MessageEvent('message',{origin:location.origin,source:window,data:message}));
    };
    host.magpieDispose=()=>{disposed=true;requests.forEach(controller=>controller.abort());timers.forEach(clearTimeout);intervals.forEach(clearInterval);rafs.forEach(cancelAnimationFrame);listeners.forEach(off=>off());};
    host.magpieReload=()=>window.mountSvcMagpie(host,options);
    // Lazy helpers execute in the same component lexical environment as app.js,
    // just as their free identifiers resolve to the upstream window's globals.
    own.__svcModuleText=async name=>{
      const path=new URL(name,base);if(path.origin!==location.origin || !path.href.startsWith(base))throw new Error('Unsupported Magpie module');
      let source=(await text(path.href)).replace(/\bimport\s*\(/g,'__svcImport(').replace(/import\.meta\.url/g,JSON.stringify(path.href)).replaceAll('url(icons/','url('+base+'icons/');
      const exports=[...source.matchAll(/\bexport\s+(?:async\s+)?function\s+([\w$]+)/g)].map(m=>m[1]);
      source=source.replace(/\bexport\s+(?=(?:async\s+)?function\s)/g,'');
      return '(()=>{'+source+'\n;return {'+exports.join(',')+'};})()';
    };
    let bridge='';
    const chunks=code.map((source,index)=>{
      const name=scripts[index].split('?')[0];
      const declared=[...source.matchAll(/^(?:async )?function ([A-Za-z_$][\w$]*)\s*\(/gm)].map(m=>m[1]);
      bridge+=declared.map(name=>`window.${name}=${name};`).join('\n')+'\n';
      let transformed=source.replace(/\bimport\s*\(/g,'__svcImport(').replaceAll('url(icons/','url('+base+'icons/');
      if(name==='snapshot.js') transformed=transformed.replace('window.SVC_MAGPIE_SNAPSHOT = null;','window.SVC_MAGPIE_SNAPSHOT = window.SVC_MAGPIE_SNAPSHOT || null;');
      return name==='start.js'?bridge+'\n'+transformed:transformed;
    });
    const modules=new Map();own.__svcModules=modules;
    const program=`with(scope){return (async function(){
      async function __svcImport(name){if(!window.__svcModules.has(name))window.__svcModules.set(name,window.__svcModuleText(name).then(source=>eval(source)));return window.__svcModules.get(name);}
      ${chunks.join('\n;\n')}
      window.__svcReady=true;
    }).call(scope);}`;
    try {
      await new Function('scope',program)(scope);
      ready='interactive';root.dispatchEvent(new Event('DOMContentLoaded'));ready='complete';eventWindow.dispatchEvent(new Event('load'));
      await Promise.resolve();host.dispatchEvent(new Event('magpie-ready'));
      return host;
    } catch(error){host.magpieDispose();throw error;}
  };
})();

'use strict';
(function () {
  const C = window.CASE;
  const app = document.getElementById('app');
  if (!C) { app.innerHTML = '<div class="boot">Не удалось загрузить дело. Обновите страницу.</div>'; return; }

  /* ---------- obfuscation (mirrors build.py) ---------- */
  const enc = new TextEncoder(), dec = new TextDecoder();
  function fnv1a(s, h = 0x811c9dc5) {
    for (const b of enc.encode(s)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
    return h >>> 0;
  }
  const blobCache = new Map();
  function open_(blob) {
    if (blobCache.has(blob)) return blobCache.get(blob);
    const bin = atob(blob.slice(8));
    const out = new Uint8Array(bin.length);
    let x = fnv1a(C.salt + blob.slice(0, 8)) || 0x9e3779b9;
    for (let i = 0; i < bin.length; i++) {
      x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
      out[i] = bin.charCodeAt(i) ^ (x >>> 24);
    }
    const v = JSON.parse(dec.decode(out));
    blobCache.set(blob, v);
    return v;
  }
  const hex8 = n => n.toString(16).padStart(8, '0');

  /* ---------- case data ---------- */
  const META = open_(C.meta);
  const LOCS = C.locations.map(l => Object.assign({ id: l.id, visit: l.visit || [], call: l.call || [] }, open_(l.b), l.lookup ? { lookup: open_(l.lookup) } : null));
  const LOC = new Map(LOCS.map(l => [l.id, l]));
  const BRIEF = C.briefing ? open_(C.briefing) : null;
  // one continuous case: chapters[0] holds the materials and hints, `final` holds the one answer sheet
  const CASE1 = C.chapters[0];
  document.title = META.title;

  const versionFor = (loc, mode) => (loc[mode][0] ? loc[mode][0].from : 0);
  function content(loc, mode, ver) {
    const v = ver && loc[mode].find(e => e.from === ver);
    if (v) return open_(v.b);
    const list = META.filler[mode];
    return { text: list[fnv1a(loc.id + mode) % list.length], dead: true };
  }

  /* ---------- storage ---------- */
  const store = {
    get(k, d) { try { const v = localStorage.getItem('sd:' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('sd:' + k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
    del(k) { try { localStorage.removeItem('sd:' + k); } catch (e) { /* ignore */ } }
  };
  const rnd = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');
  const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), b => ALPHABET[b % ALPHABET.length]).join('');

  const params = new URLSearchParams(location.search);
  const BROKERS = params.get('broker')
    ? params.getAll('broker').join(',').split(',').filter(Boolean)
    : ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
  const PREFIX = 'sdet/v1';

  let myId = store.get('pid') || rnd(10);
  store.set('pid', myId);
  let myName = store.get('name', '');
  let room = null;               // 4-letter code
  let events = new Map();        // id -> event
  let S = null;                  // folded state

  /* ---------- events & state ---------- */
  const TYPES = ['join', 'start', 'brief', 'open', 'query', 'help', 'submit', 'draft', 'mark', 'reveal', 'note'];
  const NOTE_MAX = 140;
  function valid(e) {
    return e && typeof e.id === 'string' && /^[\w.\-]{1,80}$/.test(e.id) && Number.isInteger(e.lc) && e.lc > 0 && e.lc < 1e9 &&
      typeof e.by === 'string' && e.by.length <= 24 && TYPES.includes(e.type);
  }
  const cmp = (a, b) => a.lc - b.lc || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const rank = e => `${String(e.lc).padStart(10, '0')}|${e.by}|${JSON.stringify(e, Object.keys(e).sort())}`;
  // drafts, score marks and the team's own notes are editable: the newest write wins; everything else is write-once
  const editable = e => e.type === 'draft' || e.type === 'mark' || e.type === 'note';
  const maxLc = () => { let m = 0; for (const e of events.values()) if (e.lc > m) m = e.lc; return m; };

  const questionsOf = () => C.final.questions.map(q => open_(q.b));
  const maxLen = q => (q.long ? 4000 : 1200);
  // the surnames shown were changed after the answers were written: typed words go back to the old ones for matching
  if (META.alias) {
    const M0 = window.Match, rules = META.alias.map(([n, o]) => [new RegExp('(^|[^а-яё])' + n + '[а-яё]{0,3}', 'gi'), '$1' + o]);
    rules.push([/(^|[^а-яё])[еэ]лен(а|у|ы|е|ой)(?![а-яё])/gi, '$1хелен$2'], [/(^|[^а-яё])юрием(?![а-яё])/gi, '$1ульрихом'],
      [/(^|[^а-яё])юрия(?![а-яё])/gi, '$1ульриха'], [/(^|[^а-яё])юрию(?![а-яё])/gi, '$1ульриху'], [/(^|[^а-яё])юрий(?![а-яё])/gi, '$1ульрих']);
    const old = t => rules.reduce((s, [r, o]) => s.replace(r, o), String(t || ''));
    window.Match = Object.assign({}, M0, { score: (t, els) => M0.score(old(t), els), lookup: (q, entries) => M0.lookup(old(q), entries) });
  }
  // the lighter game: questions left out (by index, so shared drafts stay in place) and places that only served them
  const SIDE_Q = new Set(META.side?.q || []), SIDE_L = new Set(META.side?.loc || []);
  const mainQuestion = ref => !SIDE_Q.has(+String(ref).split('.')[0]);
  const LIGHT = 'Игра упрощена: в бланке остались только главные вопросы. Если поездка уводит в боковую ветку, это будет написано прямо под ней, и дальше по этой нитке можно не ходить. Всё найденное и написанное сохранилось.';
  // per question, per scoring element. An element marked "anywhere" counts when any one answer of the sheet
  // says it; answers are matched one by one, never glued together.
  function scoreSheet(texts) {
    const qs = questionsOf(), all = qs.flatMap(q => q.elements.filter(e => e.anywhere));
    const found = new Set();
    for (const t of new Set(texts)) {
      const left = all.filter(e => !found.has(e));
      if (t && left.length) window.Match.score(t, left).forEach((ok, n) => { if (ok) found.add(left[n]); });
    }
    return qs.map((q, i) => {
      const own = window.Match.score(texts[i] || '', q.elements.filter(e => !e.anywhere));
      let n = 0;
      // "elsewhere": stricter words under which another question's answer counts for this element too
      return q.elements.map(e => (e.anywhere ? found.has(e) : own[n++] ||
        (!!e.elsewhere && texts.some((t, j) => j !== i && t && window.Match.score(t, [Object.assign({}, e, { any: e.elsewhere, exact: [], never: (e.never || []).concat(e.elsewhereNever || []) })])[0]))));
    });
  }
  // a pool of single-step nudges; the game picks one itself, never about something already opened
  const HINTS = open_(CASE1.hints);
  const HINT = new Map(HINTS.map(x => [x.id, x]));
  const HINT_LIMIT = 8;
  function pickHint() {
    const open = new Set(S.opens.map(o => o.loc.id));
    for (const r of S.queries) if (r.hit) open.add(`${r.loc.id}.${r.loc.lookup.entries.indexOf(r.hit)}`);
    const taken = new Set(S.hints.values());
    const ready = x => (x.after || []).every(id => open.has(id));
    // what the team has already written down correctly on the sheet counts as understood
    const qs = questionsOf();
    const hits = scoreSheet(qs.map((q, i) => draftText('f', i)));
    const known = x => (x.e || []).length > 0 && x.e.every(r => { const [i, k] = r.split('.'); return hits[i] && hits[i][k]; });
    const aside = x => ((x.e || []).length > 0 && !x.e.some(mainQuestion)) || ((x.need || []).length > 0 && x.need.every(id => SIDE_L.has(id)));
    const left = HINTS.filter(x => !taken.has(x.id) && !known(x) && !aside(x));
    // first the next step the team has a lead to, then any unopened step, then what to compare
    const leads = left.filter(x => x.need && x.need.some(id => !open.has(id)));
    return leads.find(ready) || leads[0] || left.find(x => !x.need && ready(x)) || null;
  }
  // automatic check of one submission: per question, per scoring element
  const checked = new Map();
  function check(key, ans) {
    const sig = key + JSON.stringify(ans);
    if (!checked.has(sig)) checked.set(sig, scoreSheet(questionsOf().map((q, i) => ans[i] || '')));
    return checked.get(sig);
  }

  function fold() {
    const s = { players: [], names: new Map(), started: false, briefed: false, solved: null, hints: new Map(), opens: [], openById: new Map(),
      queries: [], queryById: new Map(), drafts: {}, marks: {}, notes: [], reveal: false, allSips: new Set(), over: false };
    for (const e of Array.from(events.values()).sort(cmp)) {
      if (e.type === 'join') {
        if (!s.names.has(e.by)) { s.players.push(e.by); }
        s.names.set(e.by, String(e.name || '?').slice(0, 20));
      } else if (e.type === 'start') s.started = true;
      else if (e.type === 'brief') s.briefed = true;
      else if (e.type === 'open') {
        const loc = LOC.get(e.loc);
        if (!loc || (e.mode !== 'visit' && e.mode !== 'call') || (e.ver && !loc[e.mode].some(v => v.from === e.ver))) continue;
        // every address is visited or phoned once; a second phone doing it at the same moment changes nothing
        if (s.opens.some(p => p.loc === loc)) continue;
        const o = { ev: e, loc, mode: e.mode, ver: e.ver, body: content(loc, e.mode, e.ver), drinker: null };
        o.empty = !!o.body.dead && !o.body.free;
        if (o.empty && s.players.length) {
          // random, but the same on every phone: it depends only on the room and the address
          o.drinker = s.players[fnv1a(`${room}|${loc.id}`) % s.players.length];
        }
        s.opens.push(o); s.openById.set(e.id, o);
      } else if (e.type === 'query') {
        const loc = LOC.get(e.loc);
        if (!loc || !loc.lookup || typeof e.q !== 'string') continue;
        const hit = window.Match.lookup(e.q, loc.lookup.entries);
        const r = { ev: e, loc, q: e.q.slice(0, 80), hit };
        s.queries.push(r); s.queryById.set(e.id, r);
      } else if (e.type === 'help') {
        // e.n is the number of the hint in this game: two phones asking at once write the same one
        if (!(e.n >= 1 && e.n <= HINT_LIMIT) || !HINT.has(e.hint)) continue;
        s.hints.set(e.n, e.hint);
        s.allSips.add(e.id);
      } else if (e.type === 'note') {
        // one event per note: an edit or a deletion replaces it
        if (!e.del && typeof e.text === 'string' && typeof e.who === 'string' && Number.isInteger(e.born)) s.notes.push(e);
      } else if (e.type === 'draft') {
        if (typeof e.text === 'string') s.drafts[`${e.ch}-${e.i}`] = e;
      } else if (e.type === 'mark') s.marks[`${e.ch}-${e.i}-${e.k}`] = !!e.v;
      else if (e.type === 'submit') {
        if (e.ch !== 'f' || s.solved || !Array.isArray(e.ans) || !e.ans.every(a => typeof a === 'string')) continue;
        // nothing is judged here: marks and penalties appear only on the score screen
        s.solved = { ev: e, ans: e.ans, auto: check('f', e.ans) };
      }
      else if (e.type === 'reveal') s.reveal = true;
    }
    s.over = !!s.solved;
    s.notes.sort((a, b) => b.born - a.born || (a.id < b.id ? -1 : 1));
    return s;
  }
  S = fold();

  const nameOf = id => S.names.get(id) || 'Кто-то';
  const eventsKey = () => `ev:${C.gid}:${room}`;
  const persist = () => store.set(eventsKey(), Array.from(events.values()));

  /* returns: 'new' | 'same' | 'stale' (incoming is the losing duplicate) */
  function merge(e) {
    const have = events.get(e.id);
    if (!have) { events.set(e.id, e); return 'new'; }
    const a = rank(e), b = rank(have);
    if (a === b) return 'same';
    if (editable(e) ? a > b : a < b) { events.set(e.id, e); return 'new'; }
    return 'stale';
  }

  let changeQueued = false, heavy = false;
  const fresh = [];              // ids waiting to be announced
  function changed(type) {
    if (type !== 'draft') heavy = true;   // typing must not redraw the whole app
    if (changeQueued) return;
    changeQueued = true;
    setTimeout(() => {
      changeQueued = false;
      persist();
      S = fold();
      const ids = fresh.splice(0);
      if (heavy) refresh();
      heavy = false;
      syncDrafts();
      announce(ids);
    }, 30);
  }

  function emit(ev) {
    ev.lc = maxLc() + 1; ev.by = myId;
    if (events.has(ev.id)) return false;
    events.set(ev.id, ev);
    publish(ev);
    fresh.push(ev.id);
    persist();
    S = fold();
    changed(ev.type);
    return true;
  }
  // write or overwrite an editable event (draft text, score mark)
  function put(ev) {
    const have = events.get(ev.id);
    ev.lc = Math.max(maxLc(), have ? have.lc : 0) + 1; ev.by = myId;
    events.set(ev.id, ev);
    publish(ev);
    persist();
    S = fold();
    changed(ev.type);
  }

  /* ---------- sync ---------- */
  let links = [];                // {url, client, up}
  let topicBase = '';
  let live = false;              // announce incoming events (false during the initial download)
  let synced = false, syncTimer = null, syncWaiters = [];

  function markSynced() {
    synced = true; live = true;
    syncWaiters.splice(0).forEach(f => f());
    updateConn();
  }
  const whenSynced = ms => new Promise(res => {
    if (synced) return res(true);
    const t = setTimeout(() => res(false), ms);
    syncWaiters.push(() => { clearTimeout(t); res(true); });
  });
  function bumpSync() {
    if (synced) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(markSynced, 1200);
  }

  function publish(ev, except) {
    for (const l of links) {
      if (l !== except && l.client && l.client.connected) {
        l.client.publish(`${topicBase}/e/${ev.id}`, JSON.stringify(ev), { qos: 1, retain: true });
      }
    }
  }

  function startLink(l) {
    const client = window.mqtt.connect(l.url, {
      clientId: 'sd_' + rnd(14), clean: true, keepalive: 20, reconnectPeriod: 2500, connectTimeout: 8000, resubscribe: false
    });
    l.client = client;
    client.on('connect', () => {
      l.up = true; updateConn();
      client.subscribe(`${topicBase}/e/#`, { qos: 1 }, err => {
        if (err || l.client !== client) return;
        bumpSync();
        // let retained events arrive first, then offer everything we have
        setTimeout(() => {
          if (l.client !== client || !client.connected) return;
          for (const ev of events.values()) client.publish(`${topicBase}/e/${ev.id}`, JSON.stringify(ev), { qos: 1, retain: true });
        }, 900);
      });
    });
    client.on('message', (topic, payload) => {
      if (l.client !== client) return;
      let ev;
      try { ev = JSON.parse(payload.toString()); } catch (e) { return; }
      if (!valid(ev) || topic !== `${topicBase}/e/${ev.id}`) return;
      bumpSync();
      const r = merge(ev);
      if (r === 'new') {
        publish(ev, l);                      // bridge to the other broker
        if (live) fresh.push(ev.id);
        changed(ev.type);
      } else if (r === 'stale') {
        client.publish(topic, JSON.stringify(events.get(ev.id)), { qos: 1, retain: true });
      }
    });
    const down = () => { if (l.client === client && l.up) { l.up = false; updateConn(); } };
    client.on('close', down);
    client.on('offline', down);
    client.on('error', () => { /* reconnect handles it */ });
  }
  function stopLink(l) {
    const c = l.client; l.client = null; l.up = false;
    if (c) { try { c.end(true); } catch (e) { /* ignore */ } }
  }
  function connect() {
    disconnect();
    topicBase = `${PREFIX}/${hex8(fnv1a(C.gid + '|' + room))}${hex8(fnv1a(room + '#' + C.gid))}`;
    synced = false; live = false;
    links = BROKERS.map(url => ({ url, client: null, up: false }));
    links.forEach(startLink);
    updateConn();
  }
  function disconnect() { links.forEach(stopLink); links = []; clearTimeout(syncTimer); }
  function reconnectAll() {
    if (!room) return;
    links.forEach(l => { stopLink(l); startLink(l); });
    updateConn();
  }
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); typing.forEach((t, k) => { const [key, i] = k.split('-'); flushDraft(key, +i); }); }
    else if (hiddenAt && Date.now() - hiddenAt > 4000) { hiddenAt = 0; reconnectAll(); }
  });
  window.addEventListener('online', reconnectAll);
  window.addEventListener('offline', () => { links.forEach(l => { stopLink(l); }); updateConn(); });
  window.addEventListener('pageshow', e => { if (e.persisted) reconnectAll(); });
  window.addEventListener('storage', e => {          // two tabs on one phone
    if (room && e.key === 'sd:' + eventsKey() && e.newValue) {
      for (const ev of JSON.parse(e.newValue)) if (valid(ev) && merge(ev) === 'new') changed(ev.type);
    }
  });

  /* ---------- DOM helpers ---------- */
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const k in attrs || {}) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid);
    return el;
  }
  const paras = text => String(text || '').split(/\n{2,}/).map(p => h('p', null, p));
  const norm = s => String(s).toLowerCase().replace(/ё/g, 'е').trim();
  const overlays = document.getElementById('overlays');
  const notices = document.getElementById('notices');

  function picture(src, alt) {
    return h('button', { class: 'photo', type: 'button', onclick: () => viewImage(src) },
      h('img', { src, alt: alt || 'Фото', loading: 'lazy' }), h('span', null, 'Увеличить'));
  }
  // illustration (not a clue): absent or unloadable means no picture at all
  const art = (src, cls) => (src ? h('img', { class: 'art ' + cls, src, alt: '', loading: 'lazy', decoding: 'async', onerror: e => e.target.remove() }) : null);
  function viewImage(src) {
    const img = h('img', { src, alt: '' });
    const box = h('div', { class: 'viewer-scroll' }, img);
    img.addEventListener('click', ev => {
      const r = img.getBoundingClientRect();
      const fx = (ev.clientX - r.left) / r.width, fy = (ev.clientY - r.top) / r.height;
      const zoomed = img.classList.toggle('zoomed');
      if (zoomed) { box.scrollLeft = fx * img.offsetWidth - box.clientWidth / 2; box.scrollTop = fy * img.offsetHeight - box.clientHeight / 2; }
    });
    const v = h('div', { class: 'viewer' }, box, h('button', { class: 'btn viewer-close', onclick: () => v.remove() }, 'Закрыть'));
    overlays.append(v);
  }

  function dialog(title, text, okLabel, onOk, opts = {}) {
    const close = () => wrap.remove();
    const wrap = h('div', { class: 'dialog-wrap', onclick: e => { if (e.target === wrap) close(); } },
      h('div', { class: 'dialog', role: 'dialog' },
        h('h3', null, title), text ? h('p', null, text) : null,
        h('div', { class: 'row' },
          opts.noCancel ? null : h('button', { class: 'btn ghost', onclick: close }, opts.cancelLabel || 'Отмена'),
          h('button', { class: 'btn primary', 'data-ok': true, onclick: () => { close(); onOk && onOk(); } }, okLabel))));
    overlays.append(wrap);
  }

  function notice(kind, nodes, { ttl, onclick, key } = {}) {
    if (key) notices.querySelector(`[data-key="${key}"]`)?.remove();
    const n = h('div', { class: 'notice ' + kind, 'data-key': key }, h('div', { class: 'notice-body' }, nodes),
      h('button', { class: 'notice-x', 'aria-label': 'Закрыть', onclick: e => { e.stopPropagation(); n.remove(); } }, '×'));
    n.addEventListener('click', () => { n.remove(); onclick && onclick(); });
    notices.append(n);
    while (notices.children.length > 2) (notices.querySelector('.toast') || notices.firstElementChild).remove();
    if (ttl) setTimeout(() => n.remove(), ttl);
    return n;
  }
  const toast = (text, onclick) => notice('toast', text, { ttl: 3500, onclick });

  /* ---------- announcements ---------- */
  function announce(ids) {
    for (const id of ids) {
      const e = events.get(id);
      if (!e) continue;
      const mine = e.by === myId;
      const who = nameOf(e.by);
      if (e.type === 'join') { if (!mine) toast(`${who} в игре`); }
      else if (e.type === 'note') { if (!mine && !e.del && e.born === e.lc) toast(`${who}: новая версия на доске`, () => goTab('log', true)); }
      else if (e.type === 'open') {
        const o = S.openById.get(id);
        if (!o) continue;
        const action = `${who} ${o.mode === 'visit' ? 'поехал(а)' : 'позвонил(а)'}: ${o.loc.name}`;
        if (!mine) {
          if (!o.drinker) toast(action, () => openPlace(o.loc.id, id));
          if (ui.tab !== 'log') { ui.unread++; updateBadges(); }
        }
        if (o.drinker) {
          const meDrinks = o.drinker === myId;
          notice('sip' + (meDrinks ? ' me' : ''), [
            h('small', null, mine ? `Тупик · ${o.loc.name}` : `${action}. Тупик`),
            h('strong', null, meDrinks ? 'Глоток делаешь ты!' : `Глоток делает ${nameOf(o.drinker)}`)
          ], { ttl: meDrinks ? 12000 : 4000, key: 'sip-' + id, onclick: mine ? null : () => openPlace(o.loc.id, id) });
        }
      } else if (e.type === 'query') {
        const r = S.queryById.get(id);
        if (r && !mine) toast(`${who} запрашивает «${r.q}»: ${r.hit ? 'есть ответ' : 'без результата'}`, () => openPlace(r.loc.id));
      } else if (e.type === 'help') {
        notice('sip all', [h('small', null, `${mine ? 'Вы открыли' : who + ' открывает'} подсказку`), h('strong', null, 'Все делают по глотку!')], { ttl: 8000, key: 'all-' + id });
        if (!mine) goTab('case');
      } else if (e.type === 'submit') {
        if (!S.solved || S.solved.ev.by !== e.by) continue;
        closeSheet();
        goTab('case', true);
        notice('good', [h('small', null, `${who} отвечает за команду`), h('strong', null, 'Обвинение предъявлено')], { ttl: 6000, key: 'ok' });
      } else if (e.type === 'start' || e.type === 'brief' || e.type === 'reveal') {
        closeSheet();
        goTab('case', e.type !== 'reveal');
        const what = { start: 'начинает игру', brief: 'открывает дело', reveal: 'открывает результаты' }[e.type];
        if (!mine) toast(`${who}: ${what}`);
      }
    }
  }

  /* ---------- screens ---------- */
  const ui = { screen: '', tab: 'case', unread: 0, caseSig: '', q: '', cat: '', district: '', logQ: '', sect: new Set(), openDetails: new Set(), expanded: new Set(), lookup: {}, details: false };

  function refresh() {
    const want = !room || !S.names.has(myId) ? 'welcome' : !S.started ? 'lobby' : BRIEF && !S.briefed ? 'briefing' : 'game';
    if (want !== ui.screen) {
      ui.screen = want;
      if (want === 'welcome') renderWelcome();
      else if (want === 'lobby') renderLobby();
      else if (want === 'briefing') renderBriefing();
      else renderGame();
      return;
    }
    if (want === 'lobby') renderLobbyPlayers();
    if (want === 'game') {
      renderCase(); renderList(); renderLog(); renderNotes(); mapUpdate(); updateHeader(); renderSheet(); updateSheetBar();
    }
  }

  function goTab(tab, top) {
    if (ui.screen !== 'game') return;
    ui.tab = tab;
    store.set('tab', tab);
    for (const s of app.querySelectorAll('.tab')) s.hidden = s.dataset.tab !== tab;
    for (const b of app.querySelectorAll('nav button')) b.classList.toggle('on', b.dataset.tab === tab);
    if (tab === 'log') { ui.unread = 0; renderLog(); }
    if (tab === 'map') mapShow();
    if (top) app.querySelector(`.tab[data-tab="${tab}"]`).scrollTop = 0;
    updateBadges();
  }
  function updateBadges() {
    const b = app.querySelector('nav button[data-tab="log"] .badge');
    if (b) { b.textContent = ui.unread > 9 ? '9+' : ui.unread; b.hidden = !ui.unread; }
  }
  function updateConn() {
    const up = links.filter(l => l.up).length;
    for (const el of document.querySelectorAll('.conn')) {
      el.className = 'conn ' + (up === 0 ? 'off' : 'on');
      el.querySelector('span').textContent = up === 0 ? 'нет связи' : 'на связи';
      el.title = `Серверов на связи: ${up} из ${links.length}`;
    }
  }
  const connBadge = () => h('div', { class: 'conn off' }, h('i'), h('span', null, 'нет связи'));

  /* ----- welcome ----- */
  function renderWelcome() {
    const linkCode = (params.get('room') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    const nameIn = h('input', { id: 'name', maxlength: 20, placeholder: 'Ваше имя', value: myName, autocomplete: 'off' });
    const codeIn = h('input', { id: 'code', maxlength: 4, placeholder: 'КОД', value: linkCode, autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' });
    const status = h('p', { class: 'status' });
    let busy = false;
    const name = () => {
      const v = nameIn.value.trim().slice(0, 20);
      if (!v) { status.textContent = 'Сначала введите имя.'; nameIn.focus(); return null; }
      myName = v; store.set('name', v); return v;
    };
    const lock = (on, text) => {
      busy = on; status.textContent = text || '';
      for (const b of box.querySelectorAll('button')) b.disabled = on;
    };
    async function create() {
      if (busy || !name()) return;
      lock(true, 'Создаём комнату…');
      enterRoom(newCode());
      await whenSynced(7000);
      if (events.size && !S.names.has(myId)) { enterRoom(newCode()); await whenSynced(5000); }
      lock(false);
      join();
    }
    async function joinCode() {
      if (busy || !name()) return;
      const code = codeIn.value.toUpperCase().trim();
      if (!/^[A-Z]{4}$/.test(code)) { status.textContent = 'Код комнаты: 4 латинские буквы.'; return; }
      lock(true, 'Ищем игру…');
      enterRoom(code);
      const ok = await whenSynced(9000);
      lock(false);
      const found = Array.from(events.values()).some(e => e.type === 'join');
      if (found) return join();
      dialog(ok ? 'Игра не найдена' : 'Нет связи с сервером',
        ok ? `В комнате ${code} пока никого нет. Проверьте код. Если создатель игры только что вошёл, попробуйте ещё раз.`
          : 'Проверьте интернет и попробуйте ещё раз.',
        'Всё равно войти', join, { cancelLabel: 'Назад' });
    }
    function join() {
      if (S.names.has(myId)) return refresh();
      const twin = S.players.find(p => norm(S.names.get(p)) === norm(myName));
      const fresh_ = () => { emit({ id: 'j-' + myId, type: 'join', name: myName }); refresh(); };
      if (!twin) return fresh_();
      dialog(`«${S.names.get(twin)}» уже в игре`, 'Это вы (например, открыли игру в другом браузере)?', 'Да, это я',
        () => { myId = twin; store.set('pid', myId); refresh(); }, { cancelLabel: 'Нет, тёзка' });
      const cancel = overlays.lastElementChild.querySelector('.ghost');
      cancel.addEventListener('click', () => { myName += ' 2'; store.set('name', myName); fresh_(); });
    }
    const box = h('div', { class: 'welcome' },
      h('div', { class: 'stamp' }, 'Дело'),
      h('h1', null, META.title),
      h('p', { class: 'sub' }, 'Детектив на всю компанию: у каждого свой телефон, расследование одно.'),
      h('label', { for: 'name' }, 'Как вас зовут?'), nameIn,
      linkCode
        ? [h('button', { class: 'btn primary big', onclick: joinCode }, `Войти в игру ${linkCode}`), h('div', { hidden: true }, codeIn),
          h('button', { class: 'btn link', onclick: () => { history.replaceState(null, '', urlWith(null)); params.delete('room'); renderWelcome(); } }, 'Другая игра')]
        : [h('button', { class: 'btn primary big', onclick: create }, 'Создать игру'),
          h('div', { class: 'or' }, 'или войти по коду'),
          h('div', { class: 'row join' }, codeIn, h('button', { class: 'btn', onclick: joinCode }, 'Войти'))],
      status);
    app.replaceChildren(box);
  }

  function urlWith(code) {
    const u = new URL(location.href);
    if (code) u.searchParams.set('room', code); else u.searchParams.delete('room');
    u.hash = '';
    return u.toString();
  }
  function enterRoom(code) {
    room = code;
    events = new Map();
    for (const e of store.get(eventsKey(), [])) if (valid(e)) events.set(e.id, e);
    S = fold();
    store.set('room:' + C.gid, code);
    history.replaceState(null, '', urlWith(code));
    params.set('room', code);
    connect();
  }
  function leaveRoom() {
    disconnect();
    store.del('room:' + C.gid);
    history.replaceState(null, '', urlWith(null));
    params.delete('room');
    room = null; events = new Map(); S = fold();
    overlays.replaceChildren(); notices.replaceChildren();
    ui.screen = ''; ui.tab = 'case'; ui.unread = 0; mapReset();
    refresh();
  }

  /* ----- lobby & invite ----- */
  function invite() {
    const link = urlWith(room);
    const qr = window.qrcode(0, 'M');
    qr.addData(link); qr.make();
    const qrBox = h('div', { class: 'qr' });
    qrBox.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 8, scalable: true });
    const share = h('button', { class: 'btn', onclick: async () => {
      try {
        if (navigator.share) await navigator.share({ title: META.title, url: link });
        else { await navigator.clipboard.writeText(link); toast('Ссылка скопирована'); }
      } catch (e) { if (e.name !== 'AbortError') dialog('Ссылка на игру', link, 'Ок', null, { noCancel: true }); }
    } }, 'Отправить ссылку');
    return h('div', { class: 'invite' }, h('div', { class: 'code-label' }, 'Код игры'), h('div', { class: 'code' }, room), qrBox, share, tvHint());
  }
  // how to open the read-only board (tv.html) on a television
  function tvHint() {
    const u = new URL('tv.html', location.href);
    const shown = u.host + u.pathname;
    u.search = location.search;                       // keeps room (and ?broker= in local tests)
    u.searchParams.set('room', room);
    return h('div', { class: 'tvhint muted' }, h('b', null, 'Доска на телевизоре'),
      h('p', null, 'Откройте на телевизоре или ноутбуке ', h('span', { class: 'tvurl' }, shown), ' и введите код ', room, '.'),
      h('a', { class: 'btn link', href: u.href, target: '_blank', rel: 'noopener' }, 'Открыть доску здесь'));
  }
  function renderLobby() {
    app.replaceChildren(h('div', { class: 'lobby' },
      h('div', { class: 'lobby-top' }, connBadge(), h('button', { class: 'btn link', onclick: leaveRoom }, 'Выйти')),
      h('h2', null, META.title),
      invite(),
      h('h3', null, 'Следственная группа'),
      h('ul', { class: 'players' }),
      h('button', { class: 'btn primary big', id: 'start', onclick: () => emit({ id: 'start', type: 'start' }) }, 'Начать'),
      h('p', { class: 'muted center' }, 'Начинайте, когда все в списке. Опоздавшие смогут присоединиться позже.')));
    renderLobbyPlayers(); updateConn();
  }
  function renderLobbyPlayers() {
    const ul = app.querySelector('.players');
    if (ul) ul.replaceChildren(...S.players.map(p => h('li', { class: p === myId ? 'me' : '' }, nameOf(p), p === myId ? h('small', null, ' это вы') : null)));
  }
  function roomMenu() {
    const close = () => wrap.remove();
    const wrap = h('div', { class: 'dialog-wrap', onclick: e => { if (e.target === wrap) close(); } },
      h('div', { class: 'dialog tall' }, invite(),
        h('h3', null, 'В игре'),
        h('ul', { class: 'players' }, S.players.map(p => h('li', { class: p === myId ? 'me' : '' }, nameOf(p)))),
        h('div', { class: 'row' },
          h('button', { class: 'btn ghost', onclick: () => dialog('Выйти из игры?', 'Вернуться можно по тому же коду.', 'Выйти', leaveRoom) }, 'Выйти'),
          h('button', { class: 'btn primary', onclick: close }, 'Закрыть'))));
    overlays.append(wrap);
    updateConn();
  }

  /* ----- briefing: read aloud before the game starts ----- */
  const briefText = () => [art(BRIEF.art, 'cover'), art(BRIEF.face, 'face'), paras(BRIEF.text)];
  function renderBriefing() {
    app.replaceChildren(h('div', { class: 'lobby briefing' },
      h('div', { class: 'lobby-top' }, connBadge(), h('button', { class: 'btn link', onclick: leaveRoom }, 'Выйти')),
      h('p', { class: 'kicker' }, 'Прочтите вслух всей командой'),
      h('div', { class: 'paper brief' }, h('h2', null, BRIEF.title), briefText()),
      h('button', { class: 'btn primary big', id: 'brief', onclick: () => emit({ id: 'brief', type: 'brief' }) }, 'Начать расследование')));
    updateConn();
  }

  /* ----- game shell ----- */
  function renderGame() {
    mapReset();
    ui.caseSig = '';
    const navBtn = (tab, label, icon) => {
      const b = h('button', { 'data-tab': tab, onclick: () => goTab(tab, ui.tab === tab) });
      b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`;
      b.append(h('span', null, label), h('em', { class: 'badge', hidden: true }));
      return b;
    };
    app.replaceChildren(
      h('header', null,
        h('div', { class: 'htitle' }, h('b', null, META.title), h('small', { id: 'stage' })),
        connBadge(),
        h('button', { class: 'roombtn', onclick: roomMenu }, room)),
      h('main', null,
        h('section', { class: 'tab', 'data-tab': 'case' }),
        h('section', { class: 'tab', 'data-tab': 'dir' }, buildDirectory()),
        h('section', { class: 'tab', 'data-tab': 'map' }),
        h('section', { class: 'tab', 'data-tab': 'log' }, buildLog())),
      h('div', { id: 'sheetbar' }),
      h('nav', null,
        navBtn('case', 'Дело', '<path d="M3 6h6l2 2h10v12H3z"/>'),
        navBtn('dir', 'Справочник', '<path d="M5 3h13v18H5zM5 7H3m2 5H3m2 5H3M9 8h6M9 12h6"/>'),
        navBtn('map', 'Карта', '<path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3zM9 3v15M15 6v15"/>'),
        navBtn('log', 'Блокнот', '<path d="M6 3h12v18H6zM9 8h6M9 12h6M9 16h4"/>')));
    renderCase(); renderList(); renderLog(); renderNotes(); updateHeader(); updateConn(); updateSheetBar();
    goTab(store.get('tab', 'case'));
  }
  function updateHeader() {
    const el = document.getElementById('stage');
    if (el) el.textContent = S.over ? (S.reveal ? 'Результаты' : 'Разбор дела') : 'Расследование';
  }

  /* ----- answer sheet bar: on every tab until the accusation is made ----- */
  // the reminder counts trips and calls only, never what they brought
  const REMIND_AT = [65, 45];
  function openSheetForm() {
    closeSheet(); goTab('case');
    app.querySelector('#blank')?.scrollIntoView({ block: 'start' });
  }
  function updateSheetBar() {
    const el = document.getElementById('sheetbar');
    if (!el) return;
    if (S.over) { el.replaceChildren(); return; }
    const level = REMIND_AT.find(n => S.opens.length >= n) || 0, seenKey = `remind:${room}`;
    const remind = level > store.get(seenKey, 0);
    el.replaceChildren(...[remind ? h('div', { class: 'remind', role: 'status' },
      h('p', null, `Поездок и звонков уже ${level}+. Напоминаем: дело заканчивается не само, а когда вы отправите бланк. Обсудите всей командой, хватает ли вам ответов.`),
      h('button', { class: 'notice-x', 'aria-label': 'Закрыть напоминание', onclick: () => { store.set(seenKey, level); updateSheetBar(); } }, '×')) : null,
    h('button', { class: 'btn primary', 'data-blank': true, onclick: openSheetForm }, 'Заполнить бланк')].filter(Boolean));
  }

  /* ----- case tab ----- */
  function details(key, summary, body, openByDefault) {
    const d = h('details', { class: 'doc' }, h('summary', null, summary), h('div', { class: 'doc-body' }, body));
    if (ui.openDetails.has(key) || (openByDefault && !ui.openDetails.has('!' + key))) d.open = true;
    d.addEventListener('toggle', () => {
      ui.openDetails.delete(d.open ? '!' + key : key);
      ui.openDetails.add(d.open ? key : '!' + key);
    });
    return d;
  }
  const docCards = () => open_(CASE1.docs).map((d, i) =>
    details(`doc-${i}`, d.title, [d.img ? picture(d.img, d.title) : null, paras(d.text)]));

  function newspaper() {
    if (!CASE1.paper) return null;
    const p = open_(CASE1.paper);
    const pages = [[]];
    for (const it of p.items) it.k === 'page' ? pages.push([]) : pages[pages.length - 1].push(it);
    const item = it => it.k === 'rub' ? h('div', { class: 'rub' }, it.h)
      : h('div', { class: 'item' + (it.k ? ' ' + it.k : '') }, it.h ? h('h5', null, it.h) : null, art(it.art, 'news'), paras(it.t));
    return details('paper', `Газета «${p.name}», ${p.date}`, h('div', { class: 'gazette' },
      h('div', { class: 'masthead' }, h('b', null, p.name), h('span', null, p.date)),
      pages.map((items, n) => [
        n ? h('div', { class: 'runhead' }, `${p.name} · стр. ${n + 1}`) : null,
        h('div', { class: 'columns' }, items.map(item))]),
      p.pdf ? h('p', { class: 'print' }, h('a', { href: 'gazeta.pdf', target: '_blank' }, 'Для печати: 3 листа А4 (PDF)')) : null));
  }
  const materials = () => [newspaper(), docCards()];

  // Shared drafts: whatever one phone types shows up on the others; the newest text wins.
  const draftText = (key, i) => S.drafts[`${key}-${i}`]?.text || '';
  const typing = new Map();            // "key-i" -> {timer, at}
  function saveDraft(key, i, text) {
    const k = `${key}-${i}`, t = typing.get(k) || {};
    t.at = Date.now(); t.text = text;
    // a throttle, not a debounce: others must see (and lock) the box while the typing goes on
    if (!t.dirty) t.timer = setTimeout(() => flushDraft(key, i), 400);
    t.dirty = true;
    typing.set(k, t);
  }
  function flushDraft(key, i) {
    const t = typing.get(`${key}-${i}`);
    if (!t || !t.dirty) return;
    clearTimeout(t.timer); t.dirty = false;
    if (!S.solved && t.text !== draftText(key, i)) put({ id: `d-${key}-${i}`, type: 'draft', ch: key, i, text: t.text });
  }
  const locks = new Map();             // "key-i" -> {by, until}: somebody else is writing there
  const lost = new Map();              // "key-i" -> my text that another phone's edit replaced
  const LOCK_MS = 3000;
  function decorate(a) {
    const k = `${a.dataset.key}-${a.dataset.q}`, lock = locks.get(k), busy = !!lock && lock.until > Date.now();
    a.readOnly = busy;
    const who = a.parentNode && a.parentNode.querySelector('.who');
    if (!who) return;
    const mine = lost.get(k);
    who.replaceChildren(...[
      busy ? h('span', null, `Пишет ${nameOf(lock.by)}, подождите. `) : null,
      mine ? h('span', null, `Ваш вариант заменён: «${mine}» `,
        h('button', { type: 'button', class: 'btn ghost', disabled: busy, onclick: () => {
          const text = [a.value.trim(), mine].filter(Boolean).join(' / ').slice(0, a.maxLength);
          lost.delete(k); a.value = text; grow(a); saveDraft(a.dataset.key, +a.dataset.q, text); decorate(a);
        } }, 'Дописать мой вариант')) : null
    ].filter(Boolean));
  }
  function noteRemote(k, ev) {
    const t = typing.get(k);
    // I was writing here a moment ago and their text does not contain mine: keep mine on screen
    if (t && Date.now() - t.at < 8000 && t.text.trim() && !ev.text.includes(t.text.trim())) {
      lost.set(k, t.text); clearTimeout(t.timer); typing.delete(k);
    }
    locks.set(k, { by: ev.by, until: Date.now() + LOCK_MS });
    setTimeout(() => { for (const a of app.querySelectorAll(`textarea[data-q="${ev.i}"]`)) decorate(a); }, LOCK_MS + 50);
  }
  const grow = a => {
    // collapsing a tall box for measuring would make the page jump under the finger
    const page = document.scrollingElement, y = page.scrollTop;
    a.style.height = 'auto'; if (a.scrollHeight) a.style.height = a.scrollHeight + 2 + 'px';
    if (page.scrollTop !== y) page.scrollTop = y;
  };
  function syncDrafts() {
    for (const a of app.querySelectorAll('textarea[data-q]')) {
      const key = a.dataset.key, i = +a.dataset.q, k = `${key}-${i}`, ev = S.drafts[k];
      if (!ev || typing.get(k)?.dirty || a.value === ev.text) continue;
      if (ev.by !== myId) noteRemote(k, ev);
      const at = a.selectionStart, end = a.selectionEnd, same = a.value;
      a.value = ev.text;
      if (document.activeElement === a) {
        // keep the cursor beside the same words
        const shift = ev.text.startsWith(same.slice(0, at)) ? 0 : ev.text.length - same.length;
        a.setSelectionRange(Math.max(0, at + shift), Math.max(0, end + shift));
      }
      grow(a);
      decorate(a);
    }
  }

  function questionBlock() {
    const key = 'f', qs = questionsOf();
    let number = 0;
    const blocks = qs.map((q, i) => {
      if (SIDE_Q.has(i)) return null;
      const a = h('textarea', { rows: q.long ? 10 : 3, maxlength: maxLen(q), class: q.long ? 'long' : null, 'data-q': i, 'data-key': key, placeholder: 'Ваш ответ своими словами…',
        oninput: () => { grow(a); saveDraft(key, i, a.value); }, onblur: () => flushDraft(key, i) });
      a.value = typing.get(`${key}-${i}`)?.dirty ? typing.get(`${key}-${i}`).text : draftText(key, i);
      setTimeout(() => { grow(a); decorate(a); });
      return h('div', { class: 'question' }, h('h4', null, `${++number}. ${q.text}`), a, h('small', { class: 'who' }));
    });
    const btn = h('button', { class: 'btn primary big', 'data-submit': true }, 'Отправить бланк');
    btn.addEventListener('click', () => {
      qs.forEach((q, i) => flushDraft(key, i));
      const empty = qs.filter((q, i) => !SIDE_Q.has(i) && !draftText(key, i).trim()).length;
      dialog('Выдвинуть обвинение?',
        (empty ? `Без ответа вопросов: ${empty}. ` : '') + 'Это единственная попытка, исправить потом нельзя. Что угадано, а что нет, узнаете после отправки. Неверно названный виновный стоит каждому по шоту.', 'Отправить',
        () => { if (!S.solved) emit({ id: `s-${key}`, type: 'submit', ch: key, ans: qs.map((q, i) => draftText(key, i).slice(0, maxLen(q))) }); });
    });
    return h('div', { class: 'questions' }, h('p', { class: 'muted' }, 'Черновики общие: пишет любой, видят все. Отправляет кто-то один за всю команду.'), blocks, btn);
  }

  const debrief = () => h('div', { class: 'debrief' }, String(open_(C.final.solution)).split(/\n{2,}/).map(p =>
    (p.length < 80 && p === p.toUpperCase() ? h('h3', null, p) : h('p', null, p))));

  /* ----- trip statistics: shown only on the score screen ----- */
  const EMPTY_PER_SHOT = 10, MAX_SHOTS = 3;   // per person, all kinds of shots together
  const plural = (n, one, few, many) => (n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 > 20) ? few : many);
  function tripStats() {
    const zero = () => ({ all: 0, useful: 0, empty: 0 });
    const by = new Map(S.players.map(p => [p, { trips: zero(), asks: zero() }]));
    const team = { trips: zero(), asks: zero() };
    // only what happened before the accusation: looking around afterwards changes nothing
    const played = o => !S.solved || cmp(o.ev, S.solved.ev) < 0;
    const count = (o, kind, useful) => {
      for (const row of [by.get(o.ev.by), team]) {
        if (!row) continue;
        row[kind].all++; row[kind][useful ? 'useful' : 'empty']++;
      }
    };
    for (const o of S.opens) if (played(o)) count(o, 'trips', !o.empty);
    // a lookup repeats if it brings the same record again, or the same words find nothing again
    const asked = new Set();
    for (const r of S.queries) {
      if (!played(r)) continue;
      const what = `${r.loc.id}|${r.hit ? r.hit.title : '?' + window.Match.tokens(r.q).map(t => t.w).join(' ')}`;
      if (!asked.has(what)) count(r, 'asks', !!r.hit);
      asked.add(what);
    }
    return { by, team };
  }
  function statsBlock() {
    const { by, team } = tripStats();
    const table = (kind, title) => h('table', { class: 'stats', 'data-kind': kind },
      h('caption', null, title),
      h('thead', null, h('tr', null, ['Кто', 'Всего', 'С толком', 'Впустую'].map(t => h('th', null, t)))),
      h('tbody', null, S.players.map(p => h('tr', { 'data-player': p }, h('th', null, nameOf(p)),
        ['all', 'useful', 'empty'].map(k => h('td', null, String(by.get(p)[kind][k])))))),
      h('tfoot', null, h('tr', null, h('th', null, 'Вся команда'), ['all', 'useful', 'empty'].map(k => h('td', null, String(team[kind][k]))))));
    return h('div', { class: 'paper', id: 'stats' }, h('h3', null, 'Статистика поездок'),
      table('trips', 'Поездки и звонки'),
      table('asks', 'Запросы'),
      h('p', { class: 'muted' }, 'За каждые 10 пустых поездок и звонков у одного игрока — шот (итог выше, в расплате). Запросы в этот счёт не идут.'));
  }
  // everything owed in shots, capped per person
  function shotsBlock(wrongCulprit) {
    const { by } = tripStats();
    const rows = S.players.map(p => {
      const culprit = wrongCulprit ? 1 : 0, trips = Math.floor(by.get(p).trips.empty / EMPTY_PER_SHOT);
      return { p, culprit, trips, n: Math.min(MAX_SHOTS, culprit + trips) };
    });
    const shots = n => `${n} ${plural(n, 'шот', 'шота', 'шотов')}`;
    const why = r => [r.culprit ? 'за виновника 1' : null, r.trips ? `за пустые поездки ${r.trips}` : null].filter(Boolean).join(', ') +
      (r.culprit + r.trips > MAX_SHOTS ? `; потолок ${MAX_SHOTS}` : '');
    return [h('h4', null, `Шоты в итоге (не больше ${MAX_SHOTS} на человека)`),
      rows.some(r => r.n)
        ? h('ul', { id: 'shots' }, rows.map(r => h('li', { 'data-player': r.p }, h('b', null, `${nameOf(r.p)}: ${shots(r.n)}`), r.n ? ` (${why(r)})` : null)))
        : h('p', { id: 'shots' }, 'Шотов никому.'),
      h('p', { class: 'muted' }, 'Вместо алкоголя подойдёт безалкогольный напиток — считается так же.')];
  }

  // one sip per 10 points missed on the sheet, each to a random player, shared out evenly; capped.
  // The long "every detail" question adds two sips at most.
  const MISSED_PER_SIP = 10, DETAIL_SIPS = 2, MAX_SIPS = 10;
  function sipsBlock(missed, missedDetails) {
    const n = Math.min(MAX_SIPS, Math.floor(missed / MISSED_PER_SIP) + Math.min(DETAIL_SIPS, Math.floor(missedDetails / MISSED_PER_SIP)));
    const order = S.players.slice().sort((a, b) => fnv1a(`${room}|sip|${a}`) - fnv1a(`${room}|sip|${b}`));
    const count = new Map();
    for (let k = 0; k < n; k++) count.set(order[k % order.length], (count.get(order[k % order.length]) || 0) + 1);
    const sips = x => `${x} ${plural(x, 'глоток', 'глотка', 'глотков')}`;
    return [h('h4', null, 'Глотки за неугаданные баллы'),
      n ? h('ul', { id: 'sips' }, order.filter(p => count.get(p)).map(p => h('li', { 'data-player': p }, h('b', null, `${nameOf(p)}: ${sips(count.get(p))}`))))
        : h('p', { id: 'sips' }, 'Ни одного глотка.'),
      h('p', { class: 'muted' }, 'Примерно по глотку за каждые 10 упущенных баллов. Кому пить, выбрано случайно. Если исправить отметку ниже, счёт пересчитается.')];
  }

  /* ----- «Как это можно было раскрыть»: decoded only after the accusation ----- */
  function walkButton() {
    return C.walk ? h('button', { class: 'btn ghost big', 'data-walk': true, onclick: openWalk }, 'Как это можно было раскрыть') : null;
  }
  function openWalk() {
    if (!S.over || !C.walk) return;
    const w = open_(C.walk);
    const close = () => box.remove();
    const heads = w.parts.map(p => h('h3', null, p.h));
    const step = st => h('li', { class: 'wstep' },
      h('b', { class: 'wnum' }, String(st.n)),
      h('small', null, st.do), h('h4', null, st.name), st.where ? h('p', { class: 'muted' }, st.where) : null,
      st.ask.map(a => h('p', { class: 'wask' }, 'Ввести ', h('code', null, a.q), ` → «${a.rec.replace(/[«»]/g, '"')}»`)),
      h('p', null, st.get),
      h('p', { class: 'wwhy' }, h('i', null, 'Зачем и что дальше: '), st.why));
    const from = list => {
      const steps = list.filter(x => typeof x === 'number').sort((a, b) => a - b), other = list.filter(x => typeof x !== 'number');
      return 'Улики: ' + [steps.length ? `${steps.length > 1 ? 'шаги' : 'шаг'} ${steps.join(', ')}` : null, ...other].filter(Boolean).join('; ');
    };
    const proof = p => h('div', { class: 'wproof' },
      h('small', null, `${p.q.length > 1 ? 'Вопросы' : 'Вопрос'} ${p.q.join(', ')}`), h('p', null, p.t), h('p', { class: 'muted' }, from(p.from)));
    const box = h('div', { class: 'walk', role: 'dialog' },
      h('div', { class: 'walk-bar' }, h('b', null, 'Как это можно было раскрыть'), h('button', { class: 'btn', 'data-walk-close': true, onclick: close }, 'Закрыть')),
      h('div', { class: 'pad' },
        h('p', null, w.intro),
        h('div', { class: 'wtoc' }, w.parts.map((p, i) => h('button', { class: 'btn link', onclick: () => heads[i].scrollIntoView() }, p.h))),
        w.parts.map((p, i) => h('section', null, heads[i], h('ol', null, p.steps.map(step)), h('h5', null, 'Что отсюда следует'), p.proofs.map(proof))),
        h('button', { class: 'btn ghost big', onclick: close }, 'Закрыть')));
    overlays.append(box);
  }

  /* ----- score screen, after the accusation ----- */
  function scoreScreen() {
    let got = 0, max = 0, shot = false, missed = 0, missedDetails = 0;
    const sub = S.solved;
    const rows = questionsOf().map((q, i) => {
      if (SIDE_Q.has(i)) return null;
      let found = 0;
      const list = h('ul', { class: 'elements' }, q.elements.map((el, k) => {
        const auto = !!sub?.auto[i][k], mark = S.marks[`f-${i}-${k}`];
        const ok = mark === undefined ? auto : mark;
        max += el.points; if (ok) { got += el.points; found++; } else if (el.anywhere) missedDetails += el.points; else missed += el.points;
        if (el.culprit && !ok) shot = true;
        return h('li', { class: ok ? 'ok' : 'no' }, h('button', { 'data-mark': `f-${i}-${k}`, 'aria-pressed': String(ok),
          onclick: () => put({ id: `m-f-${i}-${k}`, type: 'mark', ch: 'f', i, k, v: !ok }) },
        h('b', null, ok ? '✓' : '✗'), h('span', null, el.label, ok !== auto ? h('em', null, ' (исправлено вручную)') : null),
        h('i', null, `${ok ? el.points : 0}/${el.points}`)));
      }));
      let body = list;
      if (q.long) {
        body = h('details', { class: 'detlist', open: ui.details, ontoggle: e => { ui.details = e.target.open; } },
          h('summary', null, `Найдено деталей: ${found} из ${q.elements.length}. Показать список`), list);
      }
      return h('div', { class: 'scoreq' },
        h('h4', null, q.text),
        h('p', { class: 'given' }, sub?.ans[i] || '— без ответа —'),
        body);
    });
    return [h('div', { class: 'total' }, h('span', null, 'Счёт команды'), h('b', { id: 'total' }, `${got} из ${max}`)),
      h('p', { class: 'muted' }, 'Проверка автоматическая. Если она вас не поняла, нажмите на строку: отметка переключится у всех.'),
      h('div', { class: 'penalty paper', id: 'penalty' }, h('h3', null, 'Расплата за ошибки'),
        h('p', { class: shot ? 'verdict' : '' }, shot ? 'Главный виновник назван неверно: каждому по шоту.' : 'Главный виновник назван верно: шота нет.'),
        shotsBlock(shot),
        sipsBlock(missed, missedDetails)),
      statsBlock(),
      rows];
  }

  // a handful of hints for the whole evening, behind one button
  function askHint() {
    const n = S.hints.size + 1;
    const nothing = () => dialog('Подсказывать больше нечего', 'Всё, что можно подсказать, вы уже нашли или записали в бланк. Глоток делать не надо.', 'Понятно', null, { noCancel: true });
    if (!pickHint()) return nothing();
    dialog('Открыть подсказку?', 'Все делают по глотку.', 'Открыть', () => {
      // chosen at the moment of opening: the team may have moved on while the question was on screen
      const x = pickHint();
      if (!x) return nothing();
      emit({ id: `h-${n}`, type: 'help', n, hint: x.id });
    });
  }
  function helpBlock() {
    const taken = Array.from(S.hints).sort((a, b) => a[0] - b[0]);
    const left = HINT_LIMIT - S.hints.size;
    return h('div', { class: 'help' }, h('h3', null, 'Помощь'),
      h('p', { class: 'muted' }, `Подсказок ${HINT_LIMIT} на весь вечер, осталось ${left}. За каждую открытую все делают по глотку.`),
      taken.map(([n, id]) => h('div', { class: 'hint', 'data-hint': n }, paras(HINT.get(id).text))),
      left > 0 ? h('button', { class: 'btn ghost big', 'data-help': true, onclick: askHint }, 'Подсказка') : null);
  }
  function renderCase() {
    const el = app.querySelector('.tab[data-tab="case"]');
    if (!el) return;
    const marks = S.over ? JSON.stringify(S.marks) : '';
    // trips that arrive late (a phone that was offline) must still reach the statistics
    const trips = S.reveal ? `${S.opens.length}:${S.queries.length}` : '';
    const page = `${S.over}:${S.reveal}`;
    const sig = [page, Array.from(S.hints).sort().join(), marks, trips, S.players.map(nameOf).join()].join('/');
    if (sig === ui.caseSig) return;
    const newPage = ui.caseSig.split('/')[0] !== page;
    ui.caseSig = sig;
    const out = [];
    const brief = BRIEF ? details('brief', 'Брифинг: о чём дело', briefText()) : null;
    if (!S.over) {
      out.push(h('div', { class: 'kicker' }, 'Дело'), h('h2', null, open_(CASE1.title)),
        brief,
        SIDE_Q.size ? h('p', { class: 'howto light' }, LIGHT) : null,
        h('p', { class: 'howto' }, 'Весь город открыт сразу. Чтобы закончить дело, заполните бланк внизу и отправьте его. Объезжать всё не обязательно.'),
        h('div', { class: 'intro' }, paras(open_(CASE1.intro))),
        h('h3', null, 'Материалы дела'), materials(),
        h('h3', { id: 'blank' }, 'Бланк'), art(C.finalArt, 'cover'), h('div', { class: 'intro' }, paras(open_(C.final.intro))),
        questionBlock(), helpBlock());
    } else if (!S.reveal) {
      // first the whole story, and only then the score
      out.push(h('div', { class: 'kicker' }, 'Дело закрыто'), h('h2', null, 'Как всё было на самом деле'), art(C.epilogueArt, 'cover'),
        debrief(), h('div', { class: 'ending paper', id: 'epilogue' }, h('div', { class: 'stamp small' }, 'В архив'), paras(open_(C.final.epilogue))),
        walkButton(),
        h('button', { class: 'btn primary big', 'data-reveal': true, onclick: () => emit({ id: 'reveal', type: 'reveal' }) }, 'Дальше: результаты команды'));
    } else {
      out.push(h('div', { class: 'kicker' }, 'Дело закрыто'), h('h2', null, 'Результаты'),
        scoreScreen(),
        walkButton(),
        details('solution', 'Разбор дела: перечитать', debrief()),
        details('materials', 'Материалы дела', materials()));
    }
    out.splice(2, 0, h('div', { class: 'versions', 'data-where': 'case' }));   // under the page heading
    const y = el.scrollTop;
    const at = document.activeElement, kept = at?.matches?.('textarea[data-q]') ? [at.dataset.key, at.dataset.q, at.selectionStart, at.selectionEnd] : null;
    el.replaceChildren(h('div', { class: 'pad' }, out));
    renderNotes();
    el.scrollTop = newPage ? 0 : y;
    if (kept) {
      const a = el.querySelector(`textarea[data-key="${kept[0]}"][data-q="${kept[1]}"]`);
      if (a) { a.focus({ preventScroll: true }); a.setSelectionRange(kept[2], kept[3]); }
    }
  }

  /* ----- directory ----- */
  const sortName = l => l.name.replace(/^[«"'(]+/, '');
  const SORTED = LOCS.slice().sort((a, b) => sortName(a).localeCompare(sortName(b), 'ru'));
  const DISTRICTS = Array.from(new Set(LOCS.map(l => l.district).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'ru'));
  const digits = s => s.replace(/\D/g, '');
  // each address has exactly one action
  const actionOf = loc => (loc.call.length ? 'call' : 'visit');
  function placeStatus(loc) {
    const opened = S.opens.filter(o => o.loc === loc);
    return { opened, state: opened.length ? 'seen' : '' };
  }
  /* the address book: private people by letter, businesses by kind, in the same cards as the rest of the game */
  const PEOPLE = 'Люди';
  const RANGES = ['АБ', 'ВГ', 'ДЙ', 'КЛ', 'МН', 'ОП', 'РС', 'ТФ', 'ХЯ'];
  function buildDirectory() {
    const search = h('input', { type: 'search', class: 'search', placeholder: 'Поиск: имя, улица, телефон', value: ui.q, autocomplete: 'off',
      oninput: e => { ui.q = e.target.value; renderList(); } });
    const district = h('select', { 'aria-label': 'Район', onchange: e => { ui.district = e.target.value; renderList(); } },
      h('option', { value: '' }, 'Все районы'), DISTRICTS.map(c => h('option', { value: c }, c)));
    district.value = ui.district;
    const scroll = h('div', { class: 'scroll book' }, h('div', { class: 'dir' }),
      h('button', { class: 'btn ghost totop', onclick: () => { scroll.scrollTop = 0; } }, 'Наверх'));
    return [h('div', { class: 'filters' },
      h('div', { class: 'row' }, search, h('button', { class: 'btn ghost clear', 'aria-label': 'Очистить поиск', onclick: () => { ui.q = search.value = ''; ui.district = district.value = ''; renderList(); } }, '✕')),
      district), scroll];
  }
  function bookRow(l) {
    const st = placeStatus(l);
    return h('li', null, h('button', { class: 'place ' + st.state + (l.art ? ' has-art' : ''), 'data-loc': l.id, onclick: () => openPlace(l.id) },
      art(l.art, 'thumb'),
      h('span', { class: 'pname' }, l.name),
      h('span', { class: 'paddr' }, `${l.address} · ${l.district}`),
      h('span', { class: 'pmeta' }, h('span', null, l.cat), h('span', null, l.phone)),
      st.opened.length ? h('span', { class: 'marks' }, h('em', null, actionOf(l) === 'visit' ? 'были' : 'звонили')) : null));
  }
  function lettered(list) {
    const rows = [];
    let letter = '';
    for (const l of list) {
      const first = sortName(l).charAt(0).toUpperCase();
      if (first !== letter) { letter = first; rows.push(h('li', { class: 'letter' }, letter)); }
      rows.push(bookRow(l));
    }
    return h('ul', null, rows);
  }
  // the short list is each phone's own switch; a place already visited or called never disappears
  const SHORT = META.short && new Set(META.short);
  let short = !!store.get('short', false);
  const listed = id => !SHORT || !short || SHORT.has(id) || S.opens.some(o => o.loc.id === id);
  function shortSwitch() {
    if (!SHORT) return null;
    return h('button', { class: 'btn ghost big', 'data-short': true, onclick: () => { short = !short; store.set('short', short); renderList(); mapUpdate(); } },
      short ? `Короткий список включён. Показать все ${LOCS.length}` : 'Короткий список: убрать часть лишних мест');
  }
  function renderList() {
    const box = app.querySelector('.book .dir');
    if (!box) return;
    const q = norm(ui.q), qd = /^[\d\s+\-()]{3,}$/.test(ui.q) ? digits(ui.q) : '';
    const words = q.split(/\s+/).filter(Boolean);
    const found = SORTED.filter(l => {
      if (!listed(l.id)) return false;
      if (ui.district && l.district !== ui.district) return false;
      const hay = norm(`${l.name} ${l.address} ${l.district} ${l.cat} ${l.phone}`);
      return !words.length || words.every(w => hay.includes(w)) || (!!qd && digits(l.phone).includes(qd));
    });
    if (words.length || ui.district) {
      box.replaceChildren(short && SHORT ? h('p', { class: 'empty' }, 'Ищем по короткому списку.') : '', found.length ? lettered(found) : h('p', { class: 'empty' }, 'Никого не нашлось.'));
      return;
    }
    const group = (key, title, list) => h('details', { class: 'grp', open: ui.sect.has(key), ontoggle: e => { e.target.open ? ui.sect.add(key) : ui.sect.delete(key); } },
      h('summary', null, h('span', null, title), h('small', null, String(list.length))), lettered(list));
    const initial = l => sortName(l).charAt(0).toUpperCase().replace('Ё', 'Е');
    const people = found.filter(l => l.cat === PEOPLE);
    box.replaceChildren(...[
      shortSwitch(),
      h('button', { class: 'btn ghost big', onclick: () => app.querySelector('nav button[data-tab="map"]').click() }, 'Карта города'),
      h('h3', null, 'Частные лица'),
      ...RANGES.map(r => [r, people.filter(l => initial(l) >= r[0] && initial(l) <= r[1])]).filter(x => x[1].length)
        .map(([r, list]) => group(r, `${r[0]}-${r[1]}`, list)),
      h('h3', null, 'Предприятия'),
      ...META.categories.filter(c => c !== PEOPLE).map(c => [c, found.filter(l => l.cat === c)]).filter(x => x[1].length)
        .map(([c, list]) => group(c, c, list))].filter(Boolean));
  }

  /* ----- place sheet ----- */
  let sheet = null;              // {id, el, focus, sig}
  function closeSheet() { if (sheet) { sheet.el.remove(); sheet = null; } }
  function openPlace(id, focus) {
    closeSheet();
    const el = h('div', { class: 'sheet-wrap', onclick: e => { if (e.target === el) closeSheet(); } });
    overlays.prepend(el);
    sheet = { id, el, focus: focus || null, sig: '' };
    renderSheet();
  }
  function entry(o) {
    return h('article', { class: 'result' + (o.body.dead ? ' dead' : ''), 'data-ev': o.ev.id },
      h('small', null, `${o.mode === 'visit' ? 'Поездка' : 'Звонок'} · ${nameOf(o.ev.by)}`),
      o.body.img ? picture(o.body.img, o.loc.name) : null,
      art(o.body.face, 'face'),
      paras(o.body.text),
      SIDE_L.has(o.loc.id) ? h('p', { class: 'aside' }, 'Боковая ветка: для главных вопросов это не нужно.') : null,
      // the joke round: five addresses that lead to one another, a last word once all are seen
      o.body.free && S.opens.filter(x => x.body.free).length >= 5 ? h('p', null, h('i', null, 'Обход пройден: все пятеро. Диагноз бригаде: упрямы, любопытны, к Новому году годны. За это все выпивают по рюмке!')) : null,
      o.drinker ? h('p', { class: 'drinker' }, `Тупик. Глоток: ${nameOf(o.drinker)}`) : null);
  }
  function go(loc, mode) {
    const verb = mode === 'visit' ? 'Едем' : 'Звоним';
    dialog(`${verb}?`, `${loc.name}, ${mode === 'visit' ? loc.address : loc.phone}. Увидит вся команда.`, mode === 'visit' ? 'Поехали' : 'Звоним', () => {
      const ver = versionFor(loc, mode);
      const id = `o-${loc.id}-${mode}-${ver}-1`;
      emit({ id, type: 'open', loc: loc.id, mode, ver, ch: 1 });
      if (sheet && sheet.id === loc.id) { sheet.focus = id; sheet.sig = ''; renderSheet(); }
    });
  }
  function renderSheet() {
    if (!sheet) return;
    const loc = LOC.get(sheet.id);
    const opened = S.opens.filter(o => o.loc === loc);
    const asked = S.queries.filter(r => r.loc === loc);
    const sig = [sheet.focus, opened.map(o => o.ev.id + o.drinker + o.ev.by).join(), asked.map(r => r.ev.id).join()].join('/');
    if (sig === sheet.sig) return;
    sheet.sig = sig;
    const mode = actionOf(loc);
    const current = opened[0];
    const action = current
      ? h('button', { class: 'btn done', 'data-act': mode, onclick: () => { sheet.focus = current.ev.id; sheet.sig = ''; renderSheet(); } },
        mode === 'visit' ? 'Перечитать поездку' : 'Перечитать звонок')
      : h('button', { class: 'btn primary', 'data-act': mode, onclick: () => go(loc, mode) }, mode === 'visit' ? 'Поехать' : 'Позвонить');
    const body = h('div', { class: 'sheet' },
      h('button', { class: 'sheet-x', 'aria-label': 'Закрыть', onclick: closeSheet }, '×'),
      art(loc.art, 'placeart'),
      h('div', { class: 'kicker' }, loc.cat),
      h('h2', null, loc.name),
      h('p', { class: 'muted' }, `${loc.address}, ${loc.district}`, h('br'), `тел. ${loc.phone}`),
      h('div', { class: 'row actions' }, action),
      // the lookup becomes usable once somebody has actually got through
      loc.lookup && opened.some(o => o.ver) ? lookupBox(loc, asked) : null,
      h('button', { class: 'btn link', onclick: () => { closeSheet(); goTab('map'); mapFocus(loc); } }, 'Показать на карте'),
      opened.map(entry),
      opened.length ? h('button', { class: 'btn ghost big', onclick: closeSheet }, 'Закрыть') : null);
    const y = sheet.el.firstElementChild?.scrollTop || 0;
    // a teammate's lookup rebuilds the sheet: whoever is typing keeps the field, the keyboard and the cursor
    const at = document.activeElement;
    const typed = at?.matches?.('.lookup-in') && sheet.el.contains(at) ? [at.selectionStart, at.selectionEnd] : null;
    sheet.el.replaceChildren(body);
    body.scrollTop = y;
    const again = typed && body.querySelector('.lookup-in');
    if (again) { again.focus({ preventScroll: true }); again.setSelectionRange(typed[0], typed[1]); }
    const f = body.querySelector('.result');
    if (f && sheet.focus && sheet.shown !== sheet.focus) { sheet.shown = sheet.focus; body.scrollTop = Math.max(0, f.offsetTop - 70); }
  }

  /* ----- lookups: ask a service by name ----- */
  function answerCard(r) {
    return h('article', { class: 'result query' + (r.hit ? '' : ' none'), 'data-ev': r.ev.id },
      h('small', null, `${r.loc.lookup.label || 'Запрос'} «${r.q}» · ${nameOf(r.ev.by)}`),
      r.hit ? [h('h4', null, r.hit.title), r.hit.img ? picture(r.hit.img, r.hit.title) : null, paras(r.hit.text)] : h('p', { class: 'nothing' }, r.loc.lookup.none || 'Ничего не найдено.'));
  }
  function lookupBox(loc, asked) {
    const input = h('input', { type: 'search', class: 'lookup-in', placeholder: loc.lookup.prompt, maxlength: 80, autocomplete: 'off', enterkeyhint: 'send', value: ui.lookup[loc.id] || '',
      oninput: e => { ui.lookup[loc.id] = e.target.value; } });
    const ask = () => {
      const q = input.value.trim().slice(0, 80);
      const key = window.Match.tokens(q).map(t => t.w).join(' ');
      if (!key) return;
      const id = `q-${loc.id}-${hex8(fnv1a(key))}-1`;
      ui.lookup[loc.id] = '';
      input.value = '';
      input.blur();
      if (!emit({ id, type: 'query', loc: loc.id, q, ch: 1 })) toast('Это уже спрашивали: ответ ниже');
      sheet.sig = ''; sheet.asked = id; renderSheet();
    };
    input.addEventListener('keydown', e => { if (e.key === 'Enter') ask(); });
    return h('div', { class: 'lookup' }, loc.lookup.head ? h('p', null, loc.lookup.head) : null, h('div', { class: 'row' }, input, h('button', { class: 'btn primary', 'data-ask': true, onclick: ask }, loc.lookup.button || 'Запросить')),
      h('p', { class: 'muted' }, 'Увидит вся команда. Ошибка глотка не стоит.'),
      asked.slice().reverse().map(answerCard));
  }

  /* ----- notebook ----- */
  function buildLog() {
    return [h('div', { class: 'filters' }, h('input', { type: 'search', class: 'search', placeholder: 'Искать в записях…', value: ui.logQ, autocomplete: 'off',
      oninput: e => { ui.logQ = e.target.value; renderLog(); } })),
      h('div', { class: 'scroll' }, h('div', { class: 'versions', 'data-where': 'log' }), h('ul', { class: 'log' }))];
  }
  function renderLog() {
    const ul = app.querySelector('ul.log');
    if (!ul) return;
    const q = norm(ui.logQ);
    const rows = [];
    const all = S.opens.concat(S.queries).sort((a, b) => cmp(b.ev, a.ev));
    for (const o of all) {
      if (o.ev.type === 'query') {
        if (q && !norm(`${o.loc.name} ${o.q} ${o.hit ? o.hit.title + ' ' + o.hit.text : ''}`).includes(q)) continue;
        rows.push(h('li', { class: 'note', 'data-ev': o.ev.id },
          h('button', { class: 'note-head', onclick: () => openPlace(o.loc.id) }, h('b', null, o.loc.name),
            h('small', null, `${o.loc.lookup.label || 'Запрос'} «${o.q}» · ${nameOf(o.ev.by)}${o.hit ? '' : ' · без результата'}`)),
          o.hit ? h('div', { class: 'note-body' }, h('p', null, h('b', null, o.hit.title)), o.hit.img ? picture(o.hit.img, o.hit.title) : null, paras(o.hit.text)) : null));
        continue;
      }
      if (q && !norm(`${o.loc.name} ${o.loc.address} ${o.body.text}`).includes(q)) continue;
      const id = o.ev.id;
      const long = o.body.text.length > 160 || o.body.img;
      const isOpen = ui.expanded.has(id) || !long || !!q;
      const li = h('li', { class: 'note' + (o.body.dead ? ' dead' : '') + (isOpen ? '' : ' clip'), 'data-ev': id },
        h('button', { class: 'note-head', onclick: () => openPlace(o.loc.id, id) },
          h('b', null, o.loc.name), h('small', null, `${o.mode === 'visit' ? 'Поездка' : 'Звонок'} · ${nameOf(o.ev.by)}${o.body.dead && !o.body.free ? ' · тупик' : ''}`)),
        h('div', { class: 'note-body' }, o.body.img ? picture(o.body.img, o.loc.name) : null, paras(o.body.text)),
        long && !q ? h('button', { class: 'more' }, isOpen ? 'Свернуть' : 'Читать полностью') : null);
      li.querySelector('.more')?.addEventListener('click', () => {
        if (ui.expanded.has(id)) ui.expanded.delete(id); else ui.expanded.add(id);
        renderLog();
      });
      rows.push(li);
    }
    ul.replaceChildren(...(rows.length ? rows : [h('li', { class: 'empty' }, q ? 'Ничего не найдено.' : 'Здесь появится всё, что вы узнаете в поездках и по телефону.')]));
  }

  /* ----- our version: the players' own guesses, shown on the TV board ----- */
  // anyone may edit or delete any note
  function editNote(id) {
    const old = id && S.notes.find(n => n.id === id);
    if (id && !old) return;
    const close = () => wrap.remove();
    const area = h('textarea', { rows: 4, maxlength: NOTE_MAX, placeholder: 'Короткая догадка или вывод…', 'aria-label': 'Наша версия' });
    area.value = old ? old.text : '';
    const left = h('small', { class: 'left' });
    const count = () => { left.textContent = `Осталось знаков: ${NOTE_MAX - area.value.length}`; };
    area.addEventListener('input', count); count();
    const save = () => {
      const text = area.value.replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
      if (!text) { area.focus(); return; }
      close();
      const now = old && S.notes.find(n => n.id === id);
      if (old && !now) return toast('Эту версию уже удалили');
      if (now && now.text === text) return;
      if (now) put({ id, type: 'note', text, who: now.who, born: now.born });
      else put({ id: 'memo-' + rnd(10), type: 'note', text, who: myName || nameOf(myId), born: maxLc() + 1 });
    };
    const wrap = h('div', { class: 'dialog-wrap note-edit' },
      h('div', { class: 'dialog', role: 'dialog' },
        h('h3', null, old ? 'Изменить версию' : 'Наша версия'),
        h('p', { class: 'muted' }, old ? `Автор: ${old.who}.` : `Появится на доске на телевизоре с подписью «${myName || nameOf(myId)}». Изменить или удалить может любой.`),
        area, left,
        h('div', { class: 'row' },
          h('button', { class: 'btn ghost', onclick: close }, 'Отмена'),
          h('button', { class: 'btn primary', 'data-save': true, onclick: save }, old ? 'Сохранить' : 'На доску'))));
    overlays.append(wrap);
    area.focus();
  }
  function deleteNote(id) {
    const n = S.notes.find(x => x.id === id);
    if (!n) return;
    dialog('Удалить версию?', `«${n.text}» — ${n.who}. Она исчезнет у всех и с доски.`, 'Удалить', () => {
      const now = S.notes.find(x => x.id === id);
      if (now) put({ id, type: 'note', text: '', who: now.who, born: now.born, del: true });
    });
  }
  function renderNotes() {
    for (const el of app.querySelectorAll('.versions')) {
      const full = el.dataset.where === 'log';
      const sig = S.notes.map(n => `${n.id}:${n.lc}`).join();
      if (el.dataset.sig === sig && el.firstChild) continue;
      el.dataset.sig = sig;
      el.replaceChildren(...[
        h('button', { class: 'btn version-add', 'data-note-add': true, onclick: () => editNote() }, '✎ Наша версия — на доску'),
        full ? S.notes.map(n => h('div', { class: 'sticky', 'data-note': n.id },
          h('p', null, n.text),
          h('div', { class: 'sticky-foot' }, h('b', null, `— ${n.who}`),
            h('button', { 'data-note-edit': true, onclick: () => editNote(n.id) }, 'Изменить'),
            h('button', { 'data-note-del': true, onclick: () => deleteNote(n.id) }, 'Удалить'))))
          : S.notes.length ? h('button', { class: 'btn link', 'data-note-all': true, onclick: () => goTab('log', true) }, `Все наши версии: ${S.notes.length}`) : null
      ].flat().filter(Boolean));
    }
  }

  /* ----- map ----- */
  let M = null;
  const SVGNS = 'http://www.w3.org/2000/svg';
  function s_(tag, attrs, parent) {
    const el = document.createElementNS(SVGNS, tag);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    if (parent) parent.append(el);
    return el;
  }
  function mapReset() { if (M && M.ro) M.ro.disconnect(); M = null; }
  const pathOf = (pts, closed) => 'M' + pts.map(p => p.join(' ')).join('L') + (closed ? 'Z' : '');
  // area-weighted centre, so uneven polygon outlines do not drag labels aside
  const centroid = poly => {
    let a = 0, x = 0, y = 0;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const c = poly[j][0] * poly[i][1] - poly[i][0] * poly[j][1];
      a += c; x += (poly[j][0] + poly[i][0]) * c; y += (poly[j][1] + poly[i][1]) * c;
    }
    return a ? [x / (3 * a), y / (3 * a)] : poly[0];
  };
  const inPoly = (x, y, p) => {
    let r = false;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
      if ((p[i][1] > y) !== (p[j][1] > y) && x < (p[j][0] - p[i][0]) * (y - p[i][1]) / (p[j][1] - p[i][1]) + p[i][0]) r = !r;
    }
    return r;
  };
  const segDist = (x, y, a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy);
  };
  // deterministic pseudo-random numbers: every phone draws the same city
  const seeded = seed => () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const halfWidth = st => (st.kind === 'major' ? 9 : st.kind === 'rail' ? 8 : st.kind === 'lane' ? 2.5 : 5);

  // Decorative building footprints, one texture per district (district.style). Obstacles are
  // rasterised once into a coarse grid, so any shape can be tested cheaply. Returns path data per style.
  function fabric(map) {
    const rand = seeded(7), CELL = 3;
    const gw = Math.ceil(map.w / CELL), gh = Math.ceil(map.h / CELL);
    const busy = new Uint8Array(gw * gh), zone = new Uint8Array(gw * gh);
    const scan = (poly, grid, val) => {
      const ys = poly.map(p => p[1]);
      for (let j = Math.max(0, Math.floor(Math.min(...ys) / CELL)); j < Math.min(gh, Math.ceil(Math.max(...ys) / CELL)); j++) {
        const y = (j + 0.5) * CELL, xs = [];
        for (let i = 0, k = poly.length - 1; i < poly.length; k = i++) {
          const a = poly[i], b = poly[k];
          if ((a[1] > y) !== (b[1] > y)) xs.push(a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]));
        }
        xs.sort((a, b) => a - b);
        for (let n = 0; n + 1 < xs.length; n += 2) {
          const from = Math.max(0, Math.round(xs[n] / CELL)), to = Math.min(gw, Math.round(xs[n + 1] / CELL));
          if (to > from) grid.fill(val, j * gw + from, j * gw + to);
        }
      }
    };
    const stamp = (a, b, r) => {
      for (let j = Math.floor((Math.min(a[1], b[1]) - r) / CELL); j <= (Math.max(a[1], b[1]) + r) / CELL; j++) {
        for (let i = Math.floor((Math.min(a[0], b[0]) - r) / CELL); i <= (Math.max(a[0], b[0]) + r) / CELL; i++) {
          if (i >= 0 && j >= 0 && i < gw && j < gh && segDist((i + 0.5) * CELL, (j + 0.5) * CELL, a, b) < r) busy[j * gw + i] = 1;
        }
      }
    };
    const outline = (pts, r, closed) => { for (let i = closed ? 0 : 1; i < pts.length; i++) stamp(pts[(i || pts.length) - 1], pts[i], r); };
    const structures = map.structures || [];
    for (const o of [...(map.water || []), ...(map.parks || []), ...(map.squares || []), ...structures.filter(x => x.kind === 'land')]) { scan(o.poly, busy, 1); outline(o.poly, 4, true); }
    for (const st of map.streets || []) outline(st.pts, halfWidth(st) + 1.5);
    for (const m of map.landmarks || []) stamp([m.x, m.y], [m.x, m.y], 11);

    const FALLBACK = ['old', 'dense', 'red', 'mill', 'suburb', 'harbor', 'mixed', 'industrial'];
    const styles = (map.districts || []).map((d, i) => d.style || FALLBACK[i % 8]);
    (map.districts || []).forEach((d, i) => scan(d.poly, zone, i + 1));
    const at = (x, y) => (x < 6 || y < 6 || x > map.w - 6 || y > map.h - 6 ? -1 : Math.floor(y / CELL) * gw + Math.floor(x / CELL));
    const free = (x, y) => { const k = at(x, y); return k >= 0 && !busy[k]; };
    const styleAt = (x, y) => styles[zone[at(x, y)] - 1] || 'suburb';

    const out = { gardens: [] };
    const fix = v => v.toFixed(1);
    const ring = pts => 'M' + pts.map(p => fix(p[0]) + ' ' + fix(p[1])).join('L') + 'Z';
    const mid = pts => pts.reduce((c, p) => [c[0] + p[0] / pts.length, c[1] + p[1] / pts.length], [0, 0]);
    // add a footprint if all of it stands on free ground
    const put = (style, pts, court) => {
      const c = mid(pts);
      if (!free(c[0], c[1])) return false;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length];
        const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 6));
        for (let k = 0; k < n; k++) if (!free(a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n)) return false;
      }
      scan(pts, busy, 1);
      let d = ring(pts);
      if (court) d += ring(pts.map(p => [c[0] + (p[0] - c[0]) * court, c[1] + (p[1] - c[1]) * court]).reverse());
      (out[style] || (out[style] = [])).push(d);
      return true;
    };
    const rect = (x, y, ang, w, d) => {
      const ux = Math.cos(ang), uy = Math.sin(ang);
      return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([p, q]) => [x + (ux * p * w - uy * q * d) / 2, y + (uy * p * w + ux * q * d) / 2]);
    };
    const dot = (x, y, r) => {
      if (free(x, y)) out.gardens.push(`M${fix(x - r)} ${fix(y)}a${fix(r)} ${fix(r)} 0 1 0 ${fix(2 * r)} 0a${fix(r)} ${fix(r)} 0 1 0 ${fix(-2 * r)} 0`);
    };

    // 1) houses fronting the streets: [width, +spread, depth, +spread, gap, +spread, setback, rows]
    const FRONT = {
      old: [7, 8, 8, 6, 0.4, 1, 1, 1], mixed: [10, 10, 9, 6, 2, 5, 2, 1], dense: [18, 16, 12, 6, 1.5, 2, 1.5, 1],
      harbor: [20, 22, 12, 8, 3, 5, 3, 1], suburb: [8, 5, 7, 4, 8, 12, 6, 2], red: [22, 24, 8, 3, 4, 7, 3, 2],
      mill: [34, 40, 11, 5, 5, 8, 4, 1], industrial: [26, 36, 16, 14, 12, 16, 8, 1]
    };
    const ways = (map.streets || []).filter(s => s.kind !== 'rail' && !/мост$/i.test(s.name || ''));
    const spine = [];                                   // street pieces with their direction, for the interiors
    for (const row of [0, 1]) {
      for (const st of ways) {
        const acc = [0];
        for (let i = 1; i < st.pts.length; i++) acc.push(acc[i - 1] + Math.hypot(st.pts[i][0] - st.pts[i - 1][0], st.pts[i][1] - st.pts[i - 1][1]));
        const len = acc[acc.length - 1];
        const point = d => {
          let i = 1;
          while (i < acc.length - 1 && acc[i] < d) i++;
          const a = st.pts[i - 1], b = st.pts[i], f = (d - acc[i - 1]) / (acc[i] - acc[i - 1] || 1);
          return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, Math.atan2(b[1] - a[1], b[0] - a[0])];
        };
        if (!row) for (let d = 0; d < len; d += 30) spine.push(point(d));
        for (const side of [1, -1]) {
          for (let d = 4 + row * 9; d < len - 4;) {
            const [px, py] = point(d), style = styleAt(px, py);
            const [w0, w1, d0, d1, g0, g1, back, rows] = FRONT[style];
            const wide = w0 + rand() * w1, deep = d0 + rand() * d1;
            if (row < rows) {
              const [x, y, ang] = point(Math.min(len, d + wide / 2));
              const off = side * (halfWidth(st) + 2 + back + deep / 2 + row * (d0 + d1 + 7));
              const jit = style === 'suburb' ? rand() * 0.5 - 0.25 : style === 'old' ? rand() * 0.16 - 0.08 : 0;
              put(style, rect(x - Math.sin(ang) * off, y + Math.cos(ang) * off, ang + jit, wide, deep));
              if (style === 'suburb') dot(x - Math.sin(ang) * (off + side * 13) + rand() * 10 - 5, y + Math.cos(ang) * (off + side * 13) + rand() * 10 - 5, 2 + rand() * 3);
            }
            d += wide + g0 + rand() * g1;
          }
        }
      }
    }
    const heading = (x, y) => {
      let best = 0, near = 1e9;
      for (const p of spine) { const d = (p[0] - x) * (p[0] - x) + (p[1] - y) * (p[1] - y); if (d < near) { near = d; best = p[2]; } }
      return best;
    };

    // 2) the insides of the blocks
    const eachSeed = (style, sx, sy, jitter, fn) => {
      for (let j = 0; j * sy < map.h; j++) for (let i = 0; i * sx < map.w; i++) {
        const x = (i + 0.5 + (j % 2) * 0.5 + (rand() - 0.5) * jitter) * sx, y = (j + 0.5 + (rand() - 0.5) * jitter) * sy;
        if (at(x, y) >= 0 && styleAt(x, y) === style) fn(x, y);
      }
    };
    // irregular polygonal plots (Voronoi cells of jittered points), shrunk to leave passages
    const cells = (style, step, gap, chance, court) => {
      const nx = Math.ceil(map.w / step) + 1, ny = Math.ceil(map.h / step) + 1, seeds = [];
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) seeds.push([(i + 0.5 + (rand() - 0.5) * 0.9) * step, (j + 0.5 + (rand() - 0.5) * 0.9) * step]);
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const p = seeds[j * nx + i];
        if (at(p[0], p[1]) < 0 || styleAt(p[0], p[1]) !== style || !free(p[0], p[1]) || rand() > chance) continue;
        let poly = rect(p[0], p[1], 0, step * 2, step * 2);
        for (let b = -2; b <= 2; b++) for (let a = -2; a <= 2; a++) {
          const q = seeds[(j + b) * nx + i + a];
          if ((!a && !b) || !q || i + a < 0 || i + a >= nx) continue;
          const nx_ = q[0] - p[0], ny_ = q[1] - p[1], lim = (nx_ * nx_ + ny_ * ny_) / 2;
          const side = v => (v[0] - p[0]) * nx_ + (v[1] - p[1]) * ny_ - lim;
          const next = [];
          poly.forEach((v, k) => {
            const u = poly[(k + 1) % poly.length], s = side(v), t = side(u);
            if (s <= 0) next.push(v);
            if (s * t < 0) next.push([v[0] + (u[0] - v[0]) * s / (s - t), v[1] + (u[1] - v[1]) * s / (s - t)]);
          });
          poly = next;
        }
        const c = mid(poly);
        const hole = rand() < court[0] ? court[1] : 0;
        // pull the corners back from streets until the plot fits
        for (const t of [0, 0.22, 0.45]) {
          const shaped = poly.map(v => {
            const d = Math.hypot(v[0] - c[0], v[1] - c[1]) || 1, k = Math.max(0.3, 1 - gap / d - (free(v[0], v[1]) ? 0 : t));
            return [c[0] + (v[0] - c[0]) * k, c[1] + (v[1] - c[1]) * k];
          });
          if (put(style, shaped, hole)) break;
        }
      }
    };
    cells('old', 15, 1.1, 0.94, [0.12, 0.4]);
    cells('mixed', 24, 2.4, 0.75, [0.1, 0.4]);
    cells('dense', 34, 2.2, 0.95, [0.8, 0.5]);
    cells('harbor', 44, 3.5, 0.85, [0.35, 0.45]);
    eachSeed('suburb', 26, 26, 0.9, (x, y) => {
      if (rand() < 0.22) put('suburb', rect(x, y, heading(x, y) + rand() * 0.6 - 0.3, 6 + rand() * 5, 5 + rand() * 4));
      else if (rand() < 0.6) dot(x, y, 2 + rand() * 3.5);
    });
    // terraces: groups of short parallel rows
    eachSeed('red', 52, 44, 0.5, (x, y) => {
      const a = heading(x, y) + (rand() < 0.2 ? Math.PI / 2 : 0), w = 22 + rand() * 20;
      for (let k = -1; k <= 1; k++) put('red', rect(x - Math.sin(a) * k * 12, y + Math.cos(a) * k * 12, a, w - rand() * 8, 6.5));
    });
    // weaving mills: long halls side by side, some with a chimney
    eachSeed('mill', 88, 66, 0.4, (x, y) => {
      const a = heading(x, y) + (rand() < 0.3 ? Math.PI / 2 : 0), w = 46 + rand() * 30;
      for (let k = -1; k <= 1; k++) put('mill', rect(x - Math.sin(a) * k * 17, y + Math.cos(a) * k * 17, a, w, 13));
      put('mill', rect(x + Math.cos(a) * (w / 2 + 9), y + Math.sin(a) * (w / 2 + 9), a + 0.78, 7, 7));
    });
    eachSeed('industrial', 96, 72, 0.7, (x, y) => {
      const a = heading(x, y) + rand() * 0.24 - 0.12, pick = rand(), ux = Math.cos(a), uy = Math.sin(a);
      const loc = (u, v) => [x + ux * u - uy * v, y + uy * u + ux * v];
      if (pick < 0.25) {                                  // storage tanks
        for (let i = 0; i < 6; i++) {
          const [cx, cy] = loc((i % 3 - 1) * 24, Math.floor(i / 3) * 24 - 12), r = 7 + rand() * 4;
          put('industrial', Array.from({ length: 10 }, (_, k) => [cx + r * Math.cos(k * 0.628), cy + r * Math.sin(k * 0.628)]));
        }
      } else if (pick < 0.55) {                           // one big L-shaped works
        const w = 30 + rand() * 14, d = 18 + rand() * 10;
        put('industrial', [loc(-w, -d), loc(w, -d), loc(w, d), loc(w * 0.2, d), loc(w * 0.2, 2), loc(-w, 2)]) || put('industrial', rect(x, y, a, w, d));
      } else {                                            // sheds or container stacks
        const n = 3 + Math.floor(rand() * 4), w = 24 + rand() * 40;
        for (let k = 0; k < n; k++) put('industrial', rect(...loc(rand() * 14 - 7, (k - n / 2) * 12), a, w, 8));
      }
    });
    // small infill so that no district is left with bare patches
    for (const [style, step] of [['dense', 17], ['harbor', 21], ['mixed', 17], ['mill', 24], ['industrial', 30], ['red', 19]]) {
      eachSeed(style, step, step, 0.8, (x, y) => { put(style, rect(x, y, heading(x, y) + rand() * 0.2 - 0.1, step * (0.35 + rand() * 0.4), step * (0.3 + rand() * 0.3))); });
    }
    return out;
  }
  function trees(parks) {
    const rand = seeded(11);
    let d = '';
    for (const p of parks) {
      const xs = p.poly.map(q => q[0]), ys = p.poly.map(q => q[1]);
      for (let y = Math.min(...ys) + 9; y < Math.max(...ys); y += 17) {
        for (let x = Math.min(...xs) + 9; x < Math.max(...xs); x += 17) {
          const px = x + rand() * 9 - 4, py = y + rand() * 9 - 4, r = 2.5 + rand() * 3;
          if (inPoly(px, py, p.poly)) d += `M${(px - r).toFixed(1)} ${py.toFixed(1)}a${r.toFixed(1)} ${r.toFixed(1)} 0 1 0 ${(2 * r).toFixed(1)} 0a${r.toFixed(1)} ${r.toFixed(1)} 0 1 0 ${(-2 * r).toFixed(1)} 0`;
        }
      }
    }
    return d;
  }
  // dams, lock, breakwater, jetties, islands and the tram line (map.structures, optional)
  function structure(o, world) {
    const d = o.poly ? pathOf(o.poly, true) : pathOf(o.pts);
    s_('path', { d, class: 'st-' + o.kind }, world);
    if (o.kind === 'lock') {
      const xs = o.poly.map(q => q[0]), ys = o.poly.map(q => q[1]);
      for (const x of [Math.min(...xs) + 7, Math.max(...xs) - 7]) {
        s_('path', { d: `M${x - 5} ${Math.min(...ys)}L${x + 5} ${(Math.min(...ys) + Math.max(...ys)) / 2}L${x - 5} ${Math.max(...ys)}`, class: 'st-gate' }, world);
      }
    }
    if (o.kind === 'dam') {
      const [a, b] = o.pts, n = o.gates || 3;
      for (let i = 0; i <= n; i++) {
        const x = a[0] + (b[0] - a[0]) * i / n, y = a[1] + (b[1] - a[1]) * i / n;
        s_('rect', { x: x - 8, y: y - 3, width: 16, height: 6, class: 'st-pylon' }, world);
      }
    }
  }
  // join nearly straight neighbouring segments so that gently curved streets can carry a label
  function runs(pts) {
    const out = [];
    const angle = (a, b) => Math.atan2(b[1] - a[1], b[0] - a[0]);
    let start = 0;
    for (let i = 1; i < pts.length; i++) {
      const next = pts[i + 1];
      let turn = next ? Math.abs(angle(pts[start], pts[i]) - angle(pts[i], next)) : 9;
      if (turn > Math.PI) turn = Math.abs(2 * Math.PI - turn);
      if (turn > 0.25) { out.push([pts[start], pts[i]]); start = i; }
    }
    return out;
  }

  // the picture map: ready-drawn tiles with every label on them; the game only adds tap zones, marks and highlights
  const IM = META.gamemap;
  const mapSize = () => IM || META.map;
  const MAX_SCALE = IM ? 1.6 : 4;
  function imageMapBuild() {
    const host = app.querySelector('.tab[data-tab="map"]');
    const svg = s_('svg', { class: 'map img' });
    const world = s_('g', {}, svg);
    s_('image', { href: 'map/t_overview.jpg', x: 0, y: 0, width: IM.w, height: IM.h, preserveAspectRatio: 'none' }, world);
    const tileLayer = s_('g', {}, world);
    const lot = s_('path', { d: '', class: 'lot' }, world);
    const hl = s_('path', { d: '', class: 'highlight' }, world);
    const pinLayer = s_('g', {}, svg);
    M = { host, svg, world, hl, lot, tileLayer, tiles: new Set(), s: 0, tx: 0, ty: 0, w: 0, h: 0, sel: null, raf: 0, pending: null,
      districts: IM.districts, areas: [] };
    M.pins = LOCS.map(l => {
      const g = s_('g', { class: 'pin', 'data-loc': l.id }, pinLayer);
      const c = s_('circle', { r: 12 }, g);
      return { l, g, c };
    });
    mapChrome(host, svg);
  }
  function paintImage() {
    const { s, tx, ty, w, h: hgt, tiles } = M;
    if (!w) return;
    M.world.setAttribute('transform', `translate(${tx} ${ty}) scale(${s})`);
    const T = IM.tile;
    if (s > 0.12) {
      // only the pieces on screen are loaded, and they stay
      for (let i = Math.max(0, Math.floor(-tx / s / T)); i * T < IM.w && i * T * s + tx < w; i++) {
        for (let j = Math.max(0, Math.floor(-ty / s / T)); j * T < IM.h && j * T * s + ty < hgt; j++) {
          if (tiles.has(`${i}_${j}`)) continue;
          tiles.add(`${i}_${j}`);
          s_('image', { href: `map/t_${i}_${j}.jpg`, x: i * T, y: j * T, width: Math.min(T, IM.w - i * T), height: Math.min(T, IM.h - j * T), preserveAspectRatio: 'none' }, M.tileLayer);
        }
      }
    }
    const r = Math.max(5, Math.min(22, s * 26));
    for (const p of M.pins) {
      const at = IM.pos[p.l.id];
      p.x = at[0] * s + tx; p.y = at[1] * s + ty;
      p.vis = (listed(p.l.id) || M.sel === p.l.id) && p.x > -30 && p.y > -30 && p.x < w + 30 && p.y < hgt + 30;
      if (!p.vis) { p.g.setAttribute('display', 'none'); continue; }
      p.g.removeAttribute('display');
      p.g.setAttribute('transform', `translate(${p.x.toFixed(1)} ${p.y.toFixed(1)})`);
      p.c.setAttribute('r', M.sel === p.l.id ? r + 5 : r);
    }
    const sel = M.sel && IM.pos[M.sel];
    M.lot.setAttribute('d', sel ? pathOf(sel[2], true) : '');
  }

  function mapBuild() {
    if (IM) return imageMapBuild();
    const host = app.querySelector('.tab[data-tab="map"]');
    const map = META.map;
    const svg = s_('svg', { class: 'map' });
    const world = s_('g', {}, svg);
    s_('rect', { x: 0, y: 0, width: map.w, height: map.h, class: 'land' }, world);
    (map.districts || []).forEach((d, i) => s_('path', { d: pathOf(d.poly, true), class: 'district d' + (i % 8) }, world));
    for (const p of map.parks || []) s_('path', { d: pathOf(p.poly, true), class: 'park' }, world);
    s_('path', { d: trees(map.parks || []), class: 'trees' }, world);
    for (const [style, ds] of Object.entries(fabric(map))) if (ds.length) s_('path', { d: ds.join(''), class: style === 'gardens' ? 'trees' : 'houses h-' + style }, world);
    // outlines first, fills on top: touching bodies of water read as one
    for (const cls of ['shore', 'water']) for (const w of map.water || []) s_('path', { d: pathOf(w.poly, true), class: cls }, world);
    const structures = map.structures || [];
    for (const o of structures.filter(x => x.kind === 'land')) structure(o, world);
    const streets = map.streets || [];
    const isBridge = st => /мост$/i.test(st.name || '') && st.kind !== 'rail';
    const roads = streets.filter(x => x.kind !== 'rail');
    // all casings first, then all fills, so that crossings merge cleanly
    for (const st of roads) s_('path', { d: pathOf(st.pts), class: 'casing ' + (st.kind || 'minor') }, world);
    for (const q of map.squares || []) s_('path', { d: pathOf(q.poly, true), class: 'plaza' }, world);
    for (const kind of ['lane', 'minor', 'major']) {
      for (const st of roads.filter(x => (x.kind || 'minor') === kind)) s_('path', { d: pathOf(st.pts), class: 'street ' + kind }, world);
    }
    for (const st of roads.filter(x => x.avenue)) s_('path', { d: pathOf(st.pts), class: 'avenue' }, world);
    for (const st of streets.filter(x => x.kind === 'rail' && x.siding)) s_('path', { d: pathOf(st.pts), class: 'siding' }, world);
    for (const st of streets.filter(x => x.kind === 'rail' && !x.siding)) {
      for (const cls of ['rail-bed', 'rail-ties', 'rail-bed thin']) s_('path', { d: pathOf(st.pts), class: cls }, world);
    }
    for (const st of streets.filter(isBridge)) {
      const [a, b] = [st.pts[0], st.pts[st.pts.length - 1]];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
      // piers stand in the water on both sides of the deck
      for (const f of [0.3, 0.5, 0.7]) {
        const x = a[0] + (b[0] - a[0]) * f, y = a[1] + (b[1] - a[1]) * f;
        s_('path', { d: `M${x + uy * 17} ${y - ux * 17}L${x - uy * 17} ${y + ux * 17}`, class: 'bridge-pier' }, world);
      }
      for (const cls of ['bridge-rail', 'bridge-deck']) s_('path', { d: pathOf(st.pts), class: cls }, world);
    }
    for (const o of structures.filter(x => x.kind !== 'land')) structure(o, world);
    const hl = s_('path', { d: '', class: 'highlight' }, world);
    const pinLayer = s_('g', {}, svg);
    const streetLayer = s_('g', {}, svg);
    const areaLayer = s_('g', {}, svg);   // district names stay readable above dense pins
    const labelLayer = s_('g', {}, svg);
    const text = (layer, cls, str) => { const t = s_('text', { class: cls, display: 'none' }, layer); t.textContent = str; return t; };

    M = { host, svg, world, hl, s: 0, tx: 0, ty: 0, w: 0, h: 0, sel: null, raf: 0, pending: null };
    M.districts = (map.districts || []).map(d => ({ p: centroid(d.poly), t: text(areaLayer, 'lbl-district', d.name), len: d.name.length, name: d.name, poly: d.poly }));
    M.areas = [...(map.water || []), ...(map.parks || [])].filter(a => a.name).map(a => ({ p: centroid(a.poly), t: text(areaLayer, 'lbl-area', a.name), len: a.name.length, name: a.name, poly: a.poly }));
    M.streets = streets.filter(s => s.name).map(s => ({ st: s, runs: runs(s.pts), len: s.name.length, used: LOCS.some(l => l.address.startsWith(s.name)),
      t: text(streetLayer, 'lbl-street ' + (s.kind || 'minor'), s.name), t2: text(streetLayer, 'lbl-street ' + (s.kind || 'minor'), s.name) }));
    M.marks = (map.landmarks || []).map(m => {
      const g = s_('g', { class: 'landmark' }, pinLayer);
      s_('path', { d: 'M0 -6L6 0L0 6L-6 0Z' }, g);
      return { m, g, t: text(labelLayer, 'lbl-mark', m.name), len: m.name.length };
    });
    M.pins = LOCS.map(l => {
      const g = s_('g', { class: 'pin', 'data-loc': l.id }, pinLayer);
      const c = s_('circle', { r: 5 }, g);
      const short = l.name.length > 24 ? l.name.slice(0, 23) + '…' : l.name;
      return { l, g, c, t: text(labelLayer, 'lbl-pin', short), len: short.length };
    });
    mapChrome(host, svg);
  }
  function mapChrome(host, svg) {

    const found = h('ul', { class: 'found', hidden: true });
    const input = h('input', { type: 'search', class: 'search', placeholder: 'Найти улицу или место…', autocomplete: 'off', oninput: () => mapSearch(input, found) });
    const zoomBy = k => () => zoomAt(M.w / 2, M.h / 2, M.s * k);
    const stage = h('div', { class: 'mapstage' }, svg,
      h('div', { class: 'mapsearch' }, input, found),
      h('div', { class: 'zoom' },
        h('button', { 'aria-label': 'Приблизить', onclick: zoomBy(1.6) }, '+'),
        h('button', { 'aria-label': 'Отдалить', onclick: zoomBy(1 / 1.6) }, '−'),
        h('button', { 'aria-label': 'Вся карта', onclick: () => { fit(); draw(); } }, '⤢')));
    host.replaceChildren(stage);
    M.stage = stage;
    gestures(svg, () => { found.hidden = true; input.blur(); });
    M.ro = new ResizeObserver(() => mapResize());
    M.ro.observe(stage);
    mapUpdate();
  }
  function mapShow() {
    if (!M) mapBuild();
    mapResize();
  }
  const fitScale = () => Math.min(M.w / mapSize().w, M.h / mapSize().h);
  function fit() {
    M.s = fitScale();
    M.tx = (M.w - mapSize().w * M.s) / 2; M.ty = (M.h - mapSize().h * M.s) / 2;
  }
  function mapResize() {
    if (!M) return;
    const w = M.stage.clientWidth, hgt = M.stage.clientHeight;
    if (!w || !hgt) return;
    const oldW = M.w, oldH = M.h;
    M.w = w; M.h = hgt;
    M.svg.setAttribute('viewBox', `0 0 ${w} ${hgt}`);
    if (!M.s) {
      M.s = IM ? 0.35 : Math.max(w / META.map.w, hgt / META.map.h);
      M.tx = (w - mapSize().w * M.s) / 2; M.ty = (hgt - mapSize().h * M.s) / 2;
    } else { M.tx += (w - oldW) / 2; M.ty += (hgt - oldH) / 2; }
    if (M.pending) { const p = M.pending; M.pending = null; p(); }
    draw();
  }
  function clamp() {
    M.s = Math.min(MAX_SCALE, Math.max(fitScale() * 0.9, M.s));
    const mx = M.w / 2, my = M.h / 2;
    M.tx = Math.min(mx, Math.max(mx - mapSize().w * M.s, M.tx));
    M.ty = Math.min(my, Math.max(my - mapSize().h * M.s, M.ty));
  }
  function zoomAt(x, y, s) {
    s = Math.min(MAX_SCALE, Math.max(fitScale() * 0.9, s));
    const k = s / M.s;
    M.tx = x - (x - M.tx) * k; M.ty = y - (y - M.ty) * k; M.s = s;
    draw();
  }
  function centerOn(wx, wy, s) {
    M.s = s; M.tx = M.w / 2 - wx * s; M.ty = M.h / 2 - wy * s;
    draw();
  }
  function mapFocus(loc) {
    if (!M) mapBuild();
    const run = () => { M.sel = loc.id; M.hl.setAttribute('d', ''); mapUpdate(); const at = IM ? IM.pos[loc.id] : [loc.x, loc.y]; centerOn(at[0], at[1], Math.max(M.s, IM ? 0.8 : 1.2)); };
    if (M.w) run(); else M.pending = run;
  }
  function mapUpdate() {
    if (!M) return;
    for (const p of M.pins) {
      const st = placeStatus(p.l);
      p.state = st.state;
      p.g.setAttribute('class', `pin ${p.state}${M.sel === p.l.id ? ' sel' : ''}`);
    }
    draw();
  }
  function draw() {
    if (!M || M.raf) return;
    M.raf = requestAnimationFrame(() => { if (!M) return; M.raf = 0; IM ? paintImage() : paint(); });
  }
  function clipSeg(x1, y1, x2, y2, w, h_) {
    let t0 = 0, t1 = 1;
    const dx = x2 - x1, dy = y2 - y1;
    for (const [p, q] of [[-dx, x1], [dx, w - x1], [-dy, y1], [dy, h_ - y1]]) {
      if (p === 0) { if (q < 0) return null; continue; }
      const r = q / p;
      if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r; } else { if (r < t0) return null; if (r < t1) t1 = r; }
    }
    return [x1 + t0 * dx, y1 + t0 * dy, x1 + t1 * dx, y1 + t1 * dy];
  }
  function paint() {
    const { s, tx, ty, w, h: hgt } = M;
    if (!w) return;
    M.world.setAttribute('transform', `translate(${tx} ${ty}) scale(${s})`);
    const taken = [], pinBoxes = [];
    const overlaps = (list, r) => list.some(o => r[0] < o[2] && r[2] > o[0] && r[1] < o[3] && r[3] > o[1]);
    const hit = r => overlaps(taken, r) || overlaps(pinBoxes, r);
    const inView = (x, y, m = 20) => x > -m && y > -m && x < w + m && y < hgt + m;
    const hide = o => o.t.setAttribute('display', 'none');
    const show = (o, x, y, extra) => {
      o.t.removeAttribute('display');
      o.t.setAttribute('x', x); o.t.setAttribute('y', y);
      if (extra) o.t.setAttribute('transform', extra); else o.t.removeAttribute('transform');
    };
    taken.push([0, 0, w, 62], [w - 52, hgt - 160, w, hgt]);          // search box and zoom buttons

    const r = Math.max(3.2, Math.min(9, s * 9));
    for (const p of M.pins) {
      p.x = p.l.x * s + tx; p.y = p.l.y * s + ty;
      p.vis = inView(p.x, p.y);
      if (!p.vis) { p.g.setAttribute('display', 'none'); hide(p); continue; }
      p.g.removeAttribute('display');
      p.g.setAttribute('transform', `translate(${p.x.toFixed(1)} ${p.y.toFixed(1)})`);
      p.c.setAttribute('r', M.sel === p.l.id ? r + 4 : r);
      pinBoxes.push([p.x - r, p.y - r, p.x + r, p.y + r]);
    }
    for (const m of M.marks) {
      const x = m.m.x * s + tx, y = m.m.y * s + ty;
      m.g.setAttribute('transform', `translate(${x} ${y})`);
    }
    // place a horizontal label beside a point, trying four sides
    const beside = (o, x, y, size, gap, force) => {
      const tw = o.len * size * 0.56;
      const spots = [[x + gap, y + size * 0.35], [x - gap - tw, y + size * 0.35], [x - tw / 2, y - gap - 2], [x - tw / 2, y + gap + size - 2]];
      for (const [lx, ly] of spots) {
        const box = [lx - 2, ly - size, lx + tw + 2, ly + 3];
        if (!hit(box)) { taken.push(box); show(o, lx, ly); return true; }
      }
      if (force) { show(o, spots[0][0], spots[0][1]); return true; }
      hide(o); return false;
    };
    const sel = M.pins.find(p => p.l.id === M.sel);
    if (sel && sel.vis) beside(sel, sel.x, sel.y, 13, r + 7, true);

    // a centred area label, nudged up or down if something is already there
    const middle = (o, x, y, cw) => {
      const tw = o.len * cw;
      if (inView(x, y, 0)) {
        for (const dy of [0, -18, 18, -34, 34]) {
          const box = [x - tw / 2, y + dy - 11, x + tw / 2, y + dy + 4];
          if (!overlaps(taken, box)) { taken.push(box); show(o, x, y + dy); return; }
        }
      }
      hide(o);
    };
    for (const d of M.districts) { if (s < 0.9) middle(d, d.p[0] * s + tx, d.p[1] * s + ty, 9); else hide(d); }
    for (const m of M.marks) {
      const x = m.m.x * s + tx, y = m.m.y * s + ty;
      if (inView(x, y, 0)) beside(m, x, y, 12, 9); else hide(m);
    }
    // street names go in before place names: they are what an address is looked up by
    const byWeight = M.streets.slice().sort((a, b) => (b.used - a.used) || ((b.st.kind === 'major') - (a.st.kind === 'major')));
    for (const st of byWeight) {
      const major = st.st.kind === 'major' || st.st.kind === 'rail';
      hide(st); st.t2.setAttribute('display', 'none');
      if (!major && !st.used && s < 0.55) continue;
      const size = major ? 12 : 11, tw = st.len * size * 0.55;
      const segs = [];
      for (const [p, q] of st.runs) {
        const c = clipSeg(p[0] * s + tx, p[1] * s + ty, q[0] * s + tx, q[1] * s + ty, w, hgt);
        if (!c) continue;
        const len = Math.hypot(c[2] - c[0], c[3] - c[1]);
        if (len > tw * 0.9) segs.push({ c, len });
      }
      segs.sort((a, b) => b.len - a.len);
      // long streets get their name twice, well apart
      const slots = [st, { t: st.t2 }], used = [];
      // a street with addresses may cover a pin if there is no free stretch at all
      for (const loose of st.used ? [false, true] : [false]) {
        if (loose && used.length) break;
        for (const { c } of segs) {
          let ang = Math.atan2(c[3] - c[1], c[2] - c[0]) * 180 / Math.PI;
          if (ang > 90) ang -= 180; else if (ang < -90) ang += 180;
          const cos = Math.abs(Math.cos(ang * Math.PI / 180)), sin = Math.abs(Math.sin(ang * Math.PI / 180));
          for (const f of [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82, 0.1, 0.9]) {
            if (used.length >= (loose ? 1 : slots.length)) break;
            const x = c[0] + (c[2] - c[0]) * f, y = c[1] + (c[3] - c[1]) * f;
            if (used.some(u => Math.hypot(u[0] - x, u[1] - y) < Math.max(420, tw * 2))) continue;
            const bw = (tw * cos + size * sin) / 2, bh = (tw * sin + size * cos) / 2;
            const box = [x - bw, y - bh, x + bw, y + bh];
            if (x - bw < 0 || x + bw > w) continue;
            if (loose ? overlaps(taken, box) : hit(box)) continue;
            taken.push(box); show(slots[used.length], x, y, `rotate(${ang.toFixed(1)} ${x.toFixed(1)} ${y.toFixed(1)})`); used.push([x, y]);
          }
        }
      }
    }
    if (s > 0.55) {
      const cand = M.pins.filter(p => p.vis && p !== sel).sort((a, b) => (b.state ? 1 : 0) - (a.state ? 1 : 0));
      for (const p of cand) beside(p, p.x, p.y, 11.5, r + 3);
    } else for (const p of M.pins) if (p !== sel) hide(p);

    for (const a of M.areas) { if (s > 0.25) middle(a, a.p[0] * s + tx, a.p[1] * s + ty, 7); else hide(a); }
  }
  function tap(x, y) {
    const near = M.pins.filter(p => p.vis).map(p => ({ p, d: Math.hypot(p.x - x, p.y - y) })).filter(o => o.d < 22).sort((a, b) => a.d - b.d);
    if (!near.length) return;
    const pick = p => { M.sel = p.l.id; mapUpdate(); openPlace(p.l.id); };
    const close = near.filter(o => o.d < near[0].d + 9);
    if (close.length === 1) return pick(close[0].p);
    if (M.s < (IM ? 0.7 : 1.2)) return zoomAt(x, y, M.s * 2);
    const wrap = h('div', { class: 'dialog-wrap', onclick: e => { if (e.target === wrap) wrap.remove(); } },
      h('div', { class: 'dialog' }, h('h3', null, 'Что здесь?'),
        close.map(o => h('button', { class: 'btn', onclick: () => { wrap.remove(); pick(o.p); } }, o.p.l.name))));
    overlays.append(wrap);
  }
  function gestures(svg, onStart) {
    const pts = new Map();
    let moved = 0, multi = false, downAt = 0;
    const local = e => { const r = svg.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    svg.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      onStart();
      try { svg.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
      if (!pts.size) { moved = 0; multi = false; downAt = Date.now(); }
      pts.set(e.pointerId, local(e));
      if (pts.size > 1) multi = true;
    });
    svg.addEventListener('pointermove', e => {
      if (!pts.has(e.pointerId)) return;
      const before = Array.from(pts.values());
      const prev = pts.get(e.pointerId), now = local(e);
      pts.set(e.pointerId, now);
      const after = Array.from(pts.values());
      moved += Math.hypot(now[0] - prev[0], now[1] - prev[1]);
      if (pts.size === 1) {
        M.tx += now[0] - prev[0]; M.ty += now[1] - prev[1];
      } else {
        const mid = a => [(a[0][0] + a[1][0]) / 2, (a[0][1] + a[1][1]) / 2];
        const dist = a => Math.hypot(a[0][0] - a[1][0], a[0][1] - a[1][1]) || 1;
        const m0 = mid(before), m1 = mid(after);
        const s = Math.min(MAX_SCALE, Math.max(fitScale() * 0.9, M.s * dist(after) / dist(before)));
        const k = s / M.s;
        M.tx = m1[0] - (m0[0] - M.tx) * k; M.ty = m1[1] - (m0[1] - M.ty) * k; M.s = s;
      }
      clamp(); draw();
    });
    const up = e => {
      if (!pts.delete(e.pointerId)) return;
      if (e.type === 'pointerup' && !pts.size && !multi && moved < 10 && Date.now() - downAt < 600) {
        const [x, y] = local(e);
        setTimeout(() => M && tap(x, y), 30);   // after the synthetic click, so it cannot hit the new sheet
      }
    };
    svg.addEventListener('pointerup', up);
    svg.addEventListener('pointercancel', up);
    svg.addEventListener('wheel', e => { e.preventDefault(); const [x, y] = local(e); zoomAt(x, y, M.s * Math.exp(-e.deltaY * 0.0015)); }, { passive: false });
  }
  function mapSearch(input, list) {
    const q = norm(input.value);
    if (q.length < 2) { list.hidden = true; return; }
    const map = IM || META.map;
    const res = [];
    const done = () => { list.hidden = true; input.blur(); };
    const frame = pts => {
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      const s = Math.min(IM ? 1 : 1.6, (M.w - 60) / Math.max(1, x1 - x0), (M.h - 140) / Math.max(1, y1 - y0));
      centerOn((x0 + x1) / 2, (y0 + y1) / 2, Math.max(s, fitScale()));
    };
    const names = new Set();
    for (const st of map.streets || []) {
      if (!st.name || names.has(st.name) || !norm(st.name).includes(q)) continue;
      names.add(st.name);
      res.push([st.name, st.kind === 'rail' ? 'железная дорога' : 'улица', () => {
        const all = map.streets.filter(x => x.name === st.name);
        M.sel = null; M.hl.setAttribute('d', all.map(x => pathOf(x.pts)).join('')); mapUpdate(); frame(all.flatMap(x => x.pts));
      }]);
    }
    for (const d of M.districts.concat(M.areas)) {
      if (norm(d.name).includes(q)) res.push([d.name, 'район / место', () => { M.sel = null; M.hl.setAttribute('d', pathOf(d.poly, true)); mapUpdate(); frame(d.poly); }]);
    }
    for (const m of map.landmarks || []) {
      if (norm(m.name).includes(q)) res.push([m.name, 'ориентир', () => { M.sel = null; M.hl.setAttribute('d', ''); mapUpdate(); centerOn(m.x, m.y, Math.max(M.s, IM ? 0.7 : 1.1)); }]);
    }
    for (const l of SORTED) if (norm(`${l.name} ${l.address}`).includes(q)) res.push([l.name, l.address, () => mapFocus(l)]);
    list.replaceChildren(...(res.length ? res.slice(0, 30).map(([name, kind, act]) => h('li', null, h('button', { onclick: () => { done(); act(); } }, h('b', null, name), h('small', null, kind))))
      : [h('li', { class: 'empty' }, 'Не найдено')]));
    list.hidden = false;
  }

  /* ---------- boot ---------- */
  document.addEventListener('gesturestart', e => e.preventDefault());    // iOS page pinch
  const linkCode = (params.get('room') || '').toUpperCase();
  const saved = store.get('room:' + C.gid);
  if (saved && (!linkCode || linkCode === saved)) {
    enterRoom(saved);
    // events restored from storage: show the game at once, sync catches up
    live = false;
    whenSynced(6000).then(() => { live = true; });
  }
  refresh();
})();

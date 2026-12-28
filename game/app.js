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
  function answerHash(scope, qid, idx) {
    const s = `${C.salt}|${scope}|${qid}|${idx}`;
    return hex8(fnv1a(s)) + hex8(fnv1a(Array.from(s).reverse().join(''), 0x01000193));
  }

  /* ---------- case data ---------- */
  const META = open_(C.meta);
  const LOCS = C.locations.map(l => Object.assign({ id: l.id, visit: l.visit || [], call: l.call || [] }, open_(l.b)));
  const LOC = new Map(LOCS.map(l => [l.id, l]));
  const NCH = C.chapters.length, FINAL = NCH + 1;
  document.title = META.title;

  const versionFor = (loc, mode, ch) => loc[mode].reduce((best, v) => (v.from <= ch && v.from > best ? v.from : best), 0);
  function content(loc, mode, ver) {
    const v = ver && loc[mode].find(e => e.from === ver);
    if (v) return open_(v.b);
    const list = META.filler[mode];
    return { text: list[fnv1a(loc.id + mode) % list.length], dead: true };
  }
  const chapterData = key => (key === 'f' ? C.final : C.chapters[+key - 1]);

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
  const TYPES = ['join', 'start', 'open', 'help', 'submit', 'next', 'giveup'];
  function valid(e) {
    return e && typeof e.id === 'string' && /^[\w.\-]{1,80}$/.test(e.id) && Number.isInteger(e.lc) && e.lc > 0 && e.lc < 1e9 &&
      typeof e.by === 'string' && e.by.length <= 24 && TYPES.includes(e.type);
  }
  const cmp = (a, b) => a.lc - b.lc || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const rank = e => `${String(e.lc).padStart(10, '0')}|${e.by}|${JSON.stringify(e, Object.keys(e).sort())}`;
  const maxLc = () => { let m = 0; for (const e of events.values()) if (e.lc > m) m = e.lc; return m; };

  function fold() {
    const s = { players: [], names: new Map(), started: false, chapter: 1, solved: {}, attempts: {}, hints: {}, opens: [], openById: new Map(),
      allSips: new Set(), gaveUp: false, over: null };
    const next = new Set();
    let lastDrinker = null;
    for (const e of Array.from(events.values()).sort(cmp)) {
      if (e.type === 'join') {
        if (!s.names.has(e.by)) { s.players.push(e.by); }
        s.names.set(e.by, String(e.name || '?').slice(0, 20));
      } else if (e.type === 'start') s.started = true;
      else if (e.type === 'open') {
        const loc = LOC.get(e.loc);
        if (!loc || (e.mode !== 'visit' && e.mode !== 'call') || (e.ver && !loc[e.mode].some(v => v.from === e.ver))) continue;
        const o = { ev: e, loc, mode: e.mode, ver: e.ver, body: content(loc, e.mode, e.ver), drinker: null };
        if (o.body.dead && s.players.length) {
          const i = s.players.indexOf(lastDrinker);
          o.drinker = lastDrinker = s.players[(i + 1) % s.players.length];
        }
        s.opens.push(o); s.openById.set(e.id, o);
      } else if (e.type === 'help') {
        const ch = String(e.ch), data = chapterData(ch);
        if (!data || !data.hints || !data.hints[e.stage - 1]) continue;
        s.hints[ch] = Math.max(s.hints[ch] || 0, e.stage);
        s.allSips.add(e.id);
      } else if (e.type === 'submit') {
        const ch = String(e.ch), data = chapterData(ch);
        if (!data || s.solved[ch] || !Array.isArray(e.ans) || (ch === 'f' && s.gaveUp)) continue;
        const right = data.questions.filter((q, i) => Number.isInteger(e.ans[i]) && answerHash(ch, q.id, e.ans[i]) === q.h).length;
        const a = { ev: e, right, total: data.questions.length, ok: right === data.questions.length };
        (s.attempts[ch] = s.attempts[ch] || []).push(a);
        if (a.ok) s.solved[ch] = a; else s.allSips.add(e.id);
      } else if (e.type === 'next') next.add(+e.ch);
      else if (e.type === 'giveup') { if (!s.solved.f) s.gaveUp = true; }
    }
    while (s.chapter <= NCH && next.has(s.chapter) && s.solved[s.chapter]) s.chapter++;
    s.over = s.solved.f ? 'won' : s.gaveUp ? 'gaveup' : null;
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
    if (a < b) { events.set(e.id, e); return 'new'; }
    return 'stale';
  }

  let changeQueued = false;
  const fresh = [];              // ids waiting to be announced
  function changed() {
    if (changeQueued) return;
    changeQueued = true;
    setTimeout(() => {
      changeQueued = false;
      persist();
      S = fold();
      const ids = fresh.splice(0);
      refresh();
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
    changed();
    return true;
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
        changed();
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
    if (document.hidden) hiddenAt = Date.now();
    else if (hiddenAt && Date.now() - hiddenAt > 4000) { hiddenAt = 0; reconnectAll(); }
  });
  window.addEventListener('online', reconnectAll);
  window.addEventListener('offline', () => { links.forEach(l => { stopLink(l); }); updateConn(); });
  window.addEventListener('pageshow', e => { if (e.persisted) reconnectAll(); });
  window.addEventListener('storage', e => {          // two tabs on one phone
    if (room && e.key === 'sd:' + eventsKey() && e.newValue) {
      let got = false;
      for (const ev of JSON.parse(e.newValue)) if (valid(ev) && merge(ev) === 'new') got = true;
      if (got) changed();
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
    while (notices.children.length > 3) (notices.querySelector('.toast') || notices.firstElementChild).remove();
    if (ttl) setTimeout(() => n.remove(), ttl);
    return n;
  }
  const toast = (text, onclick) => notice('toast', text, { ttl: 5000, onclick });

  /* ---------- announcements ---------- */
  function announce(ids) {
    for (const id of ids) {
      const e = events.get(id);
      if (!e) continue;
      const mine = e.by === myId;
      const who = nameOf(e.by);
      if (e.type === 'join') { if (!mine) toast(`${who} в игре`); }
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
          ], { ttl: meDrinks ? 20000 : 6000, key: 'sip-' + id, onclick: mine ? null : () => openPlace(o.loc.id, id) });
        }
      } else if (e.type === 'help') {
        notice('sip all', [h('small', null, `${mine ? 'Вы открыли' : who + ' открывает'} подсказку`), h('strong', null, 'Все делают по глотку!')], { ttl: 8000, key: 'all-' + id });
        if (!mine) goTab('case');
      } else if (e.type === 'submit') {
        const ch = String(e.ch);
        const a = (S.attempts[ch] || []).find(x => x.ev.id === id);
        if (!a) continue;
        if (!a.ok) {
          notice('sip all', [h('small', null, `${ch === 'f' ? 'Обвинение неверно' : 'Ответ неверен'}: верно ${a.right} из ${a.total}`),
            h('strong', null, ch === 'f' ? 'Все пьют по шоту!' : 'Все делают по глотку!')], { key: 'all-' + id });
        } else {
          closeSheet();
          goTab('case', true);
          notice('good', [h('small', null, `${who} отвечает за команду`), h('strong', null, ch === 'f' ? 'Дело раскрыто!' : `Глава ${ch} раскрыта!`)], { ttl: 6000, key: 'ok-' + id });
        }
      } else if (e.type === 'next' || e.type === 'start' || e.type === 'giveup') {
        closeSheet();
        goTab('case', true);
        if (!mine) toast(e.type === 'start' ? `${who} начинает игру` : e.type === 'giveup' ? `${who}: сдаёмся` : `${who}: следующая глава`);
      }
    }
  }

  /* ---------- screens ---------- */
  const ui = { screen: '', tab: 'case', unread: 0, caseSig: '', q: '', cat: '', district: '', logQ: '', openDetails: new Set(), expanded: new Set() };

  function refresh() {
    const want = !room || !S.names.has(myId) ? 'welcome' : !S.started ? 'lobby' : 'game';
    if (want !== ui.screen) {
      ui.screen = want;
      if (want === 'welcome') renderWelcome();
      else if (want === 'lobby') renderLobby();
      else renderGame();
      return;
    }
    if (want === 'lobby') renderLobbyPlayers();
    if (want === 'game') {
      renderCase(); renderList(); renderLog(); mapUpdate(); updateHeader(); renderSheet();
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
    return h('div', { class: 'invite' }, h('div', { class: 'code-label' }, 'Код игры'), h('div', { class: 'code' }, room), qrBox, share);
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
        h('div', { class: 'htitle' }, h('b', null, META.title), h('small', { id: 'chapline' })),
        connBadge(),
        h('button', { class: 'roombtn', onclick: roomMenu }, room)),
      h('main', null,
        h('section', { class: 'tab', 'data-tab': 'case' }),
        h('section', { class: 'tab', 'data-tab': 'dir' }, buildDirectory()),
        h('section', { class: 'tab', 'data-tab': 'map' }),
        h('section', { class: 'tab', 'data-tab': 'log' }, buildLog())),
      h('nav', null,
        navBtn('case', 'Дело', '<path d="M3 6h6l2 2h10v12H3z"/>'),
        navBtn('dir', 'Справочник', '<path d="M5 3h13v18H5zM5 7H3m2 5H3m2 5H3M9 8h6M9 12h6"/>'),
        navBtn('map', 'Карта', '<path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3zM9 3v15M15 6v15"/>'),
        navBtn('log', 'Блокнот', '<path d="M6 3h12v18H6zM9 8h6M9 12h6M9 16h4"/>')));
    renderCase(); renderList(); renderLog(); updateHeader(); updateConn();
    goTab(store.get('tab', 'case'));
  }
  function updateHeader() {
    const el = document.getElementById('chapline');
    if (el) el.textContent = S.over ? 'Дело закрыто' : S.chapter === FINAL ? 'Финал' : `Глава ${S.chapter} из ${NCH}`;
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
  const docCards = n => open_(C.chapters[n - 1].docs).map((d, i) =>
    details(`doc-${n}-${i}`, d.title, [d.img ? picture(d.img, d.title) : null, paras(d.text)]));

  const selKey = key => `sel:${C.gid}:${room}:${key}`;
  function questionBlock(key, label) {
    const data = chapterData(key);
    const sel = store.get(selKey(key), []);
    const attempts = S.attempts[key] || [];
    const btn = h('button', { class: 'btn primary big', 'data-submit': true }, label);
    const sync = () => { btn.disabled = !data.questions.every((q, i) => Number.isInteger(sel[i])); };
    const blocks = data.questions.map((q, i) => {
      const body = open_(q.b);
      const group = h('div', { class: 'options' }, body.options.map((o, j) => {
        const b = h('button', { class: 'opt' + (sel[i] === j ? ' on' : ''), 'data-q': i, 'data-o': j, 'aria-pressed': String(sel[i] === j) }, o);
        b.addEventListener('click', () => {
          sel[i] = j; store.set(selKey(key), sel);
          for (const other of group.children) { other.classList.toggle('on', other === b); other.setAttribute('aria-pressed', String(other === b)); }
          sync();
        });
        return b;
      }));
      return h('div', { class: 'question' }, h('h4', null, `${i + 1}. ${body.text}`), group);
    });
    btn.addEventListener('click', () => {
      const ans = data.questions.map((q, i) => sel[i]);
      dialog(key === 'f' ? 'Выдвинуть обвинение?' : 'Ответить за всю команду?',
        key === 'f' ? 'Ошибка стоит каждому по шоту.' : 'Если хоть один ответ неверен, все делают по глотку.', 'Да',
        () => {
          const n = (S.attempts[key] || []).length;
          if (!S.solved[key]) emit({ id: `s-${key}-${n}-${ans.join('.')}`, type: 'submit', ch: key, ans });
        });
    });
    sync();
    const last = attempts[attempts.length - 1];
    return h('div', { class: 'questions' }, blocks,
      last ? h('p', { class: 'verdict' }, `Прошлая попытка (${nameOf(last.ev.by)}): верных ответов ${last.right} из ${last.total}.`) : null,
      btn);
  }
  function helpBlock(key) {
    const data = chapterData(key);
    if (!data.hints || !data.hints.length) return null;
    const used = S.hints[key] || 0, total = data.hints.length;
    const list = data.hints.slice(0, used).map((b, i) => h('div', { class: 'hint' },
      h('small', null, i === total - 1 ? 'Ответы' : `Подсказка ${i + 1}`), paras(open_(b))));
    const next = used < total ? h('button', { class: 'btn ghost', 'data-help': true, onclick: () => {
      const last = used === total - 1;
      dialog(last ? 'Открыть ответы?' : 'Открыть подсказку?',
        (last ? 'Это прямые ответы на вопросы главы. ' : '') + 'Все делают по глотку.', 'Открыть',
        () => emit({ id: `h-${key}-${used + 1}`, type: 'help', ch: key, stage: used + 1 }));
    } }, used === total - 1 ? 'Показать ответы (все делают глоток)' : `Подсказка ${used + 1} из ${total - 1} (все делают глоток)`) : null;
    return h('div', { class: 'help' }, h('h3', null, 'Помощь'), list, next);
  }
  function pastChapters(upTo) {
    const list = [];
    for (let n = upTo; n >= 1; n--) {
      const ch = C.chapters[n - 1];
      list.push(details('past-' + n, `Глава ${n}. ${open_(ch.title)}`, [
        paras(open_(ch.intro)), docCards(n), h('div', { class: 'ending' }, h('small', null, 'Итог главы'), paras(open_(ch.ending)))
      ]));
    }
    return list.length ? [h('h3', null, 'Прошлые главы'), list] : null;
  }
  function renderCase() {
    const el = app.querySelector('.tab[data-tab="case"]');
    if (!el) return;
    const key = S.chapter === FINAL ? 'f' : String(S.chapter);
    const sig = [S.chapter, !!S.solved[key], (S.attempts[key] || []).map(a => a.ev.id).join(), S.hints[key] || 0, S.over, S.players.map(nameOf).join()].join('/');
    if (sig === ui.caseSig) return;
    const newPage = ui.caseSig.split('/').slice(0, 2).join() !== sig.split('/').slice(0, 2).join();
    ui.caseSig = sig;
    const out = [];
    if (S.chapter < FINAL) {
      const ch = C.chapters[S.chapter - 1];
      out.push(h('div', { class: 'kicker' }, `Глава ${S.chapter} из ${NCH}`), h('h2', null, open_(ch.title)));
      if (S.solved[key]) {
        out.push(h('div', { class: 'ending paper' }, h('div', { class: 'stamp small' }, 'Раскрыто'), paras(open_(ch.ending))),
          h('button', { class: 'btn primary big', 'data-next': true, onclick: () => emit({ id: 'n-' + key, type: 'next', ch: +key }) },
            S.chapter === NCH ? 'К финалу' : 'Следующая глава'),
          details('intro-' + key, 'Начало главы и материалы', [paras(open_(ch.intro)), docCards(S.chapter)]));
      } else {
        out.push(h('div', { class: 'intro' }, paras(open_(ch.intro))));
        const docs = docCards(S.chapter);
        if (docs.length) out.push(h('h3', null, 'Материалы дела'), docs);
        out.push(h('h3', null, 'Вопросы главы'), questionBlock(key, 'Ответить'), helpBlock(key));
      }
      out.push(pastChapters(S.chapter - 1));
    } else if (!S.over) {
      out.push(h('div', { class: 'kicker' }, 'Финал'), h('h2', null, 'Кто виновен?'),
        h('div', { class: 'intro' }, paras(open_(C.final.intro))),
        questionBlock('f', 'Выдвинуть обвинение'));
      if ((S.attempts.f || []).length) {
        out.push(h('button', { class: 'btn ghost', 'data-giveup': true, onclick: () => dialog('Сдаётесь?',
          'Всей команде откроется полная разгадка. Отменить это нельзя.', 'Сдаёмся', () => emit({ id: 'gu', type: 'giveup' })) }, 'Сдаёмся'));
      }
      out.push(pastChapters(NCH));
    } else {
      out.push(h('div', { class: 'kicker' }, 'Дело закрыто'), h('h2', null, S.over === 'won' ? 'Вы раскрыли дело' : 'Разгадка'),
        h('div', { class: 'ending paper' }, h('div', { class: 'stamp small' }, S.over === 'won' ? 'Раскрыто' : 'В архив'), paras(open_(C.final.epilogue))),
        details('solution', 'Как всё было на самом деле', paras(open_(C.final.solution)), S.over === 'gaveup'),
        pastChapters(NCH));
    }
    const y = el.scrollTop;
    el.replaceChildren(h('div', { class: 'pad' }, out));
    el.scrollTop = newPage ? 0 : y;
  }

  /* ----- directory ----- */
  const SORTED = LOCS.slice().sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  const DISTRICTS = Array.from(new Set(LOCS.map(l => l.district).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'ru'));
  const digits = s => s.replace(/\D/g, '');
  function placeStatus(loc) {
    const opened = S.opens.filter(o => o.loc === loc);
    return { opened, visit: opened.some(o => o.mode === 'visit'), call: opened.some(o => o.mode === 'call'),
      dead: opened.length && opened.every(o => o.body.dead) };
  }
  function buildDirectory() {
    const search = h('input', { type: 'search', class: 'search', placeholder: 'Имя, улица, телефон…', value: ui.q, autocomplete: 'off',
      oninput: e => { ui.q = e.target.value; renderList(); } });
    const sel = (first, items, key) => {
      const s = h('select', { 'aria-label': first, onchange: e => { ui[key] = e.target.value; renderList(); } },
        h('option', { value: '' }, first), items.map(c => h('option', { value: c }, c)));
      s.value = ui[key];
      return s;
    };
    return [h('div', { class: 'filters' }, search, h('div', { class: 'row' }, sel('Все категории', META.categories, 'cat'), sel('Все районы', DISTRICTS, 'district'))),
      h('div', { class: 'scroll' }, h('ul', { class: 'dir' }))];
  }
  function renderList() {
    const ul = app.querySelector('ul.dir');
    if (!ul) return;
    const q = norm(ui.q), qd = /^[\d\s+\-()]{3,}$/.test(ui.q) ? digits(ui.q) : '';
    const words = q.split(/\s+/).filter(Boolean);
    const rows = [];
    let letter = '';
    for (const l of SORTED) {
      if (ui.cat && l.cat !== ui.cat) continue;
      if (ui.district && l.district !== ui.district) continue;
      const hay = norm(`${l.name} ${l.address} ${l.district} ${l.cat} ${l.phone}`);
      if (words.length && !words.every(w => hay.includes(w)) && !(qd && digits(l.phone).includes(qd))) continue;
      const first = l.name.replace(/^[«"'(]+/, '').charAt(0).toUpperCase();
      if (first !== letter) { letter = first; rows.push(h('li', { class: 'letter' }, letter)); }
      const st = placeStatus(l);
      rows.push(h('li', null, h('button', { class: 'place' + (st.dead ? ' dead' : ''), 'data-loc': l.id, onclick: () => openPlace(l.id) },
        h('span', { class: 'pname' }, l.name),
        h('span', { class: 'paddr' }, `${l.address} · ${l.district}`),
        h('span', { class: 'pmeta' }, h('span', null, l.cat), h('span', null, l.phone)),
        st.opened.length ? h('span', { class: 'marks' },
          st.visit ? h('em', null, 'были') : null, st.call ? h('em', null, 'звонили') : null) : null)));
    }
    ul.replaceChildren(...(rows.length ? rows : [h('li', { class: 'empty' }, 'Никого не нашлось.')]));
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
  // A later version of a place repeats older facts; fold paragraphs the team has already read there.
  function entryText(o) {
    const seen = new Set();
    for (const p of S.opens) if (p.loc === o.loc && p.mode === o.mode && p.ver < o.ver) p.body.text.split(/\n{2,}/).forEach(x => seen.add(x.trim()));
    const all = o.body.text.split(/\n{2,}/);
    const known = all.filter(x => seen.has(x.trim()));
    if (!known.length || known.length === all.length) return paras(o.body.text);
    return [paras(all.filter(x => !seen.has(x.trim())).join('\n\n')),
      h('details', { class: 'again' }, h('summary', null, 'Уже слышали в прошлый раз'), paras(known.join('\n\n')))];
  }
  function entry(o) {
    return h('article', { class: 'result' + (o.body.dead ? ' dead' : ''), 'data-ev': o.ev.id },
      h('small', null, `${o.mode === 'visit' ? 'Поездка' : 'Звонок'} · ${nameOf(o.ev.by)}${o.ev.ch ? ` · ${o.ev.ch === FINAL ? 'финал' : 'глава ' + o.ev.ch}` : ''}`),
      o.body.img ? picture(o.body.img, o.loc.name) : null,
      entryText(o),
      o.drinker ? h('p', { class: 'drinker' }, `Тупик. Глоток: ${nameOf(o.drinker)}`) : null);
  }
  function go(loc, mode, again) {
    const verb = mode === 'visit' ? 'Едем' : 'Звоним';
    dialog(`${verb}${again ? ' снова' : ''}?`, `${loc.name}, ${mode === 'visit' ? loc.address : loc.phone}. Увидит вся команда.`, mode === 'visit' ? 'Поехали' : 'Звоним', () => {
      const ver = versionFor(loc, mode, S.chapter);
      const id = `o-${loc.id}-${mode}-${ver}`;
      emit({ id, type: 'open', loc: loc.id, mode, ver, ch: S.chapter });
      if (sheet && sheet.id === loc.id) { sheet.focus = id; sheet.sig = ''; renderSheet(); }
    });
  }
  function renderSheet() {
    if (!sheet) return;
    const loc = LOC.get(sheet.id);
    const opened = S.opens.filter(o => o.loc === loc);
    const sig = [S.chapter, sheet.focus, opened.map(o => o.ev.id + o.drinker + o.ev.by).join()].join('/');
    if (sig === sheet.sig) return;
    sheet.sig = sig;
    const actions = ['visit', 'call'].map(mode => {
      const ver = versionFor(loc, mode, S.chapter);
      const mine = opened.filter(o => o.mode === mode);
      const current = mine.find(o => o.ver >= ver);
      const base = mode === 'visit' ? 'Поехать' : 'Позвонить';
      if (current) {
        return h('button', { class: 'btn done', 'data-act': mode, onclick: () => { sheet.focus = current.ev.id; sheet.sig = ''; renderSheet(); } },
          mode === 'visit' ? 'Перечитать поездку' : 'Перечитать звонок');
      }
      return h('button', { class: 'btn primary', 'data-act': mode, onclick: () => go(loc, mode, mine.length > 0) }, mine.length ? base + ' снова' : base);
    });
    const ordered = opened.slice().reverse().sort((a, b) => (b.ev.id === sheet.focus) - (a.ev.id === sheet.focus));
    const body = h('div', { class: 'sheet' },
      h('button', { class: 'sheet-x', 'aria-label': 'Закрыть', onclick: closeSheet }, '×'),
      h('div', { class: 'kicker' }, loc.cat),
      h('h2', null, loc.name),
      h('p', { class: 'muted' }, `${loc.address}, ${loc.district}`, h('br'), `тел. ${loc.phone}`),
      h('div', { class: 'row actions' }, actions),
      h('button', { class: 'btn link', onclick: () => { closeSheet(); goTab('map'); mapFocus(loc); } }, 'Показать на карте'),
      ordered.map(entry),
      ordered.length ? h('button', { class: 'btn ghost big', onclick: closeSheet }, 'Закрыть') : null);
    const y = sheet.el.firstElementChild?.scrollTop || 0;
    sheet.el.replaceChildren(body);
    body.scrollTop = y;
    const f = body.querySelector('.result');
    if (f && sheet.focus && sheet.shown !== sheet.focus) { sheet.shown = sheet.focus; body.scrollTop = Math.max(0, f.offsetTop - 70); }
  }

  /* ----- notebook ----- */
  function buildLog() {
    return [h('div', { class: 'filters' }, h('input', { type: 'search', class: 'search', placeholder: 'Искать в записях…', value: ui.logQ, autocomplete: 'off',
      oninput: e => { ui.logQ = e.target.value; renderLog(); } })), h('div', { class: 'scroll' }, h('ul', { class: 'log' }))];
  }
  function renderLog() {
    const ul = app.querySelector('ul.log');
    if (!ul) return;
    const q = norm(ui.logQ);
    const rows = [];
    let shownCh = null;
    for (const o of S.opens.slice().reverse()) {
      if (q && !norm(`${o.loc.name} ${o.loc.address} ${o.body.text}`).includes(q)) continue;
      const ch = o.ev.ch || 1;
      if (ch !== shownCh) { shownCh = ch; rows.push(h('li', { class: 'letter' }, ch === FINAL ? 'Финал' : `Глава ${ch}`)); }
      const id = o.ev.id;
      const long = o.body.text.length > 160 || o.body.img;
      const isOpen = ui.expanded.has(id) || !long || !!q;
      const li = h('li', { class: 'note' + (o.body.dead ? ' dead' : '') + (isOpen ? '' : ' clip'), 'data-ev': id },
        h('button', { class: 'note-head', onclick: () => openPlace(o.loc.id, id) },
          h('b', null, o.loc.name), h('small', null, `${o.mode === 'visit' ? 'Поездка' : 'Звонок'} · ${nameOf(o.ev.by)}${o.body.dead ? ' · тупик' : ''}`)),
        h('div', { class: 'note-body' }, o.body.img ? picture(o.body.img, o.loc.name) : null, entryText(o)),
        long && !q ? h('button', { class: 'more' }, isOpen ? 'Свернуть' : 'Читать полностью') : null);
      li.querySelector('.more')?.addEventListener('click', () => {
        if (ui.expanded.has(id)) ui.expanded.delete(id); else ui.expanded.add(id);
        renderLog();
      });
      rows.push(li);
    }
    ul.replaceChildren(...(rows.length ? rows : [h('li', { class: 'empty' }, q ? 'Ничего не найдено.' : 'Здесь появится всё, что вы узнаете в поездках и по телефону.')]));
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
  const halfWidth = st => (st.kind === 'major' ? 9 : st.kind === 'rail' ? 8 : 5);

  // decorative houses along the streets, returned as one path
  function houses(map) {
    const rand = seeded(7), placed = new Map(), out = [];
    const segs = [];
    for (const st of map.streets || []) for (let i = 1; i < st.pts.length; i++) segs.push({ a: st.pts[i - 1], b: st.pts[i], st });
    const blocked = [...(map.water || []), ...(map.parks || [])].map(o => o.poly);
    const free = (x, y, rad) => {
      if (x < 8 || y < 8 || x > map.w - 8 || y > map.h - 8) return false;
      if (blocked.some(p => inPoly(x, y, p) || p.some((q, i) => segDist(x, y, q, p[(i + 1) % p.length]) < rad + 3))) return false;
      if (segs.some(g => segDist(x, y, g.a, g.b) < halfWidth(g.st) + rad * 0.8 + 2)) return false;
      const cx = Math.floor(x / 30), cy = Math.floor(y / 30);
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        if ((placed.get(`${cx + i},${cy + j}`) || []).some(o => Math.hypot(o[0] - x, o[1] - y) < o[2] + rad)) return false;
      }
      const k = `${cx},${cy}`;
      if (!placed.has(k)) placed.set(k, []);
      placed.get(k).push([x, y, rad]);
      return true;
    };
    for (const row of [0, 1]) {
      for (const g of segs) {
        if (g.st.kind === 'rail' || /мост$/i.test(g.st.name || '')) continue;
        const len = Math.hypot(g.b[0] - g.a[0], g.b[1] - g.a[1]);
        const ux = (g.b[0] - g.a[0]) / (len || 1), uy = (g.b[1] - g.a[1]) / (len || 1);
        for (const side of [1, -1]) {
          for (let d = 8; d < len - 6;) {
            const wide = 10 + rand() * 14, deep = 8 + rand() * 9;
            const off = side * (halfWidth(g.st) + 4 + deep / 2 + row * 21);
            const x = g.a[0] + ux * (d + wide / 2) - uy * off, y = g.a[1] + uy * (d + wide / 2) + ux * off;
            if (free(x, y, Math.min(wide, deep) * 0.55 + 1)) {
              const c = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([p, q]) =>
                `${(x + ux * p * wide / 2 - uy * q * deep / 2).toFixed(1)} ${(y + uy * p * wide / 2 + ux * q * deep / 2).toFixed(1)}`);
              out.push(`M${c.join('L')}Z`);
            }
            d += wide + 3 + rand() * 5;
          }
        }
      }
    }
    return out.join('');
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
      if (turn > 0.14) { out.push([pts[start], pts[i]]); start = i; }
    }
    return out;
  }

  function mapBuild() {
    const host = app.querySelector('.tab[data-tab="map"]');
    const map = META.map;
    const svg = s_('svg', { class: 'map' });
    const world = s_('g', {}, svg);
    s_('rect', { x: 0, y: 0, width: map.w, height: map.h, class: 'land' }, world);
    (map.districts || []).forEach((d, i) => s_('path', { d: pathOf(d.poly, true), class: 'district d' + (i % 8) }, world));
    for (const p of map.parks || []) s_('path', { d: pathOf(p.poly, true), class: 'park' }, world);
    s_('path', { d: trees(map.parks || []), class: 'trees' }, world);
    s_('path', { d: houses(map), class: 'houses' }, world);
    // outlines first, fills on top: touching bodies of water read as one
    for (const cls of ['shore', 'water']) for (const w of map.water || []) s_('path', { d: pathOf(w.poly, true), class: cls }, world);
    const structures = map.structures || [];
    for (const o of structures.filter(x => x.kind === 'land')) structure(o, world);
    const streets = map.streets || [];
    const isBridge = st => /мост$/i.test(st.name || '') && st.kind !== 'rail';
    const roads = streets.filter(x => x.kind !== 'rail');
    // all casings first, then all fills, so that crossings merge cleanly
    for (const st of roads) s_('path', { d: pathOf(st.pts), class: 'casing ' + (st.kind || 'minor') }, world);
    for (const kind of ['minor', 'major']) {
      for (const st of roads.filter(x => (x.kind || 'minor') === kind)) s_('path', { d: pathOf(st.pts), class: 'street ' + kind }, world);
    }
    for (const st of streets.filter(x => x.kind === 'rail')) {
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
  const fitScale = () => Math.min(M.w / META.map.w, M.h / META.map.h);
  function fit() {
    M.s = fitScale();
    M.tx = (M.w - META.map.w * M.s) / 2; M.ty = (M.h - META.map.h * M.s) / 2;
  }
  function mapResize() {
    if (!M) return;
    const w = M.stage.clientWidth, hgt = M.stage.clientHeight;
    if (!w || !hgt) return;
    const oldW = M.w, oldH = M.h;
    M.w = w; M.h = hgt;
    M.svg.setAttribute('viewBox', `0 0 ${w} ${hgt}`);
    if (!M.s) {
      M.s = Math.max(w / META.map.w, hgt / META.map.h);
      M.tx = (w - META.map.w * M.s) / 2; M.ty = (hgt - META.map.h * M.s) / 2;
    } else { M.tx += (w - oldW) / 2; M.ty += (hgt - oldH) / 2; }
    if (M.pending) { const p = M.pending; M.pending = null; p(); }
    draw();
  }
  function clamp() {
    M.s = Math.min(4, Math.max(fitScale() * 0.9, M.s));
    const mx = M.w / 2, my = M.h / 2;
    M.tx = Math.min(mx, Math.max(mx - META.map.w * M.s, M.tx));
    M.ty = Math.min(my, Math.max(my - META.map.h * M.s, M.ty));
  }
  function zoomAt(x, y, s) {
    s = Math.min(4, Math.max(fitScale() * 0.9, s));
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
    const run = () => { M.sel = loc.id; M.hl.setAttribute('d', ''); mapUpdate(); centerOn(loc.x, loc.y, Math.max(M.s, 1.2)); };
    if (M.w) run(); else M.pending = run;
  }
  function mapUpdate() {
    if (!M) return;
    for (const p of M.pins) {
      const st = placeStatus(p.l);
      p.state = !st.opened.length ? '' : st.dead ? 'dead' : 'seen';
      p.g.setAttribute('class', `pin ${p.state}${M.sel === p.l.id ? ' sel' : ''}`);
    }
    draw();
  }
  function draw() {
    if (!M || M.raf) return;
    M.raf = requestAnimationFrame(() => { if (!M) return; M.raf = 0; paint(); });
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
    if (M.s < 1.2) return zoomAt(x, y, M.s * 2);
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
        const s = Math.min(4, Math.max(fitScale() * 0.9, M.s * dist(after) / dist(before)));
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
    const map = META.map;
    const res = [];
    const done = () => { list.hidden = true; input.blur(); };
    const frame = pts => {
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      const s = Math.min(1.6, (M.w - 60) / Math.max(1, x1 - x0), (M.h - 140) / Math.max(1, y1 - y0));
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
      if (norm(m.name).includes(q)) res.push([m.name, 'ориентир', () => { M.sel = null; M.hl.setAttribute('d', ''); mapUpdate(); centerOn(m.x, m.y, Math.max(M.s, 1.1)); }]);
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

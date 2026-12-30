'use strict';
/* The detective board for a TV: a read-only view of one room.
   It publishes no game events (only which page it shows, for the phones' page buttons), so it is not a player, takes no turn for sips and never shows in the lobby.
   It shows only what the team has already found (trips that gave nothing are left out) and the notes the players wrote themselves; no answers, hints, endings, dead-end flags or scores.
   The obfuscation, event validation, merge order and the relevant part of fold() mirror app.js: keep them in step. */
(function () {
  const C = window.CASE;
  const stage = document.getElementById('stage');
  if (!C) { stage.innerHTML = '<p class="boot">Не удалось загрузить дело. Обновите страницу.</p>'; return; }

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
  const LOC = new Map(C.locations.map(l => [l.id,
    Object.assign({ id: l.id, visit: l.visit || [], call: l.call || [] }, open_(l.b), l.lookup ? { lookup: open_(l.lookup) } : null)]));
  const BRIEF = C.briefing ? open_(C.briefing) : null;
  const NCH = C.chapters.length, FINAL = NCH + 1;
  const ENT = new Map((META.board || []).map(e => [e.id, e]));
  document.title = META.title + ' · доска';

  /* ---------- storage ---------- */
  const store = {
    get(k, d) { try { const v = localStorage.getItem('sd:' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('sd:' + k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
    del(k) { try { localStorage.removeItem('sd:' + k); } catch (e) { /* ignore */ } }
  };
  const rnd = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');
  const params = new URLSearchParams(location.search);
  const BROKERS = params.get('broker')
    ? params.getAll('broker').join(',').split(',').filter(Boolean)
    : ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
  const PREFIX = 'sdet/v1';

  /* ---------- events (receive only) ---------- */
  let room = null, events = new Map(), links = [], synced = false, syncTimer = null;
  function valid(e) {
    return e && typeof e.id === 'string' && /^[\w.\-]{1,80}$/.test(e.id) && Number.isInteger(e.lc) && e.lc > 0 && e.lc < 1e9 &&
      typeof e.by === 'string' && e.by.length <= 24 && typeof e.type === 'string';
  }
  const cmp = (a, b) => a.lc - b.lc || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const rank = e => `${String(e.lc).padStart(10, '0')}|${e.by}|${JSON.stringify(e, Object.keys(e).sort())}`;
  const WANTED = ['join', 'start', 'brief', 'open', 'query', 'submit', 'next', 'note'];   // the rest never changes the board
  const cacheKey = () => `tv:${C.gid}:${room}`;

  function merge(e) {
    if (!WANTED.includes(e.type)) return false;
    const have = events.get(e.id);
    // the players' notes are editable (newest write wins); the rest is write-once (earliest copy wins)
    if (have && (e.type === 'note' ? rank(e) <= rank(have) : rank(e) >= rank(have))) return false;
    events.set(e.id, e);
    return true;
  }
  let queued = false;
  function changed() {
    if (queued) return;
    queued = true;
    setTimeout(() => { queued = false; store.set(cacheKey(), Array.from(events.values())); render(); }, 150);
  }
  function startLink(l) {
    const client = window.mqtt.connect(l.url, {
      clientId: 'sdtv_' + rnd(14), clean: true, keepalive: 20, reconnectPeriod: 2500, connectTimeout: 8000, resubscribe: false
    });
    l.client = client;
    client.on('connect', () => {
      l.up = true; render();
      client.subscribe(`${topicBase}/e/#`, { qos: 1 }, err => { if (!err && l.client === client) bumpSync(); });
      client.subscribe(`${topicBase}/tvc`);
      announce();
    });
    client.on('message', (topic, payload) => {
      if (l.client !== client) return;
      if (topic === `${topicBase}/tvc`) return remote(payload);
      let ev;
      try { ev = JSON.parse(payload.toString()); } catch (e) { return; }
      if (!valid(ev) || topic !== `${topicBase}/e/${ev.id}`) return;
      bumpSync();
      if (merge(ev)) changed();
    });
    const down = () => { if (l.client === client && l.up) { l.up = false; render(); } };
    client.on('close', down);
    client.on('offline', down);
    client.on('error', () => { /* reconnect handles it */ });
  }
  function bumpSync() {
    if (synced) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { synced = true; render(); }, 1200);
  }
  function stopLink(l) {
    const c = l.client; l.client = null; l.up = false;
    if (c) { try { c.end(true); } catch (e) { /* ignore */ } }
  }
  let topicBase = '';
  function enterRoom(code) {
    links.forEach(stopLink);
    clearTimeout(syncTimer);
    room = code; synced = false;
    events = new Map();
    for (const e of store.get(cacheKey(), [])) if (valid(e)) merge(e);
    store.set('tvroom:' + C.gid, code);
    const u = new URL(location.href);
    u.searchParams.set('room', code);
    history.replaceState(null, '', u);
    topicBase = `${PREFIX}/${hex8(fnv1a(C.gid + '|' + room))}${hex8(fnv1a(room + '#' + C.gid))}`;
    links = BROKERS.map(url => ({ url, client: null, up: false }));
    links.forEach(startLink);
    seen = null; screen = ''; page = 0; pageCount = 1; latest = 0;
    render();
  }
  function askRoom() {
    links.forEach(stopLink); links = []; clearTimeout(syncTimer);
    room = null; events = new Map(); screen = '';
    store.del('tvroom:' + C.gid);
    const u = new URL(location.href);
    u.searchParams.delete('room');
    history.replaceState(null, '', u);
    render();
  }
  function reconnect() { if (room) links.forEach(l => { stopLink(l); startLink(l); }); }
  window.addEventListener('online', reconnect);

  /* ---------- what has been found, in the order it was found ---------- */
  const versionText = (loc, mode, ver) => {
    const v = ver && loc[mode].find(e => e.from === ver);
    if (v) return open_(v.b);
    const list = META.filler[mode];                       // a stock text, exactly as the phones show it
    const text = list[fnv1a(loc.id + mode) % list.length];
    return { text, card: loc.fill[mode], dead: true };
  };

  function fold() {
    const finds = [], notes = [], opens = [], solved = new Set(), next = new Set(), keys = new Set(), shown = new Set();
    let chapter = 1, started = false, briefed = false, players = 0, batch = 0;
    function add(key, group, kind, body) {
      if (keys.has(key)) return;
      keys.add(key);
      const card = body.card;
      const whole = typeof body.text === 'string' ? body.text.replace(/\s+/g, ' ').trim() : '';
      finds.push({ key, group, kind, batch, t: card.t, x: whole || card.x || '', e: card.e.filter(id => ENT.has(id)), img: (kind !== 'doc' && body.img) || null });
    }
    function materials(n) {                               // what the phones show once chapter n begins
      if (!started || (BRIEF && !briefed) || n > NCH) return;
      if (n === 1 && BRIEF) add('brief', 1, 'doc', BRIEF);
      if (shown.has(n)) return;
      shown.add(n);
      const ch = C.chapters[n - 1];
      // the newspaper is never on the board: what the players spot there, they write down themselves
      open_(ch.docs).forEach((d, i) => { if (!d.noBoard && !/газет/i.test(d.card.t)) add(`doc-${n}-${i}`, n, 'doc', d); });
    }
    for (const e of Array.from(events.values()).sort(cmp)) {
      batch++;
      if (e.type === 'join') players++;
      else if (e.type === 'start') { started = true; materials(chapter); }
      else if (e.type === 'brief') { briefed = true; materials(chapter); }
      else if (e.type === 'open') {
        const loc = LOC.get(e.loc);
        if (!loc || (e.mode !== 'visit' && e.mode !== 'call') || (e.ver && !loc[e.mode].some(v => v.from === e.ver))) continue;
        // opened again with nothing new: no new card
        if (opens.some(p => p.loc === loc && p.mode === e.mode && p.ver >= e.ver)) continue;
        opens.push({ loc, mode: e.mode, ver: e.ver });
        const body = versionText(loc, e.mode, e.ver);
        if (!body.dead) add(`o-${loc.id}-${e.mode}-${e.ver}`, +e.ch || 1, e.mode, body);   // a trip that found nothing is not a clue
      } else if (e.type === 'query') {
        const loc = LOC.get(e.loc);
        if (!loc || !loc.lookup || typeof e.q !== 'string') continue;
        const ch = +e.ch || 1;
        const hit = window.Match.lookup(e.q, loc.lookup.entries.filter(x => (x.from || 1) <= ch));
        if (hit) add(`q-${loc.id}-${loc.lookup.entries.indexOf(hit)}`, ch, 'lookup', hit);
      } else if (e.type === 'note') {
        if (!e.del && typeof e.text === 'string' && typeof e.who === 'string' && Number.isInteger(e.born)) notes.push(e);
      } else if (e.type === 'submit') {
        solved.add(String(e.ch));
      } else if (e.type === 'next') next.add(+e.ch);
      while (chapter <= NCH && next.has(chapter) && solved.has(String(chapter))) { chapter++; materials(chapter); }
    }
    notes.sort((a, b) => b.born - a.born || (a.id < b.id ? -1 : 1));
    return { finds, notes, chapter, players, started, over: solved.has('f') };
  }

  /* ---------- DOM ---------- */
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
  const SVG = 'http://www.w3.org/2000/svg';
  function s_(tag, attrs, parent) {
    const el = document.createElementNS(SVG, tag);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    if (parent) parent.append(el);
    return el;
  }
  const box = (el, x, y, w, hgt) => {
    el.style.left = x + 'px'; el.style.top = y + 'px';
    if (w != null) el.style.width = w + 'px';
    if (hgt != null) el.style.height = hgt + 'px';
    return el;
  };
  // Two ways of showing: a single 1920x1080 stage scaled to the screen (code entry, waiting), and the board,
  // where every page is a screen of its own, one under another, so that a TV can scroll it by itself.
  const fit = () => Math.min(window.innerWidth / 1920, window.innerHeight / 1080);
  function scale() {
    const board = document.documentElement.classList.contains('scroll');
    const k = fit(), x = (window.innerWidth - 1920 * k) / 2, y = (window.innerHeight - 1080 * k) / 2;
    const move = `translate(${x}px,${y}px) scale(${k})`;
    stage.style.transform = board ? 'none' : move;
    if (!board) return;
    for (const slot of stage.querySelectorAll('.slot')) {
      slot.style.height = window.innerHeight + 'px';
      slot.firstChild.style.transform = move;
    }
    window.scrollTo(0, page * window.innerHeight);
  }
  function scrolling(on) {
    document.documentElement.classList.toggle('scroll', on);
    if (!on) window.scrollTo(0, 0);
    scale();
  }
  window.addEventListener('resize', scale);

  /* ---------- screens ---------- */
  let screen = '';        // signature of what is on the stage
  let seen = null;        // cards and chips already on the board, so that only new ones animate

  function renderJoin() {
    if (screen === 'join') return;
    screen = 'join';
    scrolling(false);
    const input = h('input', { maxlength: 4, placeholder: 'КОД', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Код комнаты' });
    const status = h('p', null, 'Код из четырёх букв виден на телефонах: кнопка в правом верхнем углу.');
    const go = () => {
      const code = input.value.toUpperCase().replace(/[^A-Z]/g, '');
      if (code.length === 4) enterRoom(code); else status.textContent = 'Код комнаты: 4 латинские буквы.';
    };
    input.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
    stage.replaceChildren(h('div', { class: 'center' }, h('h1', null, META.title), h('p', null, 'Доска следствия. Введите код игры.'),
      input, h('button', { class: 'btn', onclick: go }, 'Открыть доску'), status));
    input.focus();
  }
  function renderWait(s) {
    const up = links.some(l => l.up);
    const text = !up ? 'Нет связи с сервером, пробуем ещё раз…'
      : s.started ? 'Команда читает брифинг…'
        : s.players ? `Игроков в комнате: ${s.players}. Доска оживёт, как только начнётся расследование.`
          : synced ? 'В этой комнате пока никого нет. Проверьте код.' : 'Ищем игру…';
    const sig = 'wait|' + text;
    if (screen === sig) return;
    screen = sig;
    scrolling(false);
    stage.replaceChildren(h('div', { class: 'center' }, h('h1', null, META.title), h('div', { class: 'code' }, room), h('p', null, text),
      h('button', { class: 'btn', onclick: askRoom }, 'Другой код')));
  }

  const SILHOUETTE = {
    person: '<circle cx="17" cy="15" r="8"/><path d="M3 40c1-12 7-15 14-15s13 3 14 15z"/>',
    number: '<path d="M11 8h4l-1 7h6l1-7h4l-1 7h4v4h-5l-1 5h4v4h-5l-1 7h-4l1-7h-6l-1 7H5l1-7H3v-4h4l1-5H5v-4h4zm2 11-1 5h6l1-5z"/>',
    place: '<path d="M5 34V18l12-9 12 9v16H20V24h-6v10z"/>'
  };
  const KIND = { visit: 'Поездка', call: 'Звонок', lookup: 'Справка', doc: 'Материалы дела' };
  const COLS = 7, LEFT = 36, WIDTH = 1848, GAP = 16, ROWGAP = 16, TOP = 100, BOTTOM = 1064;
  const CHIP_COLS = 10, CHIP_GAP = 14, CHIP_W = (WIDTH - CHIP_GAP * (CHIP_COLS - 1)) / CHIP_COLS;
  const CENTRE_OUT = [4, 5, 3, 6, 2, 7, 1, 8, 0, 9];     // a chip keeps its slot; the first ones sit in the middle
  const SIDE = 300, SIDE_GAP = 24;                       // the column for the players' own notes, on the right
  const CHIP_ROWS = 2;                                   // when there are more, the most recently named stay

  // People/numbers/places on the board: named by at least two found clues.
  // The order is the moment each one got there, so earlier chips never move when later ones appear.
  function chipsFor(finds, cols) {
    const total = new Map(), latest = new Map(), order = [];
    for (const f of finds) {
      for (const id of f.e) {
        latest.set(id, Math.max(latest.get(id) || 0, f.batch));
        total.set(id, (total.get(id) || 0) + 1);
        if (total.get(id) === 2) order.push(id);
      }
    }
    const max = cols * CHIP_ROWS;
    if (order.length <= max) return order;
    const keep = new Set(order.slice().sort((a, b) => latest.get(b) - latest.get(a)).slice(0, max));
    return order.filter(id => keep.has(id));
  }

  const tilt = key => ((fnv1a(key) % 29) - 14) / 10;

  // the team's own guesses: handwritten sticky notes in their own column, never wired to anything
  function renderNotes(sheet, notes, fresh) {
    const list = h('div', { class: 'memos' });
    const more = h('p', { class: 'more' });
    const col = h('aside', { id: 'notes' }, h('h3', null, 'Наша версия'), list, more);
    sheet.append(col);
    const els = notes.map((n, i) => h('div', { class: `memo c${fnv1a(n.who) % 4}${i ? '' : ' newest'}${fresh('memo-' + n.id + n.lc)}`, 'data-note': n.id },
      i ? null : h('em', null, 'свежая'), h('p', null, n.text), h('b', null, `— ${n.who}`)));
    els.forEach((el, i) => { el.style.rotate = (i ? tilt(notes[i].id) : 0) + 'deg'; list.append(el); });
    const fits = () => list.scrollHeight <= list.clientHeight;
    for (const size of [40, 37, 34]) { list.style.fontSize = size + 'px'; if (fits()) break; }
    let hidden = 0;
    while (!fits() && list.children.length > 1) { list.lastElementChild.remove(); hidden++; }
    more.textContent = hidden ? `Ещё ${hidden} — в телефонах, «Блокнот»` : '';
  }

  /* Every clue is shown with its whole text. If all of them fit on one screen they are all on it; otherwise the board
     has pages, newest first, turned with the arrows of the remote. Nothing ever turns on its own. */
  let page = 0, pageCount = 1, latest = 0, current = null;
  const heights = new Map();                                // measured once per card, so that turning a page is quick
  function turn(d) {
    const next = Math.max(0, Math.min(pageCount - 1, page + d));
    if (next === page || !current) return;
    go(next);
  }
  function go(next) {
    page = next;
    window.scrollTo(0, page * window.innerHeight);
    announce();
  }
  // The TV's own scrolling (the channel buttons on many of them): however far it moved, that is one page or more.
  let rest = null;
  window.addEventListener('scroll', () => {
    clearTimeout(rest);
    rest = setTimeout(() => {
      if (!document.documentElement.classList.contains('scroll')) return;
      const H = window.innerHeight, at = window.scrollY / H;
      let next = Math.round(at);
      if (Math.abs(at - next) * H > 4) next = at > page ? Math.max(page + 1, next) : Math.min(page - 1, next);
      next = Math.max(0, Math.min(pageCount - 1, next));
      if (next !== page) go(next);
      else if (Math.abs(window.scrollY - page * H) > 4) window.scrollTo(0, page * H);
    }, 120);
  }, { passive: true });
  // Phones can turn the pages too (tvpager.js): the board says which page it shows, and does what a phone asks.
  // Nothing of the game is published, so the board still is not a player.
  function announce() {
    if (!room) return;
    const msg = JSON.stringify({ page, pages: pageCount });
    for (const l of links) if (l.client && l.client.connected) l.client.publish(`${topicBase}/tv`, msg);
  }
  setInterval(announce, 3000);
  const asked = new Set();                                  // the same request arrives once from each broker
  function remote(payload) {
    let m;
    try { m = JSON.parse(payload.toString()); } catch (e) { return; }
    if (!m || typeof m.id !== 'string' || (m.d !== 1 && m.d !== -1) || asked.has(m.id)) return;
    asked.add(m.id);
    turn(m.d);
  }
  // The arrows, and whatever a TV browser sends for the channel and track buttons (names, or the old TV key codes).
  const NEXT_KEYS = ['ArrowRight', 'ArrowDown', 'PageDown', 'ChannelDown', 'MediaTrackNext', 428, 34, 417, 425];
  const PREV_KEYS = ['ArrowLeft', 'ArrowUp', 'PageUp', 'ChannelUp', 'MediaTrackPrevious', 427, 33, 412, 424];
  window.addEventListener('keydown', e => {
    const has = list => list.includes(e.key) || list.includes(e.keyCode);
    const d = has(NEXT_KEYS) ? 1 : has(PREV_KEYS) ? -1 : 0;
    if (!d) { if (room && e.key !== 'Enter') showKey(e.keyCode); return; }
    if (!document.documentElement.classList.contains('scroll')) return;
    // let the TV scroll by itself; only if nothing moved, turn the page here
    const before = window.scrollY;
    setTimeout(() => { if (Math.abs(window.scrollY - before) < 2) turn(d); }, 90);
  });
  // a button the board does not know: show its number for a moment, so that it can be added
  let keyTimer = null;
  function showKey(code) {
    let el = document.getElementById('key');
    if (!el) { el = h('div', { id: 'key', style: 'position:absolute;left:12px;bottom:4px;z-index:20;color:#b8ad97;font-size:22px' }); document.body.append(el); }
    el.textContent = `кнопка пульта: ${code}`;
    clearTimeout(keyTimer);
    keyTimer = setTimeout(() => el.remove(), 4000);
  }

  function renderBoard(s) {
    current = s;
    const finds = s.finds;
    const up = links.filter(l => l.up).length;
    const last = finds.reduce((m, f) => Math.max(m, f.batch), 0);
    if (last > latest) { latest = last; page = 0; }          // something new was found: back to the first page
    const sig = 'board|' + [s.chapter, s.over, up > 0, finds.map(f => f.key).join(), s.notes.map(n => `${n.id}:${n.lc}`).join()].join('|');
    if (screen === sig) return;
    screen = sig;
    const first = seen === null;
    if (first) seen = new Set();
    const fresh = key => { const is = !first && !seen.has(key); seen.add(key); return is ? ' pop' : ''; };

    // a case in one piece says nothing about chapters
    const where = s.over ? 'дело закрыто' : NCH < 2 ? '' : s.chapter === FINAL ? 'финал' : `глава ${s.chapter}`;
    const side = s.notes.length ? SIDE + SIDE_GAP : 0;
    const draw = plan(finds, last, WIDTH - side, fresh);
    const sheets = [];
    for (let i = 0; i < pageCount; i++) sheets.push(h('div', { class: 'sheet' }));
    const keep = page;
    scrolling(true);
    stage.replaceChildren(...sheets.map(sheet => h('div', { class: 'slot' }, sheet)));
    sheets.forEach((sheet, i) => {
      const pager = h('div', { class: 'pager' });
      sheet.append(h('header', null,
        h('h1', null, META.title + ' ', where ? h('em', null, '· ' + where) : null),
        pager,
        h('div', { class: 'meta' },
          h('span', null, 'Улик: ', h('b', { class: 'count' }, String(finds.length))),
          h('button', { onclick: askRoom, title: 'Другая комната' }, room),
          h('i', { class: 'dot' + (up ? '' : ' off'), title: up ? 'на связи' : 'нет связи' }))));
      if (pageCount > 1) pager.append(
        h('button', { class: i ? '' : 'none', onclick: () => turn(-1) }, '▲ вверх: новее'),
        h('span', null, `Страница ${i + 1} из ${pageCount}`),
        h('button', { class: i < pageCount - 1 ? '' : 'none', onclick: () => turn(1) }, '▼ вниз: старее'));
      draw(sheet, i);
      if (side) renderNotes(sheet, s.notes, fresh);
    });
    page = keep;
    scale();
    announce();
  }

  const HUES = ['#e0453d', '#3d8fd6', '#4caf50', '#b05fc8', '#e07b16', '#12a3a4', '#d14783', '#8183e8', '#b98a63', '#8aa80c'];
  const GUT = 14, ROW = 18;
  function cardEl(f) {
    return h('div', { class: `card wall ${f.kind}`, 'data-key': f.key },
      h('div', { class: 'lab' }, f.t),
      f.img ? h('div', { class: 'pic' }, h('img', { src: f.img, alt: '' })) : null,
      f.x ? h('div', { class: 'x' }, f.x) : null);
  }
  // Put cards, in the given order, into columns; what does not fit below starts the next page. Long texts are two columns wide.
  function pack(finds, width, zone, cols, size, cache) {
    const cw = (width - GUT * (cols - 1)) / cols;
    const probe = h('div', { class: 'probe', style: `font-size:${size}px` });
    stage.append(probe);
    const items = finds.map(f => {
      let span = 1;
      const measure = () => {
        const w = Math.floor(span * cw + (span - 1) * GUT), key = `${f.key}|${w}|${size}`;
        if (!cache.has(key)) {
          const el = cardEl(f);
          el.style.width = w + 'px';
          probe.append(el);
          cache.set(key, el.offsetHeight);
          el.remove();
        }
        return { f, span, w, hgt: cache.get(key) };
      };
      let m = measure();
      while (m.hgt > zone * 0.66 && span < 3) { span++; m = measure(); }   // a very long text goes wider, not off the screen
      return m;
    });
    probe.remove();
    const pages = [];
    let used = null, list = null;
    const fresh = () => { used = Array(cols).fill(0); list = []; pages.push(list); };
    const spot = it => {
      let best = null;
      for (let c = 0; c + it.span <= cols; c++) {
        const y = Math.max(...used.slice(c, c + it.span));
        if (y + it.hgt <= zone && (!best || y < best.y)) best = { c, y };
      }
      return best;
    };
    // newest first; when the next one no longer fits, a shortly older and smaller one may fill the gap
    const left = items.slice();
    while (left.length) {
      fresh();
      for (let i = 0; i < left.length && i < 8;) {
        const at = spot(left[i]) || (list.length ? null : { c: 0, y: 0 });
        if (!at) { i++; continue; }
        const it = left.splice(i, 1)[0];
        list.push({ ...it, x: at.c * (cw + GUT), y: at.y });
        for (let c = at.c; c < at.c + it.span; c++) used[c] = at.y + it.hgt + ROW;
      }
    }
    if (!pages.length) fresh();
    return { pages, size };
  }
  function plan(finds, last, width, fresh) {
    const nameCols = width > 1600 ? 10 : 8;
    const names = chipsFor(finds, nameCols);
    const nameRows = Math.max(1, Math.ceil(names.length / nameCols));
    const across = Math.ceil(names.length / nameRows);
    const nameW = Math.min(230, (width - 10 * (across - 1)) / Math.max(1, across)), nameH = 46;
    const bandH = names.length ? nameRows * (nameH + 8) - 8 : 0;
    const top = TOP + (bandH ? bandH + 30 : 6), zone = BOTTOM - top;

    const cards = finds.slice().reverse();                  // newest first
    const cache = heights, colsFor = width > 1600 ? [6, 5, 7, 8] : [5, 4, 6];
    let best = null;
    // one screen for everything, in the largest type that allows it
    if (finds.reduce((n, f) => n + f.x.length, 0) < 9000) {
      for (const size of [28, 25, 23, 21, 20, 19, 18, 17]) {
        for (const cols of colsFor) {
          const p = pack(cards, width, zone, cols, size, cache);
          if (p.pages.length === 1) { best = p; break; }
        }
        if (best) break;
      }
    }
    if (!best) for (const cols of colsFor.slice(0, 3)) {
      const p = pack(cards, width, zone, cols, 20, cache);
      if (!best || p.pages.length < best.pages.length) best = p;
    }
    pageCount = best.pages.length;
    page = Math.min(page, pageCount - 1);

    const news = new Map(names.map(id => [id, fresh('chip-' + id)]));
    const hot = finds.filter(f => f.batch === last).length <= 3;
    return (sheet, index) => {
    const chipAt = new Map();
    const step = (width - nameW) / Math.max(1, across - 1);
    names.forEach((id, i) => {
      const e = ENT.get(id), hue = HUES[i % HUES.length];
      const el = h('div', { class: `tag ${e.kind}${news.get(id)}`, 'data-ent': id, style: `--hue:${hue}` },
        h('b', null, e.name), e.stamp ? h('span', { class: 'stamp' }, e.stamp) : null);
      const x = LEFT + (across > 1 ? Math.floor(i / nameRows) * step : (width - nameW) / 2), y = TOP + (i % nameRows) * (nameH + 8);
      box(el, x, y, nameW, nameH);
      sheet.append(el);
      chipAt.set(id, { x, y, hue });
    });

    const wires = s_('svg', { class: 'wires', width: 1920, height: 1080 });   // under the cards: no thread ever crosses a text
    const heads = s_('svg', { class: 'pins', width: 1920, height: 1080 });    // the pins stay on top, in the colour of the name
    const placed = best.pages[index].map(it => {
      const x = LEFT + it.x, y = top + it.y;
      const el = cardEl(it.f);
      el.style.fontSize = best.size + 'px';
      box(el, x, y, it.w);
      const newest = hot && it.f.batch === last;
      if (newest) el.classList.add('new');
      if (fresh(it.f.key)) el.classList.add('pop');
      sheet.append(el);
      return { f: it.f, x, y, w: it.w, newest };
    });
    for (const p of placed.slice().sort((a, b) => a.newest - b.newest)) {
      const ids = p.f.e.filter(id => chipAt.has(id));
      ids.forEach((id, k) => {
        const c = chipAt.get(id);
        const from = [Math.round(p.x + p.w / 2 + (k - (ids.length - 1) / 2) * 16), p.y + 1];
        const to = [Math.round(c.x + nameW / 2 + (p.x + p.w / 2 - c.x - nameW / 2) / 12), c.y + nameH - 3];
        const color = p.newest ? '#f2c24e' : c.hue;
        s_('path', { d: `M${from} Q${(from[0] + to[0]) / 2},${(from[1] + to[1]) / 2 + 14} ${to}`, stroke: color,
          'stroke-width': p.newest ? 5 : 2, opacity: p.newest ? 0.9 : 0.65, fill: 'none' }, wires);
        s_('circle', { cx: from[0], cy: from[1], r: 5, fill: color, stroke: '#0008', 'stroke-width': 1.5 }, heads);
      });
    }
    const n = placed.find(p => p.newest);
    if (n) sheet.append(box(h('div', { class: 'badge' }, 'НОВОЕ'), Math.min(n.x + n.w - 80, 1810), n.y - 14));
    sheet.append(wires, heads);
    };
  }

  function render() {
    if (!room) return renderJoin();
    const s = fold();
    if (s.finds.length) renderBoard(s); else renderWait(s);
  }

  /* ---------- boot ---------- */
  // keep the TV (or the laptop behind it) awake where the browser allows it
  const awake = () => { if (navigator.wakeLock && !document.hidden) navigator.wakeLock.request('screen').catch(() => {}); };
  document.addEventListener('visibilitychange', () => { awake(); if (!document.hidden) reconnect(); });
  awake();
  scale();
  const code = (params.get('room') || store.get('tvroom:' + C.gid, '') || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (code.length === 4) enterRoom(code); else render();
  if (document.fonts) {
    // notes are fitted by height, so measure again once their font is there
    Promise.all([document.fonts.load('600 30px NoteHand', 'Версия v'), document.fonts.ready]).catch(() => {}).then(() => { screen = ''; render(); });
  }
})();

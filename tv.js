'use strict';
/* The detective board for a TV: a read-only view of one room.
   It only subscribes: nothing is ever published, so it is not a player, takes no turn for sips and never shows in the lobby.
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
    });
    client.on('message', (topic, payload) => {
      if (l.client !== client) return;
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
      finds.push({ key, group, kind, batch, t: card.t, x: whole || card.x || '', e: card.e.filter(id => ENT.has(id)), img: (kind !== 'doc' && body.img) || null, face: (kind !== 'doc' && body.face) || null });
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

  const LEFT = 36, WIDTH = 1848, TOP = 100, BOTTOM = 1064;
  const SIDE = 300, SIDE_GAP = 24;                       // the column for the players' own notes, on the right
  const CHIP_ROWS = 1;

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
  }

  /* The look of a real detective board. A person is a round portrait, a place a blue street sign, a number a white tag;
     every clue is a paper note under a sign that says where it came from, with its whole text. Notes that name the same
     one hang in a chain under that one, and each name in a text is marked in the colour of its portrait. */
  const HUES = ['#e0453d', '#3d8fd6', '#4caf50', '#b05fc8', '#e07b16', '#12a3a4', '#d14783', '#8183e8', '#b98a63', '#8aa80c'];
  const GUT = 30, GAPY = 24, HUB = 96, SIZES = [26, 23, 21, 20];
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // a name in any of its endings: «Тася», «Таси», «Тасю»
  const nameRe = name => new RegExp('(?<![\\p{L}\\d])' + name.split(' ').map(w => {
    const stem = w.length > 3 ? w.replace(/[аяыиейьо]$/i, '') : w;
    return /\d/.test(w) ? esc(w) : esc(stem) + '\\p{L}{0,3}';
  }).join('\\s+') + '(?![\\p{L}\\d])', 'gu');
  function marked(text, marks) {
    const hits = [];
    for (const m of marks) {
      m.re.lastIndex = 0;
      for (let r; (r = m.re.exec(text));) hits.push([r.index, r.index + r[0].length, m.hue]);
    }
    if (!hits.length) return text;
    hits.sort((a, b) => a[0] - b[0]);
    const out = [];
    let at = 0;
    for (const [from, to, hue] of hits) {
      if (from < at) continue;
      out.push(text.slice(at, from), h('mark', { style: `border-color:${hue};background:${hue}47` }, text.slice(from, to)));
      at = to;
    }
    out.push(text.slice(at));
    return out;
  }
  function cardEl(f, marks) {
    return h('div', { class: `card note ${f.kind}`, 'data-key': f.key },
      h('div', { class: 'sign' }, f.t),
      h('div', { class: 'paper' },
        f.img ? h('div', { class: 'pic' }, h('img', { src: f.img, alt: '' })) : null,
        f.face ? h('img', { class: 'face', src: f.face, alt: '' }) : null,
        f.x ? h('div', { class: 'x' }, marked(f.x, marks.filter(m => f.e.includes(m.id)))) : null));
  }
  // The portrait of a person, only if the team has already seen it: on a note whose sign carries that very name.
  function faceOf(e, finds) {
    if (e.kind !== 'person') return null;
    const re = nameRe(e.name);
    const seenFaces = new Set(finds.filter(f => { re.lastIndex = 0; return f.face && re.test(f.t); }).map(f => f.face));
    return seenFaces.size === 1 ? [...seenFaces][0] : null;
  }
  function hubEl(e, hue, face) {
    const portrait = e.kind === 'person';
    return h('div', { class: `hub ${e.kind}`, 'data-ent': e.id, style: `--hue:${hue}` },
      portrait ? h('i', null, face ? h('img', { src: face, alt: '' }) : e.name[0]) : null,
      h('b', null, e.name), e.stamp ? h('span', { class: 'stamp' }, e.stamp) : null);
  }

  // Columns of notes. A chain stays in one column while it fits and goes on in the next one under the same portrait.
  function pack(groups, width, cols, size, marks) {
    const w = Math.floor((width - GUT * (cols - 1)) / cols), zone = BOTTOM - TOP;
    const probe = h('div', { class: 'probe' });
    stage.append(probe);
    const measure = (f, hub) => {
      const room_ = zone - (hub ? HUB + GAPY : 0);
      let fs = size, hgt;
      for (;;) {                                            // a very long text gets smaller letters, not cut
        const names = marks.filter(m => f.e.includes(m.id)).length;
        const key = `${f.key}|${w}|${fs}|${names}`;
        if (!heights.has(key)) {
          const el = cardEl(f, marks);
          el.style.width = w + 'px'; el.style.fontSize = fs + 'px';
          probe.append(el);
          heights.set(key, el.offsetHeight);
          el.remove();
        }
        hgt = heights.get(key);
        if (hgt <= room_ || fs <= 13) return { fs, hgt };
        fs--;
      }
    };
    const pages = [];
    let used = null;
    const newPage = () => { used = Array(cols).fill(0); pages.push([]); };
    newPage();
    for (const g of groups) {
      let col = -1;
      for (const f of g.list) {
        const m = measure(f, g.hub);
        const fits = c => used[c] + m.hgt <= zone;
        const head = g.hub ? HUB + GAPY : 0;
        if (col < 0 || !fits(col)) {
          let next = used.findIndex((y, c) => c > col && y + head + m.hgt <= zone);
          if (next < 0) { newPage(); next = 0; }
          col = next;
          if (g.hub) { pages[pages.length - 1].push({ hub: g.hub, col, x: col * (w + GUT), y: used[col] }); used[col] += head; }
        }
        pages[pages.length - 1].push({ f, hub: g.hub, col, x: col * (w + GUT), y: used[col], ...m });
        used[col] += m.hgt + GAPY;
      }
    }
    probe.remove();
    return { pages, w };
  }

  function plan(finds, last, width, fresh) {
    const names = chipsFor(finds, 1000);                   // everything named by at least two notes
    const marks = names.map((id, i) => ({ id, hue: HUES[i % HUES.length], re: nameRe(ENT.get(id).name) }));
    const rankOf = id => ({ person: 0, place: 1, number: 2 })[ENT.get(id).kind] ?? 3;
    const chains = new Map();
    for (const f of finds.slice().reverse()) {              // newest first; so are the chains, by their newest note
      const id = f.e.filter(x => names.includes(x)).sort((a, b) => rankOf(a) - rankOf(b))[0] || '';
      if (!chains.has(id)) chains.set(id, { hub: id, list: [] });
      chains.get(id).list.push(f);
    }
    // a portrait is worth its place only over two notes or more
    const groups = [...chains.values()].map(g => (g.list.length > 1 ? g : { hub: '', list: g.list }));
    const colsFor = width > 1600 ? 5 : 4;
    let best = null;
    // one screen for everything, in the largest type that allows it
    if (finds.reduce((n, f) => n + f.x.length, 0) < 5000) {
      for (const size of SIZES) {
        const p = pack(groups, width, colsFor, size, marks);
        if (p.pages.length === 1) { best = p; break; }
      }
    }
    if (!best) best = pack(groups, width, colsFor, 20, marks);
    pageCount = best.pages.length;
    page = Math.min(page, pageCount - 1);

    const hot = finds.filter(f => f.batch === last).length <= 3;
    const faces = new Map(names.map(id => [id, faceOf(ENT.get(id), finds)]));
    const shift = Math.max(0, Math.floor((width - (colsFor * best.w + GUT * (colsFor - 1))) / 2));
    return (sheet, index) => {
      const wires = s_('svg', { class: 'wires', width: 1920, height: 1080 });   // under the notes: no thread ever crosses a text
      const heads = s_('svg', { class: 'pins', width: 1920, height: 1080 });
      const hubs = new Map(), notes = [];
      let prev = null;
      const thread = (from, to, color, thick) => s_('path', { d: `M${from} Q${(from[0] + to[0]) / 2},${(from[1] + to[1]) / 2 + 16} ${to}`,
        stroke: color, 'stroke-width': thick, fill: 'none', opacity: 0.9 }, wires);
      const pin = at => s_('circle', { cx: at[0], cy: at[1], r: 8, fill: '#c4190f', stroke: '#0009', 'stroke-width': 2 }, heads);
      for (const it of best.pages[index]) {
        const x = LEFT + shift + it.x, y = TOP + it.y;
        if (!it.f) {
          const i = names.indexOf(it.hub);
          const el = hubEl(ENT.get(it.hub), HUES[i % HUES.length], faces.get(it.hub));
          if (fresh('chip-' + it.hub)) el.classList.add('pop');
          box(el, x, y, best.w, HUB);
          sheet.append(el);
          const at = [x + 48, y + HUB - 5];
          if (!hubs.has(it.hub)) hubs.set(it.hub, at);
          prev = { id: it.hub, col: it.col, at };
          continue;
        }
        const el = cardEl(it.f, marks);
        el.style.fontSize = it.fs + 'px';
        box(el, x, y, best.w);
        el.style.rotate = tilt(it.f.key) * 0.45 + 'deg';
        const newest = hot && it.f.batch === last;
        if (newest) el.classList.add('new');
        if (fresh(it.f.key)) el.classList.add('pop');
        sheet.append(el);
        const top = [x + 56 + (fnv1a(it.f.key) % (best.w - 112)), y + 7];
        if (prev && it.hub && prev.id === it.hub && prev.col === it.col) thread(prev.at, top, '#b3150c', 4);
        if (it.hub) pin(top);
        prev = { id: it.hub, col: it.col, at: [top[0], y + it.hgt - 8] };
        notes.push({ it, top, x, y, newest });
      }
      // the other names a note mentions, when their portrait is on this page
      for (const n of notes) for (const id of n.it.f.e) {
        if (id !== n.it.hub && hubs.has(id)) thread(n.top, hubs.get(id), '#b3150c99', 2.5);
      }
      for (const at of hubs.values()) pin(at);
      const n = notes.find(p => p.newest);
      if (n) sheet.append(box(h('div', { class: 'badge' }, 'НОВОЕ'), Math.min(n.x + best.w - 80, 1810), n.y - 14));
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
  // Many TV browsers ignore that and start their screen saver anyway, but not while a video plays.
  // So a black, silent clip goes round in a corner, a few pixels wide. A button press lets it play unmuted,
  // which some TVs ask for before they count it as watching.
  const clip = h('video', { src: 'awake.mp4', loop: true, playsinline: true, preload: 'auto', 'aria-hidden': 'true',
    style: 'position:fixed;right:0;bottom:0;width:4px;height:4px;opacity:.02;pointer-events:none;z-index:30' });
  clip.muted = true;                                       // needed to start without a button press
  const play = () => { const p = clip.play(); if (p) p.catch(() => { clip.muted = true; const q = clip.play(); if (q) q.catch(() => {}); }); };
  document.body.append(clip);
  play();
  const unmute = () => { clip.muted = false; play(); };
  window.addEventListener('keydown', unmute);
  window.addEventListener('click', unmute);
  clip.addEventListener('pause', () => { if (!document.hidden) setTimeout(play, 500); });
  setInterval(() => { if (!document.hidden && clip.paused) play(); awake(); }, 30000);
  document.addEventListener('visibilitychange', () => { awake(); if (!document.hidden) { play(); reconnect(); } });
  awake();
  scale();
  const code = (params.get('room') || store.get('tvroom:' + C.gid, '') || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (code.length === 4) enterRoom(code); else render();
  if (document.fonts) {
    // notes are fitted by height, so measure again once their font is there
    Promise.all([document.fonts.load('600 30px NoteHand', 'Версия v'), document.fonts.ready]).catch(() => {}).then(() => { screen = ''; render(); });
  }
})();

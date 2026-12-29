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
    seen = null; screen = '';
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
      finds.push({ key, group, kind, batch, t: card.t, x: card.x, e: card.e.filter(id => ENT.has(id)), img: (kind !== 'doc' && body.img) || null });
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
  function scale() {
    const k = Math.min(window.innerWidth / 1920, window.innerHeight / 1080);
    stage.style.transform = `translate(${(window.innerWidth - 1920 * k) / 2}px,${(window.innerHeight - 1080 * k) / 2}px) scale(${k})`;
  }
  window.addEventListener('resize', scale);

  /* ---------- screens ---------- */
  let screen = '';        // signature of what is on the stage
  let seen = null;        // cards and chips already on the board, so that only new ones animate

  function renderJoin() {
    if (screen === 'join') return;
    screen = 'join';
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
  const SIDE = 340, SIDE_GAP = 24;                       // the column for the players' own notes, on the right
  const CHIP_ROWS = 3;                                   // when there are more, the most recently named stay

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

  function cardEl(f) {
    return h('div', { class: 'card ' + f.kind, 'data-key': f.key },
      h('div', { class: 'kind' }, KIND[f.kind]),
      f.img ? h('div', { class: 'pic' }, h('img', { src: f.img, alt: '' })) : null,
      f.x ? h('div', { class: 'body' }, h('div', { class: 'x' }, f.x)) : null,
      h('div', { class: 'lab' }, f.t));
  }
  // shrink the excerpt until it fits, then cut it at a whole line; very low cards keep only the title
  function fit(el, hgt) {
    const body = el.querySelector('.body'), x = el.querySelector('.x'), pic = el.querySelector('.pic'), kind = el.querySelector('.kind');
    el.classList.toggle('tight', hgt < 190);
    if (hgt < 190 || pic) kind.remove();
    const bare = () => { el.classList.add('bare'); el.querySelector('.lab').style.webkitLineClamp = Math.max(1, Math.min(3, Math.floor((hgt - 18) / 24.2))); };
    if (!body) { bare(); return; }                         // a document: its title and nothing else
    if (hgt < 96) { body.remove(); pic?.remove(); bare(); return; }
    if (pic && hgt < 250) { body.remove(); return; }       // a photo and its caption
    const room = () => pic ? Math.round(hgt * 0.3) : body.clientHeight;
    let size = hgt >= 240 ? 26 : 23;
    for (;; size--) {
      x.style.fontSize = size + 'px';
      if (x.scrollHeight <= room() || size <= 19) break;
    }
    const lines = Math.floor(room() / (size * 1.26));
    if (lines < 1) { body.remove(); if (!pic) bare(); } else x.style.webkitLineClamp = lines;
  }
  const tilt = key => ((fnv1a(key) % 29) - 14) / 10;

  // the team's own guesses: handwritten sticky notes in their own column, never wired to anything
  function renderNotes(notes, fresh) {
    const list = h('div', { class: 'memos' });
    const more = h('p', { class: 'more' });
    const col = h('aside', { id: 'notes' }, h('h3', null, 'Наша версия'), list, more);
    stage.append(col);
    const els = notes.map((n, i) => h('div', { class: `memo c${fnv1a(n.who) % 4}${i ? '' : ' newest'}${fresh('memo-' + n.id + n.lc)}`, 'data-note': n.id },
      i ? null : h('em', null, 'свежая'), h('p', null, n.text), h('b', null, `— ${n.who}`)));
    els.forEach((el, i) => { el.style.rotate = (i ? tilt(notes[i].id) : 0) + 'deg'; list.append(el); });
    const fits = () => list.scrollHeight <= list.clientHeight;
    for (const size of [40, 37, 34]) { list.style.fontSize = size + 'px'; if (fits()) break; }
    let hidden = 0;
    while (!fits() && list.children.length > 1) { list.lastElementChild.remove(); hidden++; }
    more.textContent = hidden ? `Ещё ${hidden} — в телефонах, «Блокнот»` : '';
  }

  function renderBoard(s) {
    const finds = s.finds;
    const up = links.filter(l => l.up).length;
    const sig = 'board|' + [s.chapter, s.over, up > 0, finds.map(f => f.key).join(), s.notes.map(n => `${n.id}:${n.lc}`).join()].join('|');
    if (screen === sig) return;
    screen = sig;
    const last = finds.reduce((m, f) => Math.max(m, f.batch), 0);
    const first = seen === null;
    if (first) seen = new Set();
    const fresh = key => { const is = !first && !seen.has(key); seen.add(key); return is ? ' pop' : ''; };

    // a case in one piece says nothing about chapters
    const where = s.over ? 'дело закрыто' : NCH < 2 ? '' : s.chapter === FINAL ? 'финал' : `глава ${s.chapter}`;
    stage.replaceChildren(h('header', null,
      h('h1', null, META.title + ' ', where ? h('em', null, '· ' + where) : null),
      h('div', { class: 'meta' },
        h('span', null, 'Улик на доске: ', h('b', { id: 'count' }, String(finds.length))),
        h('button', { onclick: askRoom, title: 'Другая комната' }, room),
        h('i', { class: 'dot' + (up ? '' : ' off'), title: up ? 'на связи' : 'нет связи' }))));

    const side = s.notes.length ? SIDE + SIDE_GAP : 0;
    const width = WIDTH - side;
    const chipCols = side ? 8 : CHIP_COLS;
    const centreOut = side ? [3, 4, 2, 5, 1, 6, 0, 7] : CENTRE_OUT;
    const chipW = (width - CHIP_GAP * (chipCols - 1)) / chipCols;

    /* every clue of the evening stays on the board, in the order found; there is one layout for a few and one for many */
    if (finds.length > (side ? 12 : 14) || finds.reduce((n, f) => n + f.e.length, 0) > 18) renderWall(finds, last, width, fresh);
    else renderWeb(finds, last, width, side, chipCols, centreOut, chipW, fresh);
    if (side) renderNotes(s.notes, fresh);
  }

  /* few clues and few threads: names in the middle, clues above and below, every thread drawn */
  function renderWeb(finds, last, width, side, chipCols, centreOut, chipW, fresh) {
    const y = TOP, cur = finds;
    const chips = chipsFor(finds, chipCols);
    const chipH = 66;
    const chipRows = Math.ceil(chips.length / chipCols);
    const bandH = chipRows ? chipRows * (chipH + 10) - 10 : 0;
    const cols = side ? COLS - 1 : COLS;
    const R = 2, topRows = 1, lowRows = 1;
    const simple = chipRows <= 2, dense = false;
    const ch = Math.min(300, Math.floor((BOTTOM - y - 6 - bandH - 110 - ROWGAP) / 2));
    const cw = (width - GAP * (cols - 1)) / cols;
    const topY = y + 6;
    const topEnd = topY + ch;
    const lowY = BOTTOM - ch;
    const bandY = Math.round((topEnd + lowY - bandH) / 2);

    const chipAt = new Map();
    chips.forEach((id, i) => {
      const e = ENT.get(id);
      const el = h('div', { class: `chip ${e.kind}${chipH > 52 ? ' big' : ''}${fresh('chip-' + id)}`, 'data-ent': id });
      const icon = s_('svg', { viewBox: '0 0 34 40' });
      icon.innerHTML = SILHOUETTE[e.kind] || SILHOUETTE.place;
      const long = e.name.split(' ').some(w => w.length > 9);
      el.append(icon, h('div', null, h('b', { class: long ? 'long' : null }, e.name), e.sub ? h('i', null, e.sub) : null));
      if (e.stamp) el.append(h('span', { class: 'stamp' }, e.stamp));
      const x = LEFT + centreOut[i % chipCols] * (chipW + CHIP_GAP), cy = bandY + Math.floor(i / chipCols) * (chipH + 10);
      box(el, x, cy, chipW, chipH);
      stage.append(el);
      chipAt.set(id, { x, y: cy });
    });

    const hot = finds.filter(f => f.batch === last).length <= 3;
    const placed = cur.map((f, i) => {
      const r = Math.floor(i / cols), col = i % cols;
      // odd and even rows of seven take turns: top, bottom, top, bottom
      let low = r % 2 === 1, row = Math.floor(r / 2);
      if (row >= (low ? lowRows : topRows)) { low = !low; row = low ? lowRows - 1 : topRows - 1; }
      const x = LEFT + col * (cw + GAP), cy = low ? lowY + row * (ch + ROWGAP) : topY + row * (ch + ROWGAP);
      const el = cardEl(f);
      box(el, x, cy, cw, ch);
      el.style.transform = `rotate(${tilt(f.key) * (R > 3 ? 0.5 : 1)}deg)`;
      el.classList.add(low ? 'lower' : 'upper');
      // a whole chapter's materials arriving at once are not "the newest clue"
      if (hot && f.batch === last) el.classList.add('new');
      if (fresh(f.key)) el.classList.add('pop');
      stage.append(el);
      return { f, el, x, y: cy, low, newest: hot && f.batch === last };
    });
    placed.forEach(p => fit(p.el, ch));

    /* threads: from a clue to what it literally names, never between two clues or two names */
    const under = s_('svg', { class: 'wires' + (simple ? ' over' : ''), width: 1920, height: 1080 });
    const pins = s_('svg', { class: 'pins', width: 1920, height: 1080 });
    const pin = (x, cy, grey) => {
      s_('circle', { cx: x, cy, r: simple ? 9 : dense ? 4.5 : 6, fill: grey ? '#8d8a84' : '#d23b33', stroke: grey ? '#333' : '#5a100d', 'stroke-width': simple ? 3 : 2 }, pins);
    };
    const thread = (p, q, layer, hot) => {
      const d = `M${p} Q${(p[0] + q[0]) / 2},${(p[1] + q[1]) / 2 + 14} ${q}`;
      if (!dense || hot) s_('path', { d, transform: 'translate(3,6)', stroke: '#0006', 'stroke-width': 4, fill: 'none' }, layer);
      s_('path', { d, class: hot ? 'wire hot' : 'wire', stroke: hot ? '#f2c24e' : '#c4302b', 'stroke-width': hot ? 5 : simple ? 4 : dense ? 1.8 : 2.5,
        // over a full board the newest thread is see-through, so it never hides what a card says
        opacity: hot ? (simple ? 1 : 0.65) : dense ? 0.6 : 1, fill: 'none' }, layer);
    };
    let badge = false;
    for (const p of placed) {
      const ids = p.f.e.filter(id => chipAt.has(id));
      ids.forEach((id, k) => {
        const c = chipAt.get(id);
        const spread = (k - (ids.length - 1) / 2) * Math.min(34, (cw - 40) / ids.length);
        const from = [Math.round(p.x + cw / 2 + spread), p.low ? p.y + 2 : p.y + ch - 2];
        const to = [Math.round(c.x + chipW / 2 + (p.x - c.x) / 30), p.low ? c.y + chipH - 1 : c.y + 1];
        thread(from, to, p.newest ? pins : under, p.newest);
        pin(...from); pin(...to);
      });
      if (!p.f.e.some(id => finds.some(f => f !== p.f && f.e.includes(id)))) {
        pin(p.x + cw / 2, p.y + 3, true);
        if (simple && !p.low) stage.append(box(h('div', { class: 'lonely-note' }, h('span', null, 'пока ни с чем не связано')), p.x, p.y + ch + 10, cw));
      }
      if (p.newest && !badge) {
        badge = true;
        stage.append(box(h('div', { class: 'badge' }, 'НОВОЕ'), Math.min(p.x + cw - 86, 1810), p.y - 18));
      }
    }
    stage.append(under, pins);
  }

  /* many clues: names in a band across the middle, clues above and below, every thread on show and nothing moving on its own.
     A clue stands as near as possible to the names it mentions, so that its threads stay short. */
  const HUES = ['#e0453d', '#3d8fd6', '#4caf50', '#b05fc8', '#e07b16', '#12a3a4', '#d14783', '#8183e8', '#b98a63', '#8aa80c'];
  // order both lists so that what is connected stands close together
  function untangle(finds, names) {
    let order = names.slice();
    const at = () => new Map(order.map((id, i) => [id, i / Math.max(1, order.length - 1)]));
    const mean = (v, or) => v.length ? v.reduce((a, b) => a + b, 0) / v.length : or;
    for (let pass = 0; pass < 6; pass++) {
      const pos = at();
      const cardAt = finds.map(f => mean(f.e.filter(id => pos.has(id)).map(id => pos.get(id)), null));
      const near = new Map(order.map(id => [id, mean(finds.flatMap((f, i) => f.e.includes(id) ? [cardAt[i]] : []), pos.get(id))]));
      order = order.slice().sort((a, b) => near.get(a) - near.get(b) || pos.get(a) - pos.get(b));
    }
    const pos = at();
    const want = new Map(finds.map((f, i) => [f, mean(f.e.filter(id => pos.has(id)).map(id => pos.get(id)), 2 + i)]));   // unconnected ones last
    return { names: order, cards: finds.slice().sort((a, b) => want.get(a) - want.get(b)) };
  }
  function renderWall(finds, last, width, fresh) {
    const nameCols = width > 1600 ? 10 : 8;
    const found = chipsFor(finds, nameCols);
    const { names, cards } = untangle(finds, found);
    const nameRows = Math.max(1, Math.ceil(names.length / nameCols));
    const across = Math.ceil(names.length / nameRows);
    const nameW = Math.min(230, (width - 10 * (across - 1)) / Math.max(1, across)), nameH = 52;
    const bandH = names.length ? nameRows * (nameH + 8) - 8 : 0;

    const gap = 16, air = finds.length > 60 ? 34 : 54;
    const space = BOTTOM - TOP - bandH - 2 * air;
    let best = null;
    for (let cols = 5; cols <= 18; cols++) {
      let rows = Math.max(2, Math.ceil(finds.length / cols));
      const w = (width - gap * (cols - 1)) / cols, hgt = Math.min(230, (space - gap * (rows - 2)) / rows);
      const score = Math.min(w / 1.3, hgt);
      if (hgt > 40 && (!best || score > best.score)) best = { cols, rows, w, hgt: Math.floor(hgt), score };
    }
    const { cols, rows, w: cw, hgt: ch } = best;
    const topRows = Math.ceil(rows / 2), lowRows = rows - topRows;
    const topEnd = TOP + 4 + topRows * (ch + gap) - gap;
    const lowY = BOTTOM - (lowRows * (ch + gap) - gap);
    const bandY = Math.round((topEnd + lowY - bandH) / 2);

    const chipAt = new Map();
    const step = (width - nameW) / Math.max(1, across - 1);
    names.forEach((id, i) => {
      const e = ENT.get(id), hue = HUES[i % HUES.length];
      const el = h('div', { class: `tag ${e.kind}${fresh('chip-' + id)}`, 'data-ent': id, style: `--hue:${hue}` },
        h('b', null, e.name), e.stamp ? h('span', { class: 'stamp' }, e.stamp) : null);
      const x = LEFT + (across > 1 ? Math.floor(i / nameRows) * step : (width - nameW) / 2), y = bandY + (i % nameRows) * (nameH + 8);
      box(el, x, y, nameW, nameH);
      stage.append(el);
      chipAt.set(id, { x, y, hue });
    });

    // column by column, top to bottom, so that left to right follows the names
    const perCol = Math.ceil(cards.length / cols);
    const hot = finds.filter(f => f.batch === last).length <= 3;
    const wires = s_('svg', { class: 'wires', width: 1920, height: 1080 });   // under the cards: no thread ever crosses a text
    const heads = s_('svg', { class: 'pins', width: 1920, height: 1080 });    // the pins stay on top, in the colour of the name
    const placed = cards.map((f, i) => {
      const col = Math.floor(i / perCol), r = i % perCol;
      const low = r >= topRows;
      const x = LEFT + col * (cw + gap), y = low ? lowY + (r - topRows) * (ch + gap) : TOP + 4 + r * (ch + gap);
      const el = h('div', { class: `card wall ${f.kind}${f.img ? ' photo' : ''}`, 'data-key': f.key },
        f.img ? h('div', { class: 'pic' }, h('img', { src: f.img, alt: '' })) : null,
        h('div', { class: 'lab' }, f.t),
        !f.img && f.x ? h('div', { class: 'x' }, f.x) : null);
      box(el, x, y, cw, ch);
      const newest = hot && f.batch === last;
      if (newest) el.classList.add('new');
      if (fresh(f.key)) el.classList.add('pop');
      stage.append(el);
      return { f, el, x, y, low, newest };
    });
    placed.forEach(p => fitWall(p.el, ch));
    // the newest threads go last, on top of the others
    for (const p of placed.slice().sort((a, b) => a.newest - b.newest)) {
      const ids = p.f.e.filter(id => chipAt.has(id));
      ids.forEach((id, k) => {
        const c = chipAt.get(id);
        const from = [Math.round(p.x + cw / 2 + (k - (ids.length - 1) / 2) * 16), p.low ? p.y + 4 : p.y + ch - 4];
        const to = [Math.round(c.x + nameW / 2 + (p.x + cw / 2 - c.x - nameW / 2) / 12), p.low ? c.y + nameH - 3 : c.y + 3];
        const color = p.newest ? '#f2c24e' : c.hue;
        s_('path', { d: `M${from} Q${(from[0] + to[0]) / 2},${(from[1] + to[1]) / 2 + 14} ${to}`, stroke: color,
          'stroke-width': p.newest ? 5 : finds.length > 60 ? 2 : 2.5, opacity: p.newest ? 0.9 : 0.75, fill: 'none' }, wires);
        s_('circle', { cx: from[0], cy: from[1], r: 6, fill: color, stroke: '#0008', 'stroke-width': 1.5 }, heads);
      });
    }
    const n = placed.find(p => p.newest);
    if (n) stage.append(box(h('div', { class: 'badge' }, 'НОВОЕ'), Math.min(n.x + cw - 80, 1810), n.y - 14));
    stage.append(wires, heads);
  }
  // the biggest type that fits: the title first, then as many lines of the excerpt as there is room for
  function fitWall(el, hgt) {
    const lab = el.querySelector('.lab'), x = el.querySelector('.x');
    const free = hgt - 16;
    let size = hgt >= 180 ? 23 : hgt >= 130 ? 20 : hgt >= 100 ? 18 : 16;
    const lines = el.classList.contains('photo') ? (hgt < 140 ? 1 : 2) : x && hgt >= 130 ? 3 : 5;
    lab.style.webkitLineClamp = Math.max(1, Math.min(lines, Math.floor(free / (size * 1.15))));
    for (; size > 13; size--) { lab.style.fontSize = size + 'px'; if (lab.scrollHeight <= lab.clientHeight + 1 && lab.scrollWidth <= lab.clientWidth + 1) break; }
    lab.style.fontSize = size + 'px';
    if (lab.scrollWidth > lab.clientWidth + 1) lab.style.overflowWrap = 'anywhere';    // only a word too long even at the smallest size is broken
    if (!x) return;
    const xs = hgt >= 180 ? 20 : 17;
    const room = Math.floor((free - lab.offsetHeight - 6) / (xs * 1.22));
    if (room < 2) { x.remove(); return; }
    x.style.fontSize = xs + 'px';
    x.style.webkitLineClamp = room;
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

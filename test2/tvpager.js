'use strict';
/* Turns the pages of the TV board from a player's phone. Self-contained: it only reads the room code from the header
   and puts a bar above the tabs while a TV board with more than one page is on the air. Talks to tv.js on two topics
   beside the game events: <room>/tv (the board says which page it shows) and <room>/tvc (a phone asks to turn). */
(function () {
  const C = window.CASE;
  if (!C || !window.mqtt) return;
  const enc = new TextEncoder();
  const fnv1a = (s, h = 0x811c9dc5) => { for (const b of enc.encode(s)) h = Math.imul(h ^ b, 0x01000193) >>> 0; return h >>> 0; };
  const hex8 = n => n.toString(16).padStart(8, '0');
  const params = new URLSearchParams(location.search);
  const BROKERS = params.get('broker')
    ? params.getAll('broker').join(',').split(',').filter(Boolean)
    : ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
  const rnd = () => Math.random().toString(36).slice(2, 10);

  let room = null, base = '', clients = [], tv = null;          // tv: {page, pages, at}
  function connect(code) {
    clients.forEach(c => { try { c.end(true); } catch (e) { /* ignore */ } });
    clients = []; tv = null; room = code;
    if (!code) return;
    base = `sdet/v1/${hex8(fnv1a(C.gid + '|' + code))}${hex8(fnv1a(code + '#' + C.gid))}`;
    clients = BROKERS.map(url => {
      const c = window.mqtt.connect(url, { clientId: 'sdp_' + rnd() + rnd(), clean: true, keepalive: 20, reconnectPeriod: 2500, connectTimeout: 8000 });
      c.on('connect', () => c.subscribe(base + '/tv'));
      c.on('message', (topic, payload) => {
        if (topic !== base + '/tv') return;
        let m;
        try { m = JSON.parse(payload.toString()); } catch (e) { return; }
        if (!m || !Number.isInteger(m.page) || !Number.isInteger(m.pages)) return;
        tv = { page: m.page, pages: m.pages, at: Date.now() };
        draw();
      });
      c.on('error', () => { /* reconnect handles it */ });
      return c;
    });
  }
  // A tap shows at once and holds until the board answers, so that impatient taps do not skip pages.
  let asked = null;                                             // {button, from, at}
  const waiting = () => asked && tv && tv.page === asked.from && Date.now() - asked.at < 4000;
  function turn(d, button) {
    if (waiting()) return;
    asked = { button, from: tv.page, at: Date.now() };
    if (navigator.vibrate) navigator.vibrate(30);
    draw();
    const msg = JSON.stringify({ id: rnd(), d });
    for (const c of clients) if (c.connected) c.publish(base + '/tvc', msg);
  }

  const style = document.createElement('style');
  style.textContent = '#tvbar{flex:none;display:flex;align-items:center;gap:8px;padding:6px 8px;background:#2a211a;border-top:1px solid #ffffff22}' +
    '#tvbar button{flex:1;min-height:44px;border:0;border-radius:10px;background:#d9a441;color:#1d1a15;font:700 16px/1.1 inherit;font-family:inherit}' +
    '#tvbar button:disabled{opacity:.3}' +
    '#tvbar button:active,#tvbar button.hit{background:#fff;box-shadow:0 0 0 3px #d9a441 inset;transform:scale(.96);opacity:1}' +
    '#tvbar span{flex:none;min-width:86px;text-align:center;color:#e9e1d0;font-size:13px;line-height:1.25}';
  document.head.append(style);
  const bar = document.createElement('div');
  bar.id = 'tvbar';
  const newer = document.createElement('button'), label = document.createElement('span'), older = document.createElement('button');
  newer.textContent = '◀ новее'; older.textContent = 'старее ▶';
  newer.addEventListener('click', () => turn(-1, newer));
  older.addEventListener('click', () => turn(1, older));
  bar.append(newer, label, older);

  function draw() {
    const nav = document.querySelector('#app > nav');
    if (!nav || !tv || tv.pages < 2 || Date.now() - tv.at > 10000) { bar.remove(); return; }
    newer.disabled = tv.page <= 0;
    older.disabled = tv.page >= tv.pages - 1;
    const busy = waiting();
    if (!busy) asked = null;
    newer.classList.toggle('hit', busy && asked.button === newer);
    older.classList.toggle('hit', busy && asked.button === older);
    label.innerHTML = busy ? 'листаю…' : `на телевизоре<br>стр. ${tv.page + 1} из ${tv.pages}`;
    if (bar.nextElementSibling !== nav) nav.before(bar);
  }
  setInterval(() => {
    const el = document.querySelector('#app > header .roombtn');
    const code = el ? el.textContent.trim() : null;
    if (code !== room) connect(code);
    draw();
  }, 800);
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (room && Date.now() - hiddenAt > 4000) connect(room);
  });
})();

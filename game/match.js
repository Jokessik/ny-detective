'use strict';
/* Free-text matcher for Russian answers (browser and node).
   Pattern: "term term ..." - all terms inside one sentence, close together, any order.
   "a+b" = adjacent and in this order; term = alternatives "a|b|c"; alternative = stem (prefix of a word) or "word$" (exact word).
   A found word is rejected when it is negated ("не X", "без X", "X не ..." for subject terms marked "^").
   Element: {any:[patterns], also:[[patterns],...] (each group must match too), not:[patterns] (same clause only),
             never:[patterns] (one clause, anywhere in the answer), wide:true (terms may stand anywhere in one sentence),
             culprit:{others:[patterns]}} */
(function (root) {
  const ONES = {
    'ноль': 0, 'нуля': 0, 'один': 1, 'одна': 1, 'одно': 1, 'одну': 1, 'одного': 1, 'одной': 1, 'два': 2, 'две': 2, 'двух': 2, 'двум': 2, 'три': 3, 'трех': 3, 'трем': 3,
    'четыре': 4, 'четырех': 4, 'пять': 5, 'пяти': 5, 'шесть': 6, 'шести': 6, 'семь': 7, 'семи': 7, 'восемь': 8, 'восьми': 8, 'девять': 9, 'девяти': 9,
    'десять': 10, 'десяти': 10, 'одиннадцать': 11, 'одиннадцати': 11, 'двенадцать': 12, 'двенадцати': 12, 'тринадцать': 13, 'тринадцати': 13,
    'четырнадцать': 14, 'четырнадцати': 14, 'пятнадцать': 15, 'пятнадцати': 15, 'шестнадцать': 16, 'шестнадцати': 16, 'семнадцать': 17, 'семнадцати': 17,
    'восемнадцать': 18, 'восемнадцати': 18, 'девятнадцать': 19, 'девятнадцати': 19
  };
  const TENS = { 'двадцать': 20, 'двадцати': 20, 'тридцать': 30, 'тридцати': 30, 'сорок': 40, 'сорока': 40, 'пятьдесят': 50, 'пятидесяти': 50,
    'шестьдесят': 60, 'шестидесяти': 60, 'семьдесят': 70, 'семидесяти': 70 };
  const ORD = [['перв', 1], ['втор', 2], ['трет', 3], ['четверт', 4], ['пят', 5], ['шест', 6], ['седьм', 7], ['восьм', 8], ['девят', 9], ['десят', 10],
    ['одиннадцат', 11], ['двенадцат', 12], ['тринадцат', 13], ['четырнадцат', 14], ['пятнадцат', 15], ['шестнадцат', 16], ['семнадцат', 17],
    ['восемнадцат', 18], ['девятнадцат', 19], ['двадцат', 20]];
  const ORD_END = /^(ый|ий|ой|ая|ое|ого|ому|ым|ом|ую|ей|ья|ье|ьего|ьем)$/;
  const ordinal = w => { for (const [s, n] of ORD) if (w.startsWith(s) && ORD_END.test(w.slice(s.length))) return n; return null; };
  const NEG = new Set(['не', 'ни', 'без', 'нет', 'вряд', 'никак', 'неправда', 'никакой', 'никакого']);
  const DOUBT = /(^| )(вряд ли|не думаем|не думаю|не верим|не считаем|неправда) /;

  function numbers(words) {
    const out = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w in TENS) {
        const nx = words[i + 1];
        const u = nx === undefined ? null : (nx in ONES && ONES[nx] > 0 && ONES[nx] < 10 ? ONES[nx] : ordinal(nx) < 10 ? ordinal(nx) : null);
        if (u) { out.push(String(TENS[w] + u)); i++; } else out.push(String(TENS[w]));
      } else if (w === 'ноль' && words[i + 1] in ONES && ONES[words[i + 1]] < 10) { out.push('0' + ONES[words[i + 1]]); i++; }
      else if (w in ONES) out.push(String(ONES[w]));
      else { const o = ordinal(w); out.push(o && o > 2 ? String(o) : w); }
    }
    return out;
  }

  /* -> array of tokens {w, s: sentence, c: clause} */
  function tokens(text) {
    let t = ' ' + String(text || '').toLowerCase().replace(/ё/g, 'е') + ' ';
    t = t.replace(/[«»"'“”„]/g, ' ').replace(/(^|[^а-яa-z])([а-я])\.\s?([а-я])\.?(?![а-яa-z])/g, '$1$2$3 ');
    t = t.replace(/(\d)(?=[а-я])/g, '$1 ').replace(/(\d)[,](\d)/g, '$1d$2').replace(/(\d)\s(?=000(\D|$))/g, '$1');
    // times: 10:15, 10.15, 10-15, "в 17 30"
    t = t.replace(/(^|[^\d])([01]?\d|2[0-3])[:.\-]([0-5]\d)(?![\d])/g, '$1$2t$3').replace(/(^|[^\d])(1[7-9]|2[0-3]) ([0-5]\d)(?![\d])/g, '$1$2t$3');
    // 0.60 with a dot is a decimal, not the end of a sentence (dates keep their dots)
    t = t.replace(/(^|[^\d.t])(\d+)\.(\d+)(?!\.?\d)/g, '$1$2d$3');
    const out = [];
    let s = 0, c = 0;
    for (const sent of t.split(/[.!?;\n]+/)) {
      for (const clause of sent.split(/[,:()—–]+| - |(?<=\s)(?=(?:а|но|зато)\s)/)) {
        const words = numbers(clause.match(/[a-zа-я0-9]+/g) || []);
        // hours and minutes said as two numbers
        for (let i = 0; i < words.length; i++) {
          if (/^(1[7-9]|2[0-3])$/.test(words[i]) && /^[0-5]\d$/.test(words[i + 1] || '')) words.splice(i, 2, `${words[i]}t${words[i + 1]}`);
        }
        if (!words.length) continue;
        for (const w of words) out.push({ w: w.replace(/(\d)t(\d)/, '$1:$2').replace(/(\d)d(\d)/, '$1.$2'), s, c });
        c++;
      }
      s++;
    }
    return out;
  }

  function oneEdit(a, b) {
    if (a === b) return true;
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
  }
  // spelling as heard: unstressed vowels mixed up, doubled letters dropped
  const heard = w => w.replace(/о/g, 'а').replace(/[еэ]/g, 'и').replace(/(.)\1/g, '$1');
  const swapped = (w, alt) => { for (let i = 1; i + 1 < alt.length; i++) if (w.startsWith(alt.slice(0, i) + alt[i + 1] + alt[i] + alt.slice(i + 2))) return true; return false; };
  // a long sheet asks the same comparisons again and again: each word is compared with each stem once
  const memo = new Map();
  function looseIs(w, alt) {
    let words = memo.get(alt);
    if (!words) memo.set(alt, words = new Map());
    let v = words.get(w);
    if (v === undefined) { if (words.size > 4000) words.clear(); words.set(w, v = wordIs(w, alt, true)); }
    return v;
  }
  // loose: only for scoring answers, where typos are forgiven more readily than in the archive search fields
  function wordIs(w, alt, loose) {
    if (alt.endsWith('$')) return w === alt.slice(0, -1);
    if (/^[\d:.]+$/.test(alt)) return w === alt;
    if (w.startsWith(alt)) return true;
    if (loose && alt.length >= 4 && w[0] === alt[0] && swapped(w, alt)) return true;
    if (loose && alt.length >= 5 && heard(w).startsWith(heard(alt))) return true;
    // typos in long stems
    const a = loose ? heard(alt) : alt, v = loose ? heard(w) : w;
    if (alt.length >= 6 && v[0] === a[0]) return [-1, 0, 1].some(d => v.length >= a.length + d && oneEdit(v.slice(0, a.length + d), a));
    return false;
  }
  // "a+b": the words must follow each other (one word may stand between)
  const parsed = new Map();
  const parse = p => parsed.get(p) || parsed.set(p, p.trim().split(/[\s+]+/).map(term => {
    const subj = term.startsWith('^');
    return { subj, alts: term.slice(subj ? 1 : 0).replace(/ё/g, 'е').split('|') };
  })).get(p);

  function negated(toks, i, term, own) {
    const t = toks[i];
    for (let k = 1; k <= 2; k++) {
      const p = toks[i - k];
      if (!p || p.c !== t.c) break;
      // "не хватало N": the "не" belongs to the verb, not to the figure
      // "нет не права", "нет это другой": a leading "нет" answers the question and negates nothing
      const reply = k === 2 && p.w === 'нет' && (!toks[i - 3] || toks[i - 3].c !== p.c) && /^(не|это|он|она|там|тут)$/.test(toks[i - 1].w);
      if (NEG.has(p.w) && !own.has(i - k) && !reply && !(k === 2 && /^(хват|достава)/.test(toks[i - 1].w))) return true;
    }
    if (term.subj) {
      const n = toks[i + 1];
      if (n && n.s === t.s && n.c === t.c && n.w === 'не' && !own.has(i + 1)) return true;
    }
    let head = '';
    for (let k = 0; k < i; k++) if (toks[k].s === t.s) head += toks[k].w + ' ';
    return !own.size && DOUBT.test(head);
  }

  /* all non-negated places where the pattern matches: arrays of token indexes */
  function find(toks, pattern, ignoreNeg, max = 8, wide = false) {
    const terms = parse(pattern), strict = pattern.includes('+');
    const cand = terms.map(term => toks.reduce((a, t, i) => (term.alts.some(x => looseIs(t.w, x)) ? a.concat(i) : a), []));
    const hits = [], pick = [];
    const rec = k => {
      if (hits.length > max) return;
      if (k === terms.length) {
        if (!wide && Math.max(...pick) - Math.min(...pick) > 4 + terms.length * 3) return;
        // words that the pattern itself asks for ("не X") do not count as negation
        const own = new Set(pick.filter((i, j) => terms[j].alts.some(a => NEG.has(a.replace('$', '')))));
        if (ignoreNeg || pick.every((i, j) => own.has(i) || !negated(toks, i, terms[j], own))) hits.push(pick.slice());
        return;
      }
      for (const i of cand[k]) {
        if (pick.length && toks[i].s !== toks[pick[0]].s) continue;
        if (pick.includes(i)) continue;
        if (strict && pick.length && !(i - pick[pick.length - 1] >= 1 && i - pick[pick.length - 1] <= 2)) continue;
        pick.push(i); rec(k + 1); pick.pop();
      }
    };
    rec(0);
    return hits;
  }
  const has = (toks, patterns) => (patterns || []).some(p => find(toks, p).length > 0);
  /* An exclusion ("not") cancels a claim only inside its own clause: what is said about another place
     or person elsewhere in a long answer does not take the point away. */
  function excluded(toks, patterns) {
    const out = new Set();
    for (const p of patterns || []) for (const h of find(toks, p, false, 60)) {
      if (h.every(i => toks[i].c === toks[h[0]].c)) out.add(toks[h[0]].c);
    }
    return out;
  }
  const stands = (toks, patterns, out, wide) => (patterns || []).some(p => find(toks, p, false, out.size ? 60 : 8, wide).some(h => !h.some(i => out.has(toks[i].c))));

  /* "who did it": the right person must be named, and nobody else accused beside them */
  const KILL = /^(убил|убий|убив|ударил|прикончил|нанес|виновн|виноват)/;
  const ROLE = /^(скрыва|подозревали|проверяли|помог|помощ|помощник|соучаст|сообщ|вывез|увез|приказ|звонил|позвонил|подстав|подброс|прятал|покрыв|знал|жертв|взлом|искал|украл|воровал|врал|лгал|не$|ни$)/;
  function culpritOk(toks, el) {
    const mine = [];
    for (const p of el.any) for (const h of find(toks, p)) mine.push(...h);
    if (!mine.length) return false;
    const clause = i => toks.filter(t => t.c === toks[i].c);
    for (const p of el.culprit.others) {
      for (const hit of find(toks, p)) {
        const i = hit[0], words = clause(i), shares = mine.some(j => toks[j].c === toks[i].c);
        if (words.some(t => t.w === 'или')) return false;
        // el.culprit.roles: case words which show that the other person is mentioned in another part
        const isRole = t => ROLE.test(t.w) || (el.culprit.roles || []).some(r => wordIs(t.w, r));
        const kill = words.some(t => KILL.test(t.w)), role = words.some(isRole);
        if (role) continue;
        if (!shares && kill) return false;
        if (shares && words.some(t => t.w === 'и' || t.w === 'вместе')) return false;
        if (!shares && !toks.some(t => t.s === toks[i].s && isRole(t))) return false;
      }
    }
    return true;
  }

  function element(toks, el) {
    // short replies which count only when they are the whole answer
    if (el.exact && el.exact.includes(toks.map(t => t.w).join(' '))) return true;
    // el.never: a retraction which cancels the claim wherever it stands in the answer
    if (excluded(toks, el.never).size) return false;
    const out = excluded(toks, el.not);
    if (el.culprit) return culpritOk(toks, el) && stands(toks, el.any, out);
    return stands(toks, el.any, out, el.wide) && (el.also || []).every(g => stands(toks, g, out, el.wide));
  }
  const score = (answer, elements) => { const t = tokens(answer); return elements.map(el => element(t, el)); };

  /* lookups: an entry answers to a code (its digits: a number, a date) or to word stems.
     The most specific match wins, then the latest version. */
  function lookup(query, entries) {
    const toks = tokens(query), digits = String(query).replace(/\D/g, '');
    let best = null, size = 0;
    const offer = (e, n) => { if (n > size || (n === size && best && (e.from || 1) > (best.from || 1))) { best = e; size = n; } };
    for (const e of entries) {
      if (digits && (e.code || []).includes(digits)) offer(e, 9);
      for (const key of e.keys || []) if (key.every(stem => toks.some(t => wordIs(t.w, stem)))) {
        // a word typed exactly beats one that only passes as a typo (two surnames one letter apart)
        offer(e, key.length + (key.every(stem => toks.some(t => t.w.startsWith(stem.replace('$', '')))) ? 0.5 : 0));
      }
    }
    return best;
  }

  const api = { tokens, score, lookup };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Match = api;
})(this);

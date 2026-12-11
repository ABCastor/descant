/* Versions of a passage: several wordings of the same words, from one word to the whole article,
   kept side by side and compared two at a time until one is kept.

   The article holds one of them, the kept version, as its own words: they are typed in place like
   any words, through the editor and the device journal. The other versions sit under the passage in
   a stack the editor does not own (a data-castor-ui slot, like the comment threads), each a plain
   field journaled on this device before it is sent. The server keeps every version as a file beside
   the article (articles/<n>/versions/<NNN-slug>/), so the article file never holds anything but the
   kept words and publishing is unchanged.

   Pure pieces (anchor resolution, mapping a passage through an edit, snapping a selection, credit
   runs, word differences, the compare ladder) are exported on Castor.versions._pure for the tests. */
(function (global) {
  'use strict';
  var Castor = global.Castor = global.Castor || {};
  var D = global.document;

  /* ----------------------------------------------------------------- pure pieces */

  var WORD = /^[\p{L}\p{M}\p{N}_'’-]$/u;
  // The whole character (an astral letter is two UTF-16 units) just before or at a UTF-16 offset.
  function charBefore(s, i) { var c = s.charAt(i - 1); return /[\uDC00-\uDFFF]/.test(c) && i > 1 && /[\uD800-\uDBFF]/.test(s.charAt(i - 2)) ? s.slice(i - 2, i) : c; }
  function charAt(s, i) { var c = s.charAt(i); return /[\uD800-\uDBFF]/.test(c) && /[\uDC00-\uDFFF]/.test(s.charAt(i + 1)) ? s.slice(i, i + 2) : c; }
  function wordish(c) { return !!c && WORD.test(c); }

  function letterOf(i) {
    var s = '';
    i += 1;
    while (i > 0) { var m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); }
    return s;
  }

  /* Where an anchor's passage is in `source`: {start, end} or null (lost). The server's rules
     exactly (passages.py resolve), so the page and the server agree on where a passage is: the quote
     where its surroundings match best; else the gap between its surroundings (the kept words were
     edited), which needs 24 characters of each; an empty quote is the place between them. Any tie is
     lost, never a guess. Counted in UTF-16 units here, in code points there. */
  function occurrences(source, text) {
    var out = []; if (!text) return out;
    for (var at = source.indexOf(text); at >= 0; at = source.indexOf(text, at + 1)) out.push(at);
    return out;
  }
  // How many characters of the surroundings match, counted in code points as the server counts them
  // (an emoji is one, and half an emoji matches nothing).
  function leftScore(source, start, prefix) {
    var n = 0, from = Math.max(0, start - prefix.length);
    while (n < prefix.length && start - 1 - n >= from && source.charAt(start - 1 - n) === prefix.charAt(prefix.length - 1 - n)) n++;
    var hit = source.slice(start - n, start);
    if (/^[\uDC00-\uDFFF]/.test(hit)) hit = hit.slice(1);
    return Array.from(hit).length;
  }
  function rightScore(source, end, suffix) {
    var n = 0;
    while (n < suffix.length && end + n < source.length && source.charAt(end + n) === suffix.charAt(n)) n++;
    var hit = source.slice(end, end + n);
    if (/[\uD800-\uDBFF]$/.test(hit)) hit = hit.slice(0, -1);
    return Array.from(hit).length;
  }
  function best(candidates) {
    var score = -1, chosen = null;
    candidates.forEach(function (c) { if (c[0] > score) { score = c[0]; chosen = c[1]; } else if (c[0] === score) chosen = null; });
    return chosen ? { start: chosen[0], end: chosen[1] } : null;
  }
  function resolve(source, anchor) {
    source = String(source || '');
    var quote = String((anchor && anchor.quote) || ''), prefix = String((anchor && anchor.prefix) || ''), suffix = String((anchor && anchor.suffix) || '');
    var out = [];
    if (!quote) {
      if (!prefix && !suffix) return source ? null : { start: 0, end: 0 };
      (prefix ? occurrences(source, prefix).map(function (p) { return p + prefix.length; }) : [0]).forEach(function (start) {
        for (var width = 0; width < 3; width++) {
          var end = start + width;
          if (end > source.length || (width && !/^\s+$/.test(source.slice(start, end)))) break;
          if (suffix ? source.startsWith(suffix, end) : end === source.length) out.push([2 - width, [start, start]]);
        }
      });
      return best(out);
    }
    var hits = occurrences(source, quote);
    if (hits.length) return best(hits.map(function (i) { return [leftScore(source, i, prefix) + rightScore(source, i + quote.length, suffix), [i, i + quote.length]]; }));
    // A surrounding shorter than 24 characters is the article's start or end, and must still be there.
    if (prefix.length < 24 && !source.startsWith(prefix)) return null;
    if (suffix.length < 24 && !source.endsWith(suffix)) return null;
    var bound = Math.max(4 * quote.length, quote.length + 400);
    var starts = prefix.length < 24 ? [prefix.length] : occurrences(source, prefix.slice(-24)).map(function (h) { return h + 24; });
    var ends = suffix.length < 24 ? [source.length - suffix.length] : occurrences(source, suffix.slice(0, 24)), byScore = {};
    ends.forEach(function (end) { var sc = rightScore(source, end, suffix); (byScore[sc] = byScore[sc] || []).push(end); });
    starts.forEach(function (start) {
      var left = leftScore(source, start, prefix);
      Object.keys(byScore).forEach(function (right) {
        var positions = byScore[right], i = 0;
        while (i < positions.length && positions[i] < start) i++;
        positions.slice(i, i + 2).forEach(function (end) { if (end - start <= bound) out.push([left + Number(right), [start, end]]); });
      });
    });
    return best(out);
  }

  /* The one edit between two sources: [at, oldEnd) became [at, newEnd). */
  function editBetween(before, after) {
    before = String(before || ''); after = String(after || '');
    if (before === after) return null;
    var max = Math.min(before.length, after.length), p = 0;
    while (p < max && before.charCodeAt(p) === after.charCodeAt(p)) p++;
    // Never between an emoji's two halves.
    var high = function (c) { return c >= 0xD800 && c <= 0xDBFF; }, low = function (c) { return c >= 0xDC00 && c <= 0xDFFF; };
    if (p > 0 && high(before.charCodeAt(p - 1))) p--;
    var s = 0;
    while (s < max - p && before.charCodeAt(before.length - 1 - s) === after.charCodeAt(after.length - 1 - s)) s++;
    while (s > 0 && (low(before.charCodeAt(before.length - s)) || low(after.charCodeAt(after.length - s)))) s--;
    return { at: p, oldEnd: before.length - s, newEnd: after.length - s, text: after.slice(p, after.length - s) };
  }

  /* A passage's span through one edit. Typing inside it grows it; typing before shifts it; an edit
     across an edge takes the edited words in. Words typed right at its end join it when they go on
     its last word (no space between) or when it ends its paragraph; at its start only at a paragraph's
     start. */
  function mapSpan(span, edit, before) {
    if (!span || !edit) return span;
    var a = span.start, b = span.end, d = (edit.newEnd - edit.at) - (edit.oldEnd - edit.at);
    var insert = edit.oldEnd === edit.at;
    if (insert && edit.at === b && b > a) {
      var next = String(before || '').charAt(b), lead = edit.text.charAt(0);
      var paragraphEnd = next === '' || next === '\n';
      var onWord = WORD.test(String(before || '').charAt(b - 1)) && lead && WORD.test(lead);
      return paragraphEnd || onWord ? { start: a, end: b + d } : { start: a, end: b };
    }
    if (insert && edit.at === a && a < b) {
      var prev = String(before || '').charAt(a - 1);
      return prev === '' || prev === '\n' ? { start: a, end: b + d } : { start: a + d, end: b + d };
    }
    if (edit.oldEnd <= a) return { start: a + d, end: b + d };
    if (edit.at >= b) return { start: a, end: b };
    var start = a <= edit.at ? a : edit.at;
    var end = b >= edit.oldEnd ? b + d : edit.newEnd;
    return { start: start, end: Math.max(start, end) };
  }

  /* Blocks of a source as the editor writes it: [{id, start, end, type}]. */
  function blockSpans(blocks) {
    var out = [], offset = 0;
    (blocks || []).forEach(function (block, i) {
      if (block.empty && !block.source) return;
      var gap = typeof block.sep === 'string' ? block.sep : (i === 0 ? '' : '\n\n');
      offset += gap.length;
      out.push({ id: block.id, type: block.type, start: offset, end: offset + block.source.length });
      offset += block.source.length;
    });
    return out;
  }

  /* A selection [a, b) of `source` made into a passage: trimmed, out to whole words, whole
     paragraphs when it crosses a paragraph's end, and out over a passage it partly covers. Returns
     null for nothing, or {start, end}; {refused} when it would take the front matter. */
  function snap(source, a, b, blocks, passages) {
    source = String(source || '');
    if (a == null || b == null) return null;
    if (b < a) { var t = a; a = b; b = t; }
    while (a < b && /\s/.test(source.charAt(a))) a++;
    while (b > a && /\s/.test(source.charAt(b - 1))) b--;
    if (b <= a) return null;
    // Never inside a word: an astral letter or a combining mark counts as part of it.
    if (/[\uDC00-\uDFFF]/.test(source.charAt(a)) && a > 0) a--;
    if (/[\uDC00-\uDFFF]/.test(source.charAt(b)) && b < source.length) b++;
    while (a > 0 && wordish(charBefore(source, a)) && wordish(charAt(source, a))) a -= charBefore(source, a).length;
    while (b < source.length && wordish(charAt(source, b)) && wordish(charBefore(source, b))) b += charAt(source, b).length;
    var spans = blocks || [];
    function blockAt(x, end) {
      for (var i = 0; i < spans.length; i++) if (end ? (spans[i].start < x && x <= spans[i].end) : (spans[i].start <= x && x < spans[i].end)) return spans[i];
      return null;
    }
    var first = blockAt(a, false), last = blockAt(b, true);
    if (first && first.type === 'frontmatter') return { refused: 'front matter' };
    if (first && last && first !== last) { a = first.start; b = last.end; }
    var moved = true, guard = 0;
    while (moved && guard++ < 50) {
      moved = false;
      (passages || []).forEach(function (p) {
        if (!p || p.start == null) return;
        if (p.start < b && p.end > a && (p.start < a || p.end > b)) { a = Math.min(a, p.start); b = Math.max(b, p.end); moved = true; }
      });
    }
    return b > a ? { start: a, end: b } : null;
  }

  /* Credit runs: "h41 g12" → per UTF-16 unit 'h' or 'g'. The server counts runs in code points, so an
     emoji (two units here) takes its letter twice. */
  function creditMask(credit, text, by) {
    text = String(text || '');
    var fallback = by === 'agent' ? 'g' : 'h', points = Array.from(text), letters = '';
    String(credit || '').split(/\s+/).forEach(function (run) {
      var m = /^([hg])(\d+)$/.exec(run);
      if (m) letters += new Array(Number(m[2]) + 1).join(m[1]);
    });
    if (letters.length !== points.length) return new Array(text.length + 1).join(fallback);
    var out = '';
    points.forEach(function (ch, i) { out += ch.length === 2 ? letters[i] + letters[i] : letters[i]; });
    return out;
  }
  function provOf(version) {
    var text = String((version && version.text) || '');
    if (!text.trim()) return { human: false, agent: false, empty: true };
    var mask = creditMask(version.credit, text, version.kind);
    var human = false, agent = false;
    for (var i = 0; i < text.length; i++) {
      if (/\s/.test(text.charAt(i))) continue;
      if (mask.charAt(i) === 'g') agent = true; else human = true;
    }
    return { human: human, agent: agent, empty: false };
  }

  /* The words of `text` that are not in `other` (longest common subsequence of words), with who
     wrote each: [{text, word, changed, who}]. */
  function wordsAgainst(text, other, mask) {
    text = String(text || '');
    var toks = [], re = /\s+|[^\s]+/g, m;
    while ((m = re.exec(text))) {
      var word = !/^\s/.test(m[0]);
      var seg = (mask || '').slice(m.index, m.index + m[0].length);
      toks.push({ text: m[0], word: word, changed: false, who: word ? (seg.indexOf('g') >= 0 && seg.indexOf('h') < 0 ? 'g' : 'h') : null });
    }
    if (other == null) return toks;
    var all = String(other).match(/\S+/g) || [], words = toks.filter(function (x) { return x.word; }), mine = words.map(function (x) { return x.text; });
    // The words both start and end with are the same; only the middle is compared word by word.
    var head = 0, tail = 0;
    while (head < all.length && head < mine.length && all[head] === mine[head]) head++;
    while (tail < all.length - head && tail < mine.length - head && all[all.length - 1 - tail] === mine[mine.length - 1 - tail]) tail++;
    var a = all.slice(head, all.length - tail), b = mine.slice(head, mine.length - tail), same = {};
    if (a.length * b.length <= 250000) {
      var w = b.length + 1, T = new Uint32Array((a.length + 1) * w);
      for (var i = a.length - 1; i >= 0; i--) for (var j = b.length - 1; j >= 0; j--)
        T[i * w + j] = a[i] === b[j] ? T[(i + 1) * w + j + 1] + 1 : Math.max(T[(i + 1) * w + j], T[i * w + j + 1]);
      var x = 0, y = 0;
      while (x < a.length && y < b.length) {
        if (a[x] === b[y]) { same[y] = true; x++; y++; } else if (T[(x + 1) * w + y] >= T[x * w + y + 1]) x++; else y++;
      }
    }   // larger still: the whole middle reads as changed
    words.forEach(function (tok, k) { tok.changed = k >= head && k < mine.length - tail && !same[k - head]; });
    return toks;
  }

  /* The compare ladder: versions in letter order, the first meets the second, the one preferred
     meets the next, until every version has been seen (n - 1 choices). */
  function ladder(ids) {
    return { ids: ids.slice(), champ: ids[0], next: 1, step: 0, picks: [] };
  }
  function pairOf(run) {
    if (!run || run.next >= run.ids.length) return null;
    var p = [run.champ, run.ids[run.next]];
    return run.ids.indexOf(p[0]) < run.ids.indexOf(p[1]) ? p : [p[1], p[0]];
  }
  function vote(run, choice) {
    var p = pairOf(run); if (!p) return null;
    var winner = choice === 'same' ? run.champ : choice;
    run.picks.push({ a: p[0], b: p[1], choice: choice });
    run.champ = winner; run.next++; run.step++;
    return { pair: p, winner: winner, done: run.next >= run.ids.length };
  }

  /* The sentence around an inline passage inside its paragraph: [from, to) of the source. */
  function sentenceAround(source, span, block) {
    if (!block) return null;
    // The block's own marks (a quote's >, a list's dash or number, a heading's #) are not words.
    var lead = /^(?:\s*(?:>\s*)+|\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?|#{1,6}\s+)/.exec(source.slice(block.start, block.end));
    var from = block.start + (lead ? lead[0].length : 0);
    if (span.start <= from && span.end >= block.end) return null;
    var a = span.start, b = span.end;
    while (a > from && !/[.!?…]["”’)]?\s$/.test(source.slice(Math.max(from, a - 3), a))) a--;
    while (b < block.end && !/[.!?…]/.test(source.charAt(b - 1))) b++;
    return { start: a, end: b };
  }

  var pure = { letterOf: letterOf, resolve: resolve, editBetween: editBetween, mapSpan: mapSpan, blockSpans: blockSpans,
    snap: snap, creditMask: creditMask, provOf: provOf, wordsAgainst: wordsAgainst, ladder: ladder, pairOf: pairOf,
    vote: vote, sentenceAround: sentenceAround };

  if (!D) { Castor.versions = { _pure: pure, available: function () { return false; } }; return; }

  /* ------------------------------------------------------------------ the page */

  var ICON = {
    versions: '<path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"/><path d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12"/><path d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17"/>',
    add: '<path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"/><path d="M16 17h6"/><path d="M19 14v6"/><path d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l.82-.37"/><path d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l1.29-.59"/>',
    compare: '<path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="M7 21h10"/><path d="M12 3v18"/><path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2"/>',
    kept: '<path d="M20 6 9 17l-5-5"/>',
    hide: '<path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><path d="m2 2 20 20"/>',
    show: '<path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"/><circle cx="12" cy="12" r="3"/>',
    archive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
    restore: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h2"/><path d="M20 8v11a2 2 0 0 1-2 2h-2"/><path d="m9 15 3-3 3 3"/><path d="M12 12v9"/>',
    bin: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    comment: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    comments: '<path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z"/><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"/>',
    pen: '<path d="M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z"/><path d="m15 5 4 4"/>',
    chip: '<rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2"/><path d="M15 20v2"/><path d="M2 15h2"/><path d="M2 9h2"/><path d="M20 15h2"/><path d="M20 9h2"/><path d="M9 2v2"/><path d="M9 20v2"/>',
    fold: '<path d="m7 20 5-5 5 5"/><path d="m7 4 5 5 5-5"/>',
    stop: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    same: '<path d="M5 9h14"/><path d="M5 15h14"/>'
  };
  function svg(name, cls) {
    return '<svg class="' + (cls || '') + '" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + ICON[name] + '</svg>';
  }
  function esc(x) { return String(x == null ? '' : x).replace(/[<>"&']/g, function (c) { return { '<': '&lt;', '>': '&gt;', '"': '&quot;', '&': '&amp;', "'": '&#39;' }[c]; }); }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }
  var MAC = /Mac|iPhone|iPad/.test((global.navigator && (global.navigator.platform || global.navigator.userAgent)) || '');
  var ALT = MAC ? '⌥↩' : 'Alt+Enter';
  var MOD = MAC ? '⌘' : 'Ctrl+';

  var JOURNAL = 'castor.versions.journal';
  var COMPOSER = 'castor.versions.composer';
  var PREFS = 'castor.versions.prefs';
  var RECOVERY_PAUSE = 6000;
  var RECOVERY_TIMEOUT = 15000;

  var S = {
    path: '', data: null, source: '', spans: {}, open: null, run: null, tray: {}, talk: {}, draft: null,
    loading: 0, fetched: '', busy: false, forkedKept: {}, forking: {}, born: {}, anchorTimer: 0, saveTimers: {}, sending: {},
    message: '', layer: null, tools: null, slot: null, focusKey: null, prefs: null, lost: [], local: {}, unkept: {}
  };

  function read(key, fallback) { try { var v = global.localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; } }
  function write(key, value) { try { global.localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; } }
  /* The Versions switch starts on. Old `shown` values predate the change of default.
     With the switch off, the article shows no marks and no version controls.
     Off changes nothing kept: versions stay in their files, agents still add them, the article's words
     are the kept version's words as always, and Settings counts the passages that have versions.
     New version (the menu, the phone bar, Alt+Enter) turns it on, so selecting words is never a dead end. */
  function prefs() { if (!S.prefs) S.prefs = Object.assign({ fork: false, liked: false }, read(PREFS, {})); return S.prefs; }
  function setPref(name, value) { prefs()[name] = value; write(PREFS, S.prefs); }
  function shown() { return prefs().chosen !== true || prefs().shown !== false; }
  function setShown(on) {
    on = !!on;
    var changed = shown() !== on;
    prefs().chosen = true;
    setPref('shown', on);
    if (!changed) { paintSettings(); return on; }
    if (!on) { S.open = null; S.run = null; hideTip(); }
    if (on && !S.data && articlePath() && !reviewing()) load(); else render();
    paintSettings();
    if (Castor.bus && Castor.bus.emit) Castor.bus.emit('versions:shown', { on: on });
    return on;
  }
  // New version asked for while the switch is off: it turns on first. Returns the words that say so.
  function turnOn() { if (shown()) return ''; setShown(true); return 'Versions are on. '; }

  function reviewing() { return !!(Castor.role && Castor.role.reviewer); }
  function who() { return Castor.who && Castor.who.get ? Castor.who.get() : ''; }
  function articlePath() { var p = Castor.piecePath ? Castor.piecePath() : ''; return /^articles\/[^/]+\/article\.md$/.test(p) ? p : ''; }
  function editor() { return Castor.editor; }
  function readOnly() { return !!(editor() && editor().isReadOnly && editor().isReadOnly()); }
  function available() { return !!(articlePath() && !reviewing() && editor() && editor().getSource); }
  function source() { var e = editor(); return e && e.getSource ? e.getSource() : ''; }
  function phone() { var app = D.getElementById('app'); return !!(app && app.dataset.mode === 'phone'); }
  function reduced() { return !!(global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches); }

  function passages() { return (S.data && S.data.passages) || []; }
  function passage(id) { return passages().filter(function (p) { return p.id === id; })[0] || null; }
  function versionOf(p, stem) { return p && p.versions.filter(function (v) { return v.stem === stem; })[0] || null; }
  function live(p) { return p.versions.filter(function (v) { return !v.archived; }); }
  function inView(p) { return live(p).filter(function (v) { return !v.hidden || v.stem === p.kept; }); }
  function letter(p, stem) { var v = versionOf(p, stem); return v ? v.letter : '?'; }
  function threads() { return (S.data && S.data.threads) || []; }
  function threadsOn(p, stem) {
    return threads().filter(function (t) { return t.passage === p.id && !t.done && Array.isArray(t.on) && t.on.indexOf(stem) >= 0; });
  }
  function passageThreads(p) {
    return threads().filter(function (t) { return t.passage === p.id && (t.on === 'all' || t.done); });
  }
  function keptText(p) {
    var span = S.spans[p.id];
    if (span) return S.source.slice(span.start, span.end);
    var v = versionOf(p, p.kept);
    return v ? v.text : '';
  }
  function textOf(p, stem) {
    if (stem === p.kept) return keptText(p);
    var k = key(p.id, stem), local = S.local && S.local[k];
    if (local != null) return local;
    var v = versionOf(p, stem); return v ? v.text : '';
  }
  function key(passageId, stem, path) { return (path || S.path) + '#' + passageId + '#' + stem; }
  /* The device journal holds one entry per tab, so two tabs typing in one version never overwrite each
     other's words; each entry names its article, so it is sent there whatever is open by then. */
  var TAB = (function () {
    // Kept across reloads of the same tab, so a reloaded page sends its own words at once.
    try {
      var t = global.sessionStorage.getItem('castor.versions.tab');
      if (!t) { t = Math.random().toString(36).slice(2, 10); global.sessionStorage.setItem('castor.versions.tab', t); }
      return t;
    } catch (e) { return Math.random().toString(36).slice(2, 10); }
  })();
  function jkey(passageId, stem, path) { return key(passageId, stem, path) + '@' + TAB; }
  function shaIn(payload, passageId, stem) {
    var p = payload && (payload.passages || []).filter(function (x) { return x.id === passageId; })[0];
    var v = p && p.versions.filter(function (x) { return x.stem === stem; })[0];
    return v ? v.sha : null;
  }

  /* ---------------------------------------------------------------- the server */

  function call(payload, path) {
    path = path || S.path;
    if (Castor.passageVersionsRequest) return Castor.passageVersionsRequest(payload);
    if (Castor.inchat) return Promise.reject(new Error('Passage versions are unavailable in this card.'));
    var url = Castor.endpoints.api('versions') + (payload ? '' : '?path=' + encodeURIComponent(path));
    var init = payload ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ path: path, who: who() }, payload)) }
      : { cache: 'no-store' };
    return global.fetch(url, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (body) {
        if (!r.ok) { var e = new Error(body.error || ('The server answered ' + r.status + '.')); e.status = r.status; e.body = body; throw e; }
        return body;
      });
    }, function () {
      var e = new Error(global.navigator && global.navigator.onLine === false ? 'You are offline. Your words wait on this device.' : 'The server did not answer.');
      e.offline = true; throw e;
    });
  }
  function adopt(payload) {
    if (!payload || payload.path && payload.path !== S.path) return;
    S.data = payload;
    S.fetched = S.path;
    respan(true);
    render();
  }
  function load() {
    var path = articlePath();
    if (!path || reviewing()) { S.path = path; S.data = null; render(); return Promise.resolve(); }
    if (path !== S.path) {
      // Words typed in a version are already in the device journal; its timers belong to the article left.
      Object.keys(S.saveTimers).forEach(function (k) { global.clearTimeout(S.saveTimers[k]); });
      global.clearTimeout(S.anchorTimer);
      global.clearTimeout(S.recoveryTimer);
      S.recoveryTimer = 0;
      S.path = path; S.data = null; S.open = null; S.run = null; S.spans = {}; S.local = {}; S.born = {}; S.forkedKept = {};
      S.saveTimers = {}; S.lost = []; S.tray = {}; S.talk = {}; S.anchoring = {};
      S.lostOpen = false; S.lostPick = null; S.recovering = null;
      S.recoveryBaseUntil = Date.now() + RECOVERY_PAUSE;
      if (toastEl) { toastEl.classList.remove('on'); undoFn = null; }
      // A comment being written stays on the device (COMPOSER) and comes back with its own article.
      var kept = read(COMPOSER, null);
      S.draft = kept && kept.text && kept.path === path ? { passage: kept.passage, on: kept.on, text: kept.text, path: kept.path } : null;
    }
    var asked = ++S.loading;
    return call(null).then(function (body) {
      if (asked !== S.loading || S.path !== path) return;
      adopt(body);
      return replayJournal();
    }).catch(function (e) {
      if (asked !== S.loading) return;
      if (e.status === 404 || e.status === 403) { S.data = null; render(); return; }
      // The versions could not be read (a folder needs repair, the server failed): say so, never silence.
      if (!e.offline && shown()) toast('Versions of this article could not be loaded: ' + e.message, null);
    });
  }
  function act(payload, done) {
    if (S.busy) return Promise.resolve(null);
    S.busy = true; paintBusy();
    var path = S.path;
    return (S.running = call(payload).then(function (body) {
      if (S.path !== path) return null;              // another article was opened meanwhile
      if (body && body.versions) adopt(body.versions);
      return done ? done(body) : body;
    }).catch(function (e) {
      toast(e.message, null);
      // The article or its versions changed elsewhere: show them as they are now.
      if (e.status === 409 && S.path === path) load();
      return null;
    }).then(function (x) { S.busy = false; paintBusy(); return x; }));
  }
  // Resolves once no action is on its way (another may have started meanwhile: it is waited for too).
  function whenIdle() { return S.busy && S.running ? S.running.then(whenIdle, whenIdle) : Promise.resolve(); }
  // Unsaved typing in the article first: a version action reads the article as the server has it.
  function savedArticle() {
    if (!Castor.saver || !Castor.saver.flush) return Promise.resolve({ base: '' });
    return Castor.saver.flush().then(function () {
      var snap = Castor.saver.snapshot();
      if (snap.path !== S.path || !snap.base || !snap.clean) throw new Error('Save the article first: its last words are still on their way.');
      return snap;
    });
  }

  /* -------------------------------------------------------- where each passage is */

  /* Where each passage is. With `mapped`, a passage keeps the place mapped through this visit's edits
     while the article and its kept version are as they were: an anchor not yet refreshed may still
     match shorter or older words. */
  function respan(mapped) {
    var before = { spans: S.spans || {}, source: S.source, kept: S.keptOf || {} };
    S.source = source();
    S.spans = {};
    S.lost = [];
    S.keptOf = {};
    passages().forEach(function (p) {
      S.keptOf[p.id] = p.kept;
      var at = mapped && before.source === S.source && before.kept[p.id] === p.kept && before.spans[p.id] ? before.spans[p.id] : null;
      at = at || resolve(S.source, p.anchor) || (p.span && S.source === (S.data && S.data.articleText) ? p.span : null);
      if (at) S.spans[p.id] = at; else S.lost.push(p.id);
    });
  }
  function onDocChange(payload) {
    if (!S.data || !payload || typeof payload.source !== 'string') return;
    var before = S.source, after = payload.source;
    if (before === after) return;
    var edit = editBetween(before, after);
    var forks = [];
    passages().forEach(function (p) {
      var span = S.spans[p.id];
      if (!span) return;
      var next = mapSpan(span, edit, before);
      // The kept words themselves changed (a replacement of the same length too).
      var touched = before.slice(span.start, span.end) !== after.slice(next.start, next.end);
      if (touched && shown() && prefs().fork && !S.forkedKept[p.id + '#' + p.kept]) forks.push({ p: p, text: before.slice(span.start, span.end) });
      S.spans[p.id] = next;
    });
    S.source = after;
    forks.forEach(function (f) { forkKept(f.p, f.text); });
    if (S.lostPick && shown()) renderLost();
    scheduleAnchor();
    schedulePaint();
  }
  /* Typing in the kept words with "Makes a new version": the words as they were stay a version,
     and the words being typed become a new version, kept. The article does not move. */
  function forkKept(p, text) {
    var fkk = p.id + '#' + p.kept;
    S.forkedKept[fkk] = true;
    call({ action: 'fork-kept', passage: p.id, articleBase: (Castor.saver && Castor.saver.snapshot().base) || '', text: text }).then(function (body) {
      if (body && body.versions) { var spans = S.spans; adopt(body.versions); S.spans = Object.assign(S.spans, spans); render(); }
      toast('Typing makes a new version: ' + (body && body.stem ? letter(passage(p.id), body.stem) : 'a new one') + ', kept. The words before stay as ' + letter(passage(p.id), p.kept) + '.', null);
    }).catch(function (e) { S.forkedKept[fkk] = false; toast(e.message, null); });
  }
  // After the article is saved and the writer pauses, each passage's place is written down again.
  function scheduleAnchor(delay) {
    global.clearTimeout(S.anchorTimer);
    S.anchorTimer = global.setTimeout(refreshAnchors, delay == null ? 6000 : delay);
  }
  function anchorAt(src, span) {
    return { quote: src.slice(span.start, span.end),
      prefix: Array.from(src.slice(Math.max(0, span.start - 128), span.start)).slice(-64).join(''),
      suffix: Array.from(src.slice(span.end, span.end + 128)).slice(0, 64).join('') };
  }
  function sameAnchor(a, b) { return a.quote === b.quote && a.prefix === b.prefix && a.suffix === b.suffix; }
  function recoverable(p) { return p && p.recovered && live(p).length > 1; }
  function recoverySnapshot() {
    if (!S.data || !Castor.saver || !shown() || readOnly()) return null;
    var snap = Castor.saver.snapshot();
    return snap.path === S.path && (!snap.base || snap.base === S.data.articleSha) ? snap : null;
  }
  function awaitingRecoveryBase(snap) { return !snap.base && Date.now() < S.recoveryBaseUntil; }
  function sameRecovery(p, request) {
    return p && p.recovered && p.id === request.id && S.data.articleSha === request.base &&
      sameAnchor(p.anchor, request.anchor) && sameAnchor(p.recovered, request.suggestion);
  }
  function scheduleRecovery(delay) {
    global.clearTimeout(S.recoveryTimer);
    S.recoveryTimer = global.setTimeout(function () { S.recoveryTimer = 0; recoverAnchor(); }, delay || 0);
  }
  function recoverAnchor() {
    if (!S.data || !available() || !article() || !shown()) return;
    if (S.recovering) { renderLost(); return; }
    var p = S.lost.map(passage).find(recoverable);
    if (!p) return;
    var snap = recoverySnapshot();
    // At first open the saver may still be reading the revision. Give that read one short wait.
    if (snap && awaitingRecoveryBase(snap)) { scheduleRecovery(S.recoveryBaseUntil - Date.now()); return; }
    if (!snap || !snap.base) { renderLost(); return; }
    if (!snap.clean || S.busy) { scheduleRecovery(RECOVERY_PAUSE); renderLost(); return; }
    var path = S.path, request = S.recovering = { id: p.id, base: snap.base, anchor: p.anchor, suggestion: p.recovered };
    renderLost();
    var timeout = global.setTimeout(finish, RECOVERY_TIMEOUT);
    function finish(confirmed) {
      global.clearTimeout(timeout);
      if (S.recovering !== request || S.path !== path) return;
      S.recovering = null;
      var current = passage(p.id);
      if (sameRecovery(current, request)) {
        // A refusal or unanswered request leaves the passage in the list until a fresh payload.
        delete current.recovered;
        if (confirmed && confirmed.anchor) { current.anchor = confirmed.anchor; respan(true); }
      }
      render();
    }
    call(Object.assign({ action: 'anchor', passage: p.id, articleBase: snap.base, previousAnchor: p.anchor, recover: true }, p.recovered), path).then(function (body) {
      finish(body.versions.passages.find(function (item) { return item.id === p.id; }));
    }).catch(function () {
      finish();
    });
  }
  function refreshAnchors() {
    if (!S.data || !Castor.saver) return;
    var snap = Castor.saver.snapshot();
    if (!snap.clean || snap.path !== S.path || S.busy) { scheduleAnchor(); return; }
    passages().forEach(function (p) {
      var span = S.spans[p.id]; if (!span) return;
      var want = anchorAt(S.source, span);
      if (sameAnchor(want, p.anchor)) return;
      var sig = JSON.stringify(want), path = S.path;
      S.anchoring = S.anchoring || {};
      if (S.anchoring[p.id] === sig) return;
      S.anchoring[p.id] = sig;
      // The anchor counts as written only once the server has it; otherwise the next pause tries again.
      call(Object.assign({ action: 'anchor', passage: p.id, articleBase: snap.base }, want), path).then(function () {
        delete S.anchoring[p.id]; if (S.path === path) p.anchor = want;
      }, function () { delete S.anchoring[p.id]; if (S.path === path) scheduleAnchor(); });
    });
  }

  /* -------------------------------------------------- typing in a version, never lost */

  function journal() { return read(JOURNAL, {}); }
  function hasPendingWords() {
    if (Object.keys(S.unkept).length) return true;
    // A failed read cannot establish that this tab has no words waiting.
    try {
      var entries = JSON.parse(global.localStorage.getItem(JOURNAL) || '{}');
      return Object.keys(entries).some(function (key) { return entries[key] && entries[key].tab === TAB; });
    } catch (e) { return true; }
  }
  function rememberAt(path, passageId, stem, text, base, fork) {
    var j = journal(), k = jkey(passageId, stem, path) + (fork ? '#fork' : '');
    j[k] = { path: path, passage: passageId, stem: stem, text: text, base: base, at: Date.now(), who: who(), tab: TAB, fork: !!fork };
    if (write(JOURNAL, j)) delete S.unkept[k];
    else {
      S.unkept[k] = true;
      toast('This device could not keep your words. Keep this page open until they are saved.', null);
    }
  }
  function remember(p, stem, text, base) { rememberAt(S.path, p.id, stem, text, base, false); }
  // Words typed in a version that become a version of their own ("Makes a new version").
  function rememberFork(p, stem, text) { rememberAt(S.path, p.id, stem, text, null, true); }
  function forget(k, text) {
    var j = journal();
    if (j[k] && (text == null || j[k].text === text)) { delete j[k]; write(JOURNAL, j); }
  }
  function typed(p, stem, text) {
    var v = versionOf(p, stem); if (!v) return;
    S.local[key(p.id, stem)] = text;
    remember(p, stem, text, v.sha);
    var jk = jkey(p.id, stem);
    global.clearTimeout(S.saveTimers[jk]);
    S.saveTimers[jk] = global.setTimeout(function () { send(jk).catch(function () { /* waits in the journal */ }); }, 900);
  }
  /* Sends one journal entry to its own article. Resolves when the words are saved (or kept as a new
     version after a conflict); rejects while they wait on the device. */
  function send(jk) {
    if (S.sending[jk]) return S.sending[jk];
    var j = journal()[jk]; if (!j) return Promise.resolve();
    if (j.fork) return keepAsNew(j, jk);
    var here = j.path === S.path, p = here && passage(j.passage);
    if (here && (!p || !versionOf(p, j.stem))) return keepAsNew(j, jk);
    if (here) paintSaved(j.passage, j.stem, 'saving');
    var run = call({ action: 'edit', passage: j.passage, stem: j.stem, base: j.base, text: j.text }, j.path).then(function (body) {
      delete S.sending[jk];
      var still = journal()[jk], k = key(j.passage, j.stem, j.path);
      forget(jk, j.text);
      var mine = body && body.versions && body.versions.path === S.path;
      if (mine) { var typing = S.local[k]; adoptQuietly(body.versions); if (!(still && still.text !== j.text) && typing === j.text) delete S.local[k]; }
      if (j.path === S.path) paintSaved(j.passage, j.stem, 'saved');
      // Typed more while these words were on their way: the next words go on the version just saved.
      if (still && still.text !== j.text) { rememberAt(j.path, j.passage, j.stem, still.text, shaIn(body && body.versions, j.passage, j.stem), false); return send(jk); }
    }, function (e) {
      delete S.sending[jk];
      if (e.status === 409 && e.body && e.body.conflict) return keepAsNew(j, jk);
      if (j.path === S.path) paintSaved(j.passage, j.stem, e.offline ? 'waiting' : 'error');
      throw e;
    });
    S.sending[jk] = run;
    return run;
  }
  /* The version changed elsewhere (another device, an agent) or went away, or the words were typed with
     "Makes a new version": they become a version of their own, and the other words stay as they are. */
  function keepAsNew(j, jk) {
    var here = j.path === S.path, p = here ? passage(j.passage) : null;
    if (here && !p) { toast('Words for a passage that is gone are kept on this device.', null); return Promise.reject(new Error('The passage is gone.')); }
    var add = { action: 'add', passage: j.passage, text: j.text };
    if (j.stem) add.from = j.stem;
    var run = call(add, j.path).then(function (body) {
      delete S.sending[jk];
      forget(jk, j.text);
      delete S.local[key(j.passage, j.stem, j.path)];
      if (body && body.versions && body.versions.path === S.path) {
        adoptQuietly(body.versions);
        var np = passage(j.passage);
        toast(j.fork ? 'Your words are kept as a new version, ' + letter(np, body.stem) + '.' : letter(np, j.stem) + ' changed elsewhere. Your words are kept as ' + letter(np, body.stem) + '.', null);
      }
      return body;
    }, function (e) {
      delete S.sending[jk];
      // The version these words came from was deleted meanwhile: they become a version of the passage.
      if (j.stem && !e.offline && e.status >= 400 && e.status < 500 && (!here || !versionOf(p, j.stem))) return keepAsNew(Object.assign({}, j, { stem: null }), jk);
      throw e;   // still in the journal: sent again on the next load or connection
    });
    S.sending[jk] = run;
    return run;
  }
  // Every entry for the open article; another tab's only once it has been quiet a while (it may still
  // be sending its own words).
  function replayJournal() {
    var j = journal(), work = Promise.resolve(), now = Date.now();
    Object.keys(j).forEach(function (jk) {
      var e = j[jk]; if (!e || e.path !== S.path) return;
      if (e.tab && e.tab !== TAB && now - (e.at || 0) < 15000) {
        global.clearTimeout(S.quietTimer);
        S.quietTimer = global.setTimeout(function () { if (S.data) replayJournal(); }, 15500 - (now - (e.at || 0)));
        return;
      }
      if (e.fork && S.forking[key(e.passage, e.stem)]) return;
      if (!e.fork) {
        var p = passage(e.passage), v = p && versionOf(p, e.stem);
        if (v && v.text === e.text) { forget(jk, e.text); return; }
        if (!e.tab || e.tab === TAB) S.local[key(e.passage, e.stem)] = e.text;
      }
      work = work.then(function () { return send(jk).catch(function () { /* waits */ }); });
    });
    return work.then(render);
  }
  /* Before Keep or Delete: this tab's words for that version are saved first (or the action waits). */
  function drain(passageId, stem) {
    var jk = jkey(passageId, stem), tries = 0;
    if (S.forking[key(passageId, stem)]) return Promise.reject(new Error('A new version is still being made from these words. Try again in a moment.'));
    function step() {
      if (S.sending[jk]) return S.sending[jk].then(step, step);
      if (!journal()[jk]) return Promise.resolve();
      if (++tries > 2) return Promise.reject(new Error('The latest words in ' + letter(passage(passageId), stem) + ' are not saved yet; they wait on this device. Try again when the server can be reached.'));
      global.clearTimeout(S.saveTimers[jk]);
      return send(jk).then(step, step);
    }
    return step();
  }
  // A new answer from the server while typing: the field being typed in keeps its words.
  function adoptQuietly(payload) {
    if (!payload || payload.path && payload.path !== S.path) return;
    S.data = payload;
    respan(true);
    render();
  }

  /* ------------------------------------------------------------------ actions */

  function openOnly(id) {
    if (S.open !== id) { S.run = null; }
    S.open = id;
  }
  var A = {
    open: function (id) { openOnly(id); render(); focusSel('[data-vt="fold"]'); },
    fold: function (id) { S.open = null; S.run = null; render(); focusSel('.cw-vmark[data-passage="' + id + '"]'); },
    add: function (id, from, lead) {
      var p = passage(id); if (!p) return;
      var base = from || p.kept;
      return act({ action: 'add', passage: id, from: base, text: textOf(p, base) }, function (body) {
        openOnly(id); S.born[key(id, body.stem)] = true; render();
        focusField(id, body.stem, 'end');
        toast((lead || '') + 'New version ' + letter(passage(id), body.stem) + (from && from !== p.kept ? ', copied from ' + letter(passage(id), from) : '') + ': change any word.', null);
      });
    },
    keep: function (id, stem, why) {
      var p = passage(id); if (!p || p.kept === stem) return;
      var was = p.kept, n = threadsOn(p, stem).length, path = S.path;
      return drain(id, stem).then(savedArticle).then(function (snap) {
        if (S.path !== path) throw new Error('Another article is open now; nothing was kept.');
        var span = S.spans[id], src = source();
        if (!span) throw new Error('This passage lost its place in the article.');
        return act({ action: 'keep', passage: id, stem: stem, articleBase: snap.base, why: why || 'keep', start: span.start, end: span.end, quote: src.slice(span.start, span.end) }, function () {
          return Promise.resolve(Castor.app && Castor.app.reload && Castor.app.reload()).then(function () {
            respan(); render();
            toast(letter(passage(id), stem) + ' kept: the article reads it' + (n ? ', and its ' + plural(n, 'comment') + ' come with it' : '') + '.', function () { A.keep(id, was, 'undo'); });
          });
        });
      }).catch(function (e) { toast(e.message, null); });
    },
    hide: function (id, stem, on) {
      var p = passage(id); if (!p) return;
      if (on !== false && inView(p).length <= 1) return toast('One version stays in view.', null);
      return act({ action: 'hide', passage: id, stem: stem, hidden: on !== false }, function () {
        render();
        if (on !== false) toast(letter(passage(id), stem) + ' hidden. It stays a version.', function () { A.hide(id, stem, false); });
      });
    },
    archive: function (id, stem, on) {
      var p = passage(id); if (!p) return;
      var n = threadsOn(p, stem).length;
      return act({ action: 'archive', passage: id, stem: stem, archived: on !== false }, function () {
        if (on !== false) S.tray[id] = false;
        render();
        if (on !== false) toast(letter(passage(id), stem) + ' archived' + (n ? ' with its ' + plural(n, 'comment') : '') + '.', function () { A.archive(id, stem, false); });
      });
    },
    del: function (id, stem) {
      var p = passage(id); if (!p) return;
      var L = letter(p, stem), n = threadsOn(p, stem).length;
      // The words typed in it are saved first, so the delete (and its Undo) holds them.
      return drain(id, stem).then(function () {
        return act({ action: 'delete', passage: id, stem: stem }, function (body) {
        forget(jkey(id, stem)); delete S.local[key(id, stem)];
        if (!passage(id)) S.open = null;
        render();
        toast(L + ' deleted' + (n ? '; ' + plural(n, 'comment') + ' closed, still readable' : '') + '.', body && body.undo ? function () {
          act({ action: 'undelete', commit: body.undo }, function () { S.open = id; render(); });
        } : null);
        });
      }, function (e) { toast(e.message, null); });
    },
    compare: function (id) {
      var p = passage(id); if (!p) return;
      var ids = inView(p).map(function (v) { return v.stem; });
      if (ids.length < 2) return toast('Two versions in view are needed to compare.', null);
      openOnly(id); S.run = ladder(ids); render(); focusSel('.cw-vpick .cw-vletter');
    },
    pick: function (id, choice) {
      var p = passage(id), run = S.run; if (!p || !run || S.picking) return;
      // Each choice is saved before the next pair shows; one that is not saved is asked again.
      var next = JSON.parse(JSON.stringify(run)), path = S.path;
      var r = vote(next, choice); if (!r) return;
      S.picking = true; paintBusy();
      return call({ action: 'choice', passage: id, a: r.pair[0], b: r.pair[1], winner: choice }).then(function (body) {
        S.picking = false; paintBusy();
        if (S.path !== path || S.run !== run) return;
        S.run = r.done ? null : next;
        if (body && body.versions) adoptQuietly(body.versions);
        if (!r.done) { render(); flash(); focusSel('.cw-vpick .cw-vletter'); return; }
        if (r.winner === p.kept) { render(); toast(letter(p, r.winner) + ' stays kept: it read best.', null); return; }
        return A.keep(id, r.winner, 'compare');
      }, function (e) {
        S.picking = false; paintBusy();
        if (S.path !== path) return;
        render();
        toast('That choice was not saved (' + e.message + ') Choose again.', null);
      });
    },
    stop: function () { S.run = null; render(); },
    tray: function (id) { S.tray[id] = !S.tray[id]; render(); },
    talk: function (id, on) { var k = id + '/' + on; S.talk[k] = !S.talk[k]; render(); },
    note: function (id, on) {
      S.draft = { passage: id, on: on, text: (S.draft && S.draft.passage === id && S.draft.on === on && S.draft.text) || '' };
      S.talk[id + '/' + on] = true; openOnly(id); render();
      var ta = S.slot && S.slot.querySelector('.cw-vcompose textarea'); if (ta) ta.focus({ preventScroll: false });
    },
    cancelNote: function () { S.draft = null; write(COMPOSER, null); render(); },
    closeThread: function (id, thread) { return act({ action: 'close', thread: thread }, render); }
  };
  function postNote() {
    var d = S.draft; if (!d || !d.text.trim()) return;
    /* Posted while another action is still on its way (a slow server, the comment before this one):
       it goes once that one is done, never dropped. Until then its words stay in the box. */
    if (S.busy) {
      if (d.queued) return d.queued;
      var path = S.path;
      return (d.queued = whenIdle().then(function () { d.queued = null; if (S.path === path && S.draft === d) return postNote(); }));
    }
    var on = d.on === 'all' ? 'all' : d.on.split(','), sent = d.text;
    write(COMPOSER, { path: S.path, passage: d.passage, on: d.on, text: d.text });
    return act({ action: 'comment', passage: d.passage, on: on, text: sent.trim() }, function () {
      S.talk[d.passage + '/' + d.on] = true;
      // Words typed while it was being posted stay in the box.
      if (S.draft === d && d.text === sent) { write(COMPOSER, null); S.draft = null; }
      render();
      toast('Comment on ' + (on === 'all' ? 'the passage' : on.map(function (s) { return letter(passage(d.passage), s); }).join(' and ')) + '.', null);
    });
  }

  /* New version of the words selected in the article (or of the passage the caret is in). */
  function fromSelection() {
    if (!available() || readOnly()) return false;
    var e = editor(), range = e.selectionSource ? e.selectionSource() : null;
    if (!range || range.end <= range.start) return false;
    S.source = source();
    var spans = blockSpans(e.getBlocks ? e.getBlocks() : []);
    var current = passages().map(function (p) { var s = S.spans[p.id]; return s ? { id: p.id, start: s.start, end: s.end } : null; }).filter(Boolean);
    var at = snap(S.source, range.start, range.end, spans, current);
    if (!at || at.refused) { toast(at && at.refused ? 'Versions are for the article’s words, not its front matter.' : 'Select some words first.', null); return true; }
    var same = current.filter(function (c) { return c.start === at.start && c.end === at.end; })[0];
    if (e.hideSelectionMenu) e.hideSelectionMenu();
    var lead = turnOn();
    if (same) { A.add(same.id, null, lead); return true; }
    var selectedIn = S.source, path = S.path;
    savedArticle().then(function (snapshot) {
      if (S.path !== path || source() !== selectedIn) throw new Error('The article changed while saving. Select the words again.');
      return act({ action: 'create', articleBase: snapshot.base, start: at.start, end: at.end }, function (body) {
        respan(); openOnly(body.passage); S.born[key(body.passage, body.stem)] = true; render();
        try { global.getSelection().removeAllRanges(); } catch (err) { /* nothing selected any more */ }
        focusField(body.passage, body.stem, 'end');
        toast(lead + 'New version ' + letter(passage(body.passage), body.stem) + ' of the words you selected. The article keeps ' + letter(passage(body.passage), passage(body.passage).kept) + '.', null);
      });
    }).catch(function (err) { toast(err.message, null); });
    return true;
  }
  function passageAtCaret() {
    var e = editor(); if (!e || !e.getCaret || !e.getBlocks) return null;
    var c = e.getCaret(); if (!c) return null;
    var b = blockSpans(e.getBlocks()).filter(function (x) { return x.id === c.blockId; })[0]; if (!b) return null;
    var at = b.start + c.start;
    return passages().filter(function (p) { var s = S.spans[p.id]; return s && s.start <= at && at <= s.end; })[0] || null;
  }

  /* --------------------------------------------------------------- drawing */

  var painting = 0;
  function schedulePaint() {
    if (painting) return;
    painting = (global.requestAnimationFrame || global.setTimeout)(function () { painting = 0; place(); });
  }
  function article() { return D.getElementById('page-article'); }
  function blockEl(id) { var a = article(); return a && a.querySelector('.cw-block[data-block-id="' + (global.CSS && CSS.escape ? CSS.escape(id) : id) + '"]'); }
  function blocksOf(p) {
    var span = S.spans[p.id]; if (!span) return [];
    var e = editor(); if (!e || !e.getBlocks) return [];
    return blockSpans(e.getBlocks()).filter(function (b) { return b.start < span.end && b.end > span.start || (span.start === span.end && b.start <= span.start && span.start <= b.end); });
  }
  function ensureLayer() {
    var a = article(); if (!a) return null;
    if (!S.layer || !S.layer.isConnected || S.layer.parentNode !== a) {
      S.layer = D.createElement('div');
      S.layer.className = 'cw-versions-layer';
      S.layer.setAttribute('data-castor-ui', 'versions-layer');
      S.layer.setAttribute('contenteditable', 'false');
      a.appendChild(S.layer);
      S.layer.addEventListener('click', onClick);
    }
    return S.layer;
  }
  function render() {
    if (!D.body) return;
    var a = article();
    if (!shown()) { S.open = null; S.run = null; }
    if (!S.data || !available() || !a || !shown()) { clear(); return; }
    if (S.open && !passage(S.open)) { S.open = null; S.run = null; }
    renderStack();
    renderLost();
    place();
    paintSettings();
  }
  function lostButton(action, label, tip, id) {
    return '<button type="button" class="cw-vtext" data-vt="' + action + '" data-vtip="' + esc(tip) + '"' +
      (id ? ' data-passage="' + esc(id) + '"' : '') + '>' + esc(label) + '</button>';
  }
  function eligibleParagraphs() {
    var e = editor(); if (!e || !e.getBlocks) return [];
    return blockSpans(e.getBlocks()).filter(function (b) {
      return b.type === 'p' && S.source.slice(b.start, b.end).trim() && !Object.keys(S.spans).some(function (id) {
        var s = S.spans[id];
        return s.start < b.end && b.start < s.end || s.start === s.end && s.start === b.start;
      });
    });
  }
  function attachLost(id, blockId) {
    var p = passage(id), b = eligibleParagraphs().find(function (block) { return block.id === blockId; });
    var path = S.path, src = S.source;
    if (!p || !b || S.spans[id] || readOnly()) return;
    return whenIdle().then(savedArticle).then(function (snap) {
      if (S.path !== path || source() !== src) throw new Error('The article changed. Choose the paragraph again.');
      return act(Object.assign({ action: 'anchor', passage: id, articleBase: snap.base, previousAnchor: p.anchor }, anchorAt(src, b)), function () {
        S.lostPick = null;
        openOnly(id);
        render();
        var btn = S.tools && S.tools.querySelector('[data-vt="fold"]');
        if (btn) btn.focus();
        toast('Versions attached to the paragraph.', null);
      });
    }).catch(function (e) { toast(e.message, null); });
  }
  function archiveLost(id, archived, stems) {
    var p = passage(id); if (!p || readOnly()) return;
    stems = stems || p.versions.filter(function (v) { return v.stem !== p.kept && v.archived !== archived; }).map(function (v) { return v.stem; });
    if (!stems.length) return;
    return act({ action: 'archive', passage: id, stems: stems, archived: archived }, function () {
      focusLost('[data-passage="' + id + '"][data-vt="' + (archived ? 'restoreLost' : 'archiveLost') + '"]');
      toast(archived ? 'Versions archived.' : 'Versions restored.', function () { archiveLost(id, !archived, stems); });
    });
  }
  function focusLost(selector) {
    var control = S.lostEl && S.lostEl.querySelector(selector);
    if (control) control.focus({ preventScroll: true });
  }
  /* Leave out recoverable passages while a request can run or is awaiting an answer for this
     revision. While typing or another action delays a request, count it until recovery can run.
     The saver gets a short wait to learn the revision on first open.
     Keep the line beside the editor so its repaints cannot wipe it out. */
  function renderLost() {
    var a = article(), snap = recoverySnapshot();
    var ready = snap && (awaitingRecoveryBase(snap) || snap.base && snap.clean && !S.busy);
    var unresolved = S.lost.map(passage).filter(Boolean);
    if (snap && (snap.base || ready) && !S.recovering && !S.recoveryTimer && unresolved.some(recoverable)) scheduleRecovery();
    var list = unresolved.filter(function (p) {
      return !recoverable(p) || !(ready || snap && S.recovering && sameRecovery(p, S.recovering));
    });
    if (!list.length) {
      if (S.lostEl) S.lostEl.remove();
      S.lostEl = null; S.lostOpen = false; S.lostPick = null;
      return;
    }
    if (!S.lostEl) {
      S.lostEl = D.createElement('section'); S.lostEl.className = 'cw-versions-lost page-column';
      S.lostEl.setAttribute('data-castor-ui', 'versions'); S.lostEl.setAttribute('contenteditable', 'false');
      S.lostEl.setAttribute('aria-label', 'Versions without a passage');
      wire(S.lostEl);
      S.lostEl.addEventListener('change', function (e) {
        if (!e.target.matches('.cw-vlost-pick') || !e.target.value) return;
        var paragraph = e.target.value;
        e.target.value = '';
        attachLost(e.target.dataset.passage, paragraph);
      });
    }
    var count = list.reduce(function (sum, p) { return sum + (live(p).length > 1 ? live(p).length : 0); }, 0);
    var line = count ? plural(count, 'version') + ' without a passage' : 'Archived versions without a passage';
    var html = '<button type="button" class="cw-vlost-toggle" data-vt="lost" data-vtip="' +
      (S.lostOpen ? 'Close the list' : 'Review versions without a passage') + '" aria-expanded="' + !!S.lostOpen +
      '" aria-controls="cw-vlost-list">' + line + '</button><div id="cw-vlost-list"' + (S.lostOpen ? '' : ' hidden') + '>';
    if (S.lostOpen) html += list.map(function (p) {
      var picked = S.lostPick === p.id, active = live(p).length > 1;
      var options = picked ? eligibleParagraphs() : [];
      var picker = options.length ? '<select class="cw-vlost-pick" aria-label="Choose a paragraph" data-vtip="Attach to a paragraph" data-passage="' + esc(p.id) + '">' +
        '<option value="" disabled selected>Choose a paragraph</option>' + options.map(function (b) {
          var words = S.source.slice(b.start, b.end).replace(/\s+/g, ' ').trim();
          return '<option value="' + esc(b.id) + '">' + esc(words.length > 100 ? words.slice(0, 100) + '…' : words) + '</option>';
        }).join('') + '</select>' : picked ? '<p class="cw-vlost-meta">No unoccupied paragraph to attach to.</p>' : '';
      return '<div class="cw-vlost-item" data-passage="' + esc(p.id) + '">' + p.versions.map(function (v) {
        var ns = threadsOn(p, v.stem);
        return '<div class="cw-vlost-v"><span class="cw-vlost-meta"><b>' + esc(v.letter) + '</b>' + provHtml(v) +
          (v.stem === p.kept ? 'Previously kept' : v.archived ? 'Archived' : v.hidden ? 'Hidden' : '') + '</span><div>' + rendered(textOf(p, v.stem)) + '</div>' +
          (ns.length ? '<ul class="cw-vnotes">' + ns.map(function (t) { return noteHtml(t, true); }).join('') + '</ul>' : '') + '</div>';
      }).join('') + '<div class="cw-vlost-actions">' + (!readOnly() ?
        lostButton('pickLost', picked ? 'Cancel' : 'Attach to paragraph', picked ? 'Cancel attaching these versions' : 'Choose where these versions belong', p.id) +
        (active ? lostButton('archiveLost', 'Archive', 'Archive these versions with their comments', p.id) :
          lostButton('restoreLost', 'Restore', 'Bring back the archived versions', p.id)) : '') +
        lostButton('leaveLost', 'Keep as is', 'Leave these versions here and close the list', p.id) + '</div>' + picker + '</div>';
    }).join('');
    html += '</div>';
    if (S.lostEl._html !== html) { S.lostEl.innerHTML = html; S.lostEl._html = html; }
    if (a.nextElementSibling !== S.lostEl) a.after(S.lostEl);
  }
  function clear() {
    [S.layer, S.slot, S.tools, S.lostEl].forEach(function (n) { if (n && n.parentNode) n.parentNode.removeChild(n); });
    S.layer = S.slot = S.tools = S.lostEl = null;
    S.lostOpen = false; S.lostPick = null;
    var col = article(); if (col) { col.removeAttribute('data-has-versions'); col.removeAttribute('data-versions-open'); }
    if (global.CSS && CSS.highlights) CSS.highlights.delete('cw-version-kept');
    paintSettings();
  }

  /* Where the passage's first words are on the page, relative to the article column. */
  function passageTop(p) {
    var bs = blocksOf(p); if (!bs.length) return null;
    var el = blockEl(bs[0].id), col = article(); if (!el || !col) return null;
    var colRect = col.getBoundingClientRect(), top = el.getBoundingClientRect().top - colRect.top;
    var span = S.spans[p.id], first = bs[0];
    if (span && span.start > first.start) {
      var r = wordsRect(el, S.source.slice(first.start, span.start), S.source.slice(span.start, Math.min(span.end, first.end)));
      if (r) top = r.top - colRect.top;
    }
    return top;
  }
  // The rectangle of the first line of `words` in a drawn block, found after the block's earlier words.
  function wordsRect(el, beforeSource, wordsSource) {
    var text = (el.querySelector('.cw-mirror') || el).textContent || '';
    var plain = function (s) { var d = D.createElement('div'); d.innerHTML = Castor.md && Castor.md.renderInline ? Castor.md.renderInline(s) : esc(s); return d.textContent; };
    var lead = plain(beforeSource).replace(/^#{1,6}\s+|^\s*(?:[-*+]|\d+[.)])\s+|^>\s?/, '');
    var want = plain(wordsSource).trim().slice(0, 40);
    if (!want) return null;
    var at = text.indexOf(want, Math.max(0, Math.min(text.length, lead.length - 8)));
    if (at < 0) at = text.indexOf(want);
    if (at < 0) return null;
    var root = el.querySelector('.cw-mirror') || el, walker = D.createTreeWalker(root, 4), node, seen = 0;
    while ((node = walker.nextNode())) {
      var n = node.nodeValue.length;
      if (seen + n > at) {
        var range = D.createRange();
        range.setStart(node, at - seen); range.setEnd(node, Math.min(n, at - seen + 1));
        var rects = range.getClientRects();
        return rects[0] || range.getBoundingClientRect();
      }
      seen += n;
    }
    return null;
  }
  function place() {
    if (!shown() || !S.data || !available()) return;
    var layer = ensureLayer(); if (!layer) return;
    // Reserve the phone gutter only when there is a mark to draw.
    var col = article();
    var hasMarks = Object.keys(S.spans).length > 0;
    if (col) col.toggleAttribute('data-has-versions', hasMarks);
    var html = '';
    passages().forEach(function (p) {
      var top = passageTop(p); if (top == null) return;
      var n = live(p).length;
      if (S.open === p.id) {
        var kept = versionOf(p, p.kept), prov = kept ? provHtml(Object.assign({}, kept, { text: keptText(p) })) : '';
        html += '<div class="cw-vkept" style="top:' + Math.round(top) + 'px"><button type="button" class="cw-vletter" data-vt="kept" data-passage="' + esc(p.id) + '" aria-pressed="true" aria-label="' + esc(letter(p, p.kept)) + ' is the kept version" data-vtip="' + esc(letter(p, p.kept)) + ' is kept: the article reads this version">' + esc(letter(p, p.kept)) + svg('kept', 'cw-vck') + '</button>' + prov + '</div>';
      } else {
        html += '<button type="button" class="cw-vmark" data-vt="open" data-passage="' + esc(p.id) + '" style="top:' + Math.round(top) + 'px" aria-expanded="false" aria-label="' + plural(n, 'version') + ' of this passage. Open" data-vtip="' + plural(n, 'version') + ' of this passage" data-vkey="Enter"><span class="cw-vmark-ink">' + svg('versions') + '<span class="cw-vn">' + n + '</span></span></button>';
      }
    });
    if (S.open && S.slot && S.slot.isConnected) {
      var p = passage(S.open), top = p && passageTop(p);
      var box = article().getBoundingClientRect(), bottom = S.slot.getBoundingClientRect().bottom - box.top;
      var vers = S.slot.querySelector('.cw-vers');
      if (vers) bottom = vers.getBoundingClientRect().bottom - box.top;
      if (top != null && bottom > top) html += '<div class="cw-vbracket" aria-hidden="true" style="top:' + Math.round(top + 4) + 'px;height:' + Math.max(0, Math.round(bottom - top - 10)) + 'px"></div>';
    }
    if (layer._html !== html) { layer.innerHTML = html; layer._html = html; }
    clearKept();
    var a = article();
    if (a) { if (S.open) a.setAttribute('data-versions-open', S.run ? 'compare' : 'open'); else a.removeAttribute('data-versions-open'); }
    highlightKept();
  }
  // A one-line kept passage is shorter than its letter and chip (taller on a phone): the other versions
  // start below them, never under them.
  function clearKept() {
    if (!S.slot || !S.layer) return;
    var kept = S.layer.querySelector('.cw-vkept'), first = S.slot.firstElementChild;
    var want = 0;
    if (kept && first) {
      var had = parseFloat(S.slot.style.paddingTop) || 0;
      want = Math.max(0, Math.ceil(kept.getBoundingClientRect().bottom + 6 - (first.getBoundingClientRect().top - had)));
    }
    var now = want ? want + 'px' : '';
    if (S.slot.style.paddingTop !== now) {
      S.slot.style.paddingTop = now;
      var b = S.layer.querySelector('.cw-vbracket'), vers = S.slot.querySelector('.cw-vers') || S.slot;
      if (b) b.style.height = Math.max(0, Math.round(vers.getBoundingClientRect().bottom - b.getBoundingClientRect().top - 6)) + 'px';
    }
  }
  // The kept words of the open passage, marked without touching the editor's nodes (CSS highlights).
  function highlightKept() {
    if (!global.CSS || !CSS.highlights || typeof global.Highlight !== 'function') return;
    CSS.highlights.delete('cw-version-kept');
    var p = S.open && passage(S.open); if (!p) return;
    var ranges = [];
    blocksOf(p).forEach(function (b) {
      var el = blockEl(b.id); if (!el) return;
      var span = S.spans[p.id], root = el.querySelector('.cw-mirror') || el;
      if (span.start <= b.start && span.end >= b.end) { var r = D.createRange(); r.selectNodeContents(root); ranges.push(r); return; }
      var rect = null, text = root.textContent || '';
      var plain = function (s) { var d = D.createElement('div'); d.innerHTML = Castor.md.renderInline(s); return d.textContent; };
      var want = plain(S.source.slice(Math.max(span.start, b.start), Math.min(span.end, b.end))).trim();
      var at = want ? text.indexOf(want) : -1;
      if (at < 0) return;
      var walker = D.createTreeWalker(root, 4), node, seen = 0, range = D.createRange(), started = false;
      while ((node = walker.nextNode())) {
        var n = node.nodeValue.length;
        if (!started && seen + n > at) { range.setStart(node, at - seen); started = true; }
        if (started && seen + n >= at + want.length) { range.setEnd(node, at + want.length - seen); ranges.push(range); break; }
        seen += n;
      }
      return rect;
    });
    if (ranges.length) CSS.highlights.set('cw-version-kept', new global.Highlight(ranges[0], ...ranges.slice(1)));
  }

  function provHtml(v) {
    var p = provOf(v); if (p.empty) return '<span class="cw-vprov"></span>';
    var whoWord = p.human && p.agent ? 'a person and an agent' : p.agent ? 'an agent' : 'a person';
    return '<span class="cw-vprov" data-vtip="Written by ' + whoWord + '">' + (p.human ? svg('pen', 'h') : '') + (p.agent ? svg('chip', 'g') : '') + '</span>';
  }
  function rendered(text) {
    text = String(text || '');
    if (!text.trim()) return '<em class="cw-vleft">Left out</em>';
    var md = Castor.md;
    return text.split(/\n{2,}/).map(function (part) { return md && md.renderInline ? md.renderInline(part) : esc(part); }).join('<br><br>');
  }
  function diffHtml(text, other, version) {
    var toks = wordsAgainst(text, other, creditMask(version.credit, text, version.kind));
    if (!text.trim()) return '<em class="cw-vleft">Left out</em>';
    return toks.map(function (t) { return t.word && t.changed ? '<span class="cw-vd ' + t.who + '">' + esc(t.text) + '</span>' : esc(t.text); }).join('');
  }
  function contextOf(p) {
    var span = S.spans[p.id]; if (!span) return null;
    var bs = blocksOf(p); if (bs.length !== 1) return null;
    var around = sentenceAround(S.source, span, bs[0]); if (!around) return null;
    var plain = function (s) { var d = D.createElement('div'); d.innerHTML = Castor.md.renderInline(s); return esc(d.textContent); };
    return { before: plain(S.source.slice(around.start, span.start)), after: plain(S.source.slice(span.end, around.end)) };
  }

  function noteHtml(t, tag) {
    var closed = !!t.done;
    var on = Array.isArray(t.on) ? 'on ' + t.on.map(function (s) { return letter(passage(t.passage), s); }).join(' and ') : t.on === 'all' ? 'on the passage' : '';
    return '<li class="cw-vnote' + (closed ? ' closed' : '') + '"><span class="who ' + (t.by === 'agent' ? 'g' : 'h') + '">' + esc(t.author) + '</span>' +
      (tag && on ? '<span class="on">' + esc(on) + '</span>' : '') + (closed && t.note ? '<span class="on">' + esc(t.note) + '</span>' : '') + '<p>' + esc(t.text) + '</p>' +
      (t.replies || []).map(function (r) { return '<p class="reply"><span class="who ' + (r.by === 'agent' ? 'g' : 'h') + '">' + esc(r.author) + '</span> ' + esc(r.text) + '</p>'; }).join('') + '</li>';
  }
  function composerHtml(p, on) {
    var d = S.draft; if (!d || d.passage !== p.id || d.on !== on) return '';
    var label = on === 'all' ? 'Comment on the passage' : 'Comment on ' + on.split(',').map(function (s) { return letter(p, s); }).join(' and ');
    return '<form class="cw-vcompose" data-passage="' + esc(p.id) + '"><textarea rows="2" aria-label="' + esc(label) + '" placeholder="' + esc(label) + '"></textarea><div class="row"><span class="hint">' + MOD + '↩ to post · Esc to cancel</span><button type="button" class="cw-vtext quiet" data-vt="cancelNote">Cancel</button><button type="submit" class="cw-vtext">Comment</button></div></form>';
  }
  function opsHtml(p, stem) {
    var L = letter(p, stem), n = threadsOn(p, stem).length;
    function b(act, icon, label, tip, keyName, danger) {
      return '<button type="button" class="cw-vicon sm' + (danger ? ' danger' : '') + '" data-vt="' + act + '" data-passage="' + esc(p.id) + '" data-stem="' + esc(stem) + '" aria-label="' + esc(label + ' ' + L) + '" data-vtip="' + esc(tip) + '"' + (keyName ? ' data-vkey="' + keyName + '"' : '') + '>' + svg(icon) + '<span class="lb">' + label + '</span></button>';
    }
    return '<div class="cw-vops" role="group" aria-label="Version ' + L + '">' +
      b('note', 'comment', 'Comment', 'Comment on ' + L) +
      b('hide', 'hide', 'Hide', 'Hide ' + L + ' from view (it stays a version)', 'H') +
      b('archive', 'archive', 'Archive', 'Archive ' + L + (n ? ' and its comments' : '') + ': out of the passage, restore any time') +
      b('del', 'bin', 'Delete', 'Delete ' + L + ' for good' + (n ? ' and close its ' + plural(n, 'comment') : '') + ' (Undo for a few seconds)', null, true) + '</div>';
  }
  function rowHtml(p, v, ctx) {
    var L = v.letter, ns = threadsOn(p, v.stem), talkOpen = S.talk[p.id + '/' + v.stem];
    var field = '<textarea class="cw-vfield" rows="1" spellcheck="true" data-passage="' + esc(p.id) + '" data-stem="' + esc(v.stem) + '" aria-label="Version ' + L + '" placeholder="Left out"' + (readOnly() ? ' readonly' : '') + '></textarea>';
    var shown = '<div class="cw-vshown" data-passage="' + esc(p.id) + '" data-stem="' + esc(v.stem) + '" tabindex="-1">' + rendered(textOf(p, v.stem)) + '</div>';
    var line = '<div class="cw-vline">' + (ctx && ctx.before ? '<span class="cw-vctx">' + ctx.before + '</span>' : '') + '<span class="cw-vwords">' + shown + field + '</span>' + (ctx && ctx.after ? '<span class="cw-vctx">' + ctx.after + '</span>' : '') + '</div>';
    var talk = (talkOpen && ns.length) || (S.draft && S.draft.passage === p.id && S.draft.on === v.stem)
      ? '<div class="cw-vtalk"><ul class="cw-vnotes">' + (talkOpen ? ns.map(function (t) { return noteHtml(t, Array.isArray(t.on) && t.on.length > 1); }).join('') : '') + '</ul>' + composerHtml(p, v.stem) + '</div>' : '';
    return '<div class="cw-vrow" data-stem="' + esc(v.stem) + '">' +
      '<div class="cw-vmg"><button type="button" class="cw-vletter" data-vt="keep" data-passage="' + esc(p.id) + '" data-stem="' + esc(v.stem) + '" aria-pressed="false" aria-label="Keep ' + L + '" data-vtip="Keep ' + L + ': make it the article’s text" data-vkey="' + MOD + '↩">' + L + '</button>' + provHtml(Object.assign({}, v, { text: textOf(p, v.stem) })) +
      (ns.length ? '<button type="button" class="cw-vnc" data-vt="talk" data-passage="' + esc(p.id) + '" data-stem="' + esc(v.stem) + '" aria-expanded="' + !!talkOpen + '" aria-label="' + plural(ns.length, 'comment') + ' on ' + L + '" data-vtip="' + (talkOpen ? 'Hide ' : 'Show ') + plural(ns.length, 'comment') + ' on ' + L + '">' + svg('comments') + '<span>' + ns.length + '</span></button>' : '') +
      '<span class="cw-vsaved" aria-live="polite"></span></div>' + line + talk + opsHtml(p, v.stem) + '</div>';
  }
  function ghostHtml(p, v, act, extra) {
    var n = threadsOn(p, v.stem).length, L = v.letter;
    var tip = act === 'show' ? 'Bring ' + L + ' back into view' : 'Restore ' + L + ' to the passage' + (n ? ' (with ' + plural(n, 'comment') + ')' : '');
    return '<div class="cw-vghost"><button type="button" class="cw-vghost-btn" data-vt="' + act + '" data-passage="' + esc(p.id) + '" data-stem="' + esc(v.stem) + '" aria-label="' + esc(tip) + '" data-vtip="' + esc(tip) + '"><span class="gl">' + svg(act === 'show' ? 'show' : 'restore') + '<b>' + L + '</b></span><span class="gt">' + esc(v.text.replace(/\s+/g, ' ') || 'Left out') + '</span>' + (n ? '<span class="gn">' + svg('comments') + n + '</span>' : '') + '</button>' + (extra || '') + '</div>';
  }
  function toolsHtml(p) {
    if (S.run) {
      var pair = pairOf(S.run);
      return '<div class="cw-vtools" role="toolbar" aria-label="Compare"><button type="button" class="cw-vicon" data-vt="stop" data-passage="' + esc(p.id) + '" aria-label="Stop comparing" data-vtip="Stop comparing" data-vkey="Esc">' + svg('stop') + '</button>' +
        '<span class="cw-vcount">' + svg('compare') + 'Which reads better? ' + (S.run.step + 1) + ' of ' + (S.run.ids.length - 1) + '</span>' +
        '<button type="button" class="cw-vicon" data-vt="same" data-passage="' + esc(p.id) + '" aria-label="They read the same" data-vtip="They read the same: keep ' + letter(p, S.run.champ) + ' and go on" data-vkey="=">' + svg('same') + '</button>' +
        '<button type="button" class="cw-vicon" data-vt="notePair" data-passage="' + esc(p.id) + '" data-stem="' + esc(pair.join(',')) + '" aria-label="Comment on ' + letter(p, pair[0]) + ' and ' + letter(p, pair[1]) + '" data-vtip="Comment on ' + letter(p, pair[0]) + ' and ' + letter(p, pair[1]) + ' together">' + svg('comment') + '</button></div>';
    }
    var all = live(p).length, arch = p.versions.filter(function (v) { return v.archived; }).length, pn = passageThreads(p).length, open = S.talk[p.id + '/all'];
    return '<div class="cw-vtools" role="toolbar" aria-label="Versions of this passage">' +
      '<button type="button" class="cw-vicon fold" data-vt="fold" data-passage="' + esc(p.id) + '" aria-label="Fold: show only the kept version" aria-expanded="true" data-vtip="Fold: show only the kept version" data-vkey="Esc">' + svg('fold') + '</button>' +
      '<span class="cw-vcount">' + svg('versions') + plural(all, 'version') + '</span>' +
      '<button type="button" class="cw-vicon" data-vt="add" data-passage="' + esc(p.id) + '" aria-label="New version" data-vtip="New version, starting as a copy of the kept one" data-vkey="N">' + svg('add') + '</button>' +
      '<button type="button" class="cw-vicon" data-vt="compare" data-passage="' + esc(p.id) + '" aria-label="Compare two at a time" data-vtip="Compare two at a time, A then B then C, until one is left" data-vkey="C"' + (inView(p).length < 2 ? ' disabled' : '') + '>' + svg('compare') + '</button>' +
      '<button type="button" class="cw-vicon' + (pn ? ' wide' : '') + '" data-vt="' + (pn ? 'talkAll' : 'noteAll') + '" data-passage="' + esc(p.id) + '" aria-expanded="' + !!open + '" aria-label="' + (pn ? plural(pn, 'comment') + ' on the passage' : 'Comment on the passage') + '" data-vtip="' + (pn ? (open ? 'Hide ' : 'Show ') + plural(pn, 'comment') + ' on the whole passage' : 'Comment on the whole passage (every version)') + '">' + svg(pn ? 'comments' : 'comment') + (pn ? '<span class="cw-vn">' + pn + '</span>' : '') + '</button>' +
      (arch ? '<button type="button" class="cw-vicon wide arch" data-vt="tray" data-passage="' + esc(p.id) + '" aria-expanded="' + !!S.tray[p.id] + '" aria-label="' + plural(arch, 'archived version') + '" data-vtip="' + (S.tray[p.id] ? 'Hide ' : 'Show ') + plural(arch, 'archived version') + '">' + svg('archive') + '<span class="cw-vn">' + arch + '</span></button>' : '') +
      '</div>' +
      ((open && pn) || (S.draft && S.draft.passage === p.id && S.draft.on === 'all') ? '<div class="cw-vtalk passage"><ul class="cw-vnotes">' + (open ? passageThreads(p).map(function (t) { return noteHtml(t, true); }).join('') : '') + '</ul>' +
        (S.draft && S.draft.passage === p.id && S.draft.on === 'all' ? composerHtml(p, 'all') : '<button type="button" class="cw-vtext cw-vmore" data-vt="noteAll" data-passage="' + esc(p.id) + '">' + svg('comment') + 'Comment on the passage</button>') + '</div>' : '');
  }
  function stackHtml(p) {
    var ctx = contextOf(p);
    if (S.run) {
      var pair = pairOf(S.run); if (!pair) return '';
      var one = function (stem, other, n) {
        var v = versionOf(p, stem), text = textOf(p, stem), ns = threadsOn(p, stem).filter(function (t) { return t.on.length === 1; });
        return '<div class="cw-vrow cw-vpick" data-stem="' + esc(stem) + '"><div class="cw-vmg"><button type="button" class="cw-vletter big" data-vt="pick" data-passage="' + esc(p.id) + '" data-stem="' + esc(stem) + '" aria-label="Prefer ' + v.letter + '" data-vtip="Prefer ' + v.letter + '" data-vkey="' + n + '">' + v.letter + (stem === p.kept ? svg('kept', 'cw-vck') : '') + '</button>' + provHtml(Object.assign({}, v, { text: text })) + '</div>' +
          '<div class="cw-vline" data-vt="pick" data-passage="' + esc(p.id) + '" data-stem="' + esc(stem) + '">' + (ctx && ctx.before ? '<span class="cw-vctx">' + ctx.before + '</span>' : '') + '<span class="cw-vwords">' + diffHtml(text, textOf(p, other), v) + '</span>' + (ctx && ctx.after ? '<span class="cw-vctx">' + ctx.after + '</span>' : '') + '</div>' +
          (ns.length ? '<ul class="cw-vnotes side">' + ns.map(function (t) { return noteHtml(t); }).join('') + '</ul>' : '') + '</div>';
      };
      var key2 = pair.join(','), pairNotes = threads().filter(function (t) { return t.passage === p.id && !t.done && Array.isArray(t.on) && t.on.length === 2 && t.on.indexOf(pair[0]) >= 0 && t.on.indexOf(pair[1]) >= 0; });
      return '<div class="cw-vers comparing">' + one(pair[0], pair[1], 1) + one(pair[1], pair[0], 2) + '</div>' +
        (pairNotes.length || (S.draft && S.draft.passage === p.id && S.draft.on === key2) ? '<div class="cw-vtalk"><ul class="cw-vnotes">' + pairNotes.map(function (t) { return noteHtml(t, true); }).join('') + '</ul>' + composerHtml(p, key2) + '</div>' : '');
    }
    var vis = inView(p).filter(function (v) { return v.stem !== p.kept; });
    var hidden = live(p).filter(function (v) { return v.hidden && v.stem !== p.kept; });
    var arch = p.versions.filter(function (v) { return v.archived; });
    var tray = S.tray[p.id] && arch.length ? '<div class="cw-vtray" aria-label="Archived versions"><p class="cw-vtray-h">Archived</p>' + arch.map(function (v) {
      // The tray is opened on purpose: an archived version's comments read right under it.
      var ns = threadsOn(p, v.stem);
      var talk = ns.length ? '<div class="cw-vtalk"><ul class="cw-vnotes">' + ns.map(function (t) { return noteHtml(t, Array.isArray(t.on) && t.on.length > 1); }).join('') + '</ul></div>' : '';
      return ghostHtml(p, v, 'restore', '<button type="button" class="cw-vicon sm danger" data-vt="del" data-passage="' + esc(p.id) + '" data-stem="' + esc(v.stem) + '" aria-label="Delete ' + v.letter + ' for good" data-vtip="Delete ' + v.letter + ' for good">' + svg('bin') + '</button>' + talk);
    }).join('') + '</div>' : '';
    var closed = passageThreads(p).filter(function (t) { return t.done; });
    return '<div class="cw-vers">' + vis.map(function (v) { return rowHtml(p, v, ctx); }).join('') +
      (hidden.length ? '<div class="cw-vghosts" aria-label="Hidden versions">' + hidden.map(function (v) { return ghostHtml(p, v, 'show'); }).join('') + '</div>' : '') + '</div>' + tray +
      (closed.length && !S.talk[p.id + '/all'] ? '' : '');
  }

  function renderStack() {
    var a = article(), p = S.open && passage(S.open);
    var bs = p ? blocksOf(p) : [];
    if (!p || !bs.length) {
      if (S.slot && S.slot.parentNode) S.slot.parentNode.removeChild(S.slot);
      if (S.tools && S.tools.parentNode) S.tools.parentNode.removeChild(S.tools);
      S.slot = S.tools = null;
      return;
    }
    var first = blockEl(bs[0].id), last = blockEl(bs[bs.length - 1].id);
    if (!first || !last) return;
    if (!S.tools) { S.tools = D.createElement('div'); S.tools.className = 'cw-versions-tools'; S.tools.setAttribute('data-castor-ui', 'versions'); S.tools.setAttribute('contenteditable', 'false'); wire(S.tools); }
    if (!S.slot) { S.slot = D.createElement('section'); S.slot.className = 'cw-versions-slot'; S.slot.setAttribute('data-castor-ui', 'versions'); S.slot.setAttribute('contenteditable', 'false'); wire(S.slot); }
    S.slot.setAttribute('aria-label', plural(live(p).length, 'version') + ' of one passage');
    S.slot.setAttribute('data-passage', p.id);
    S.slot.classList.toggle('comparing', !!S.run);
    S.slot.classList.toggle('inline', !!contextOf(p));
    // A field being typed in is carried over as it is: its words, caret and keyboard stay.
    var focused = D.activeElement && D.activeElement.classList && D.activeElement.classList.contains('cw-vfield') && S.slot.contains(D.activeElement) ? D.activeElement : null;
    var composing = D.activeElement && D.activeElement.closest && D.activeElement.closest('.cw-vcompose');
    var composerText = composing ? D.activeElement.value : null;
    var caret = focused ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] : null;
    S.tools.innerHTML = toolsHtml(p);
    S.slot.innerHTML = stackHtml(p);
    Array.prototype.forEach.call(S.slot.querySelectorAll('.cw-vfield'), function (ta) {
      var pp = passage(ta.dataset.passage);
      if (focused && focused.dataset.stem === ta.dataset.stem && focused.dataset.passage === ta.dataset.passage) {
        // Taken out of the page with the old stack, it lost the focus: it gets it back, caret and all.
        ta.parentNode.replaceChild(focused, ta);
        var row = focused.closest('.cw-vrow'); if (row) row.classList.add('editing');
        focused.focus({ preventScroll: true });
        try { focused.setSelectionRange(caret[0], caret[1], caret[2] || 'none'); } catch (e) { /* not a text field */ }
        return;
      }
      ta.value = textOf(pp, ta.dataset.stem);
    });
    Array.prototype.forEach.call(D.querySelectorAll('.cw-vcompose textarea'), function (ta) {
      if (S.draft) ta.value = composerText != null ? composerText : S.draft.text || '';
      if (composing) { ta.focus({ preventScroll: true }); try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (e) { /* not a text field */ } }
    });
    if (first.previousSibling !== S.tools) first.parentNode.insertBefore(S.tools, first);
    var after = last.nextSibling;
    while (after && after.getAttribute && after.getAttribute('data-castor-ui') === 'thread-slot') after = after.nextSibling;
    if (S.slot.previousSibling !== last && !(last.nextSibling && last.nextSibling.getAttribute && last.nextSibling.getAttribute('data-castor-ui') === 'thread-slot' && S.slot.previousSibling && S.slot.previousSibling.getAttribute && S.slot.previousSibling.getAttribute('data-castor-ui') === 'thread-slot')) last.parentNode.insertBefore(S.slot, after);
    sizeFields();
  }
  function sizeFields() {
    if (!S.slot) return;
    Array.prototype.forEach.call(S.slot.querySelectorAll('.cw-vfield'), function (ta) { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; });
  }
  function paintBusy() { var a = article(); if (a) a.toggleAttribute('data-versions-busy', !!(S.busy || S.picking)); }
  function paintSaved(passageId, stem, state) {
    if (!S.slot) return;
    var row = S.slot.querySelector('.cw-vrow[data-stem="' + stem + '"] .cw-vsaved');
    if (!row) return;
    row.textContent = state === 'saving' ? 'Saving' : state === 'waiting' ? 'On this device' : state === 'error' ? 'Not saved yet' : '';
    row.setAttribute('data-state', state);
  }
  function focusSel(selector) {
    global.setTimeout(function () { var el = D.querySelector('.cw-versions-tools ' + selector + ', .cw-versions-slot ' + selector + ', .cw-versions-layer ' + selector); if (el) el.focus({ preventScroll: true }); }, 0);
  }
  function focusField(passageId, stem, caret) {
    global.setTimeout(function () {
      var row = S.slot && S.slot.querySelector('.cw-vrow[data-stem="' + stem + '"]'); if (!row) return;
      row.classList.add('editing');
      var ta = row.querySelector('.cw-vfield'); if (!ta) return;
      ta.focus({ preventScroll: true });
      var at = caret === 'end' || caret == null ? ta.value.length : caret;
      try { ta.setSelectionRange(at, at); } catch (e) { /* not a text field */ }
      var r = ta.getBoundingClientRect();
      if (r.top < 80 || r.bottom > (global.innerHeight || 800) - 80) ta.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' });
      sizeFields();
    }, 0);
  }
  function flash() {
    if (reduced() || !S.slot) return;
    var el = S.slot.querySelector('.cw-vpick:last-child');
    if (el && el.animate) el.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }

  /* ------------------------------------------------------------------ events */

  function wire(root) {
    root.addEventListener('click', onClick);
    root.addEventListener('submit', function (e) { if (e.target.closest('.cw-vcompose')) { e.preventDefault(); postNote(); } });
    root.addEventListener('input', function (e) {
      var t = e.target;
      if (t.matches('.cw-vcompose textarea')) { if (S.draft) { S.draft.text = t.value; write(COMPOSER, { path: S.path, passage: S.draft.passage, on: S.draft.on, text: t.value }); } return; }
      if (!t.matches('.cw-vfield')) return;
      var p = passage(t.dataset.passage), stem = t.dataset.stem; if (!p) return;
      t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px';
      // "Makes a new version": the first key in a version made before this visit makes a copy that
      // takes the words; the version typed in stays as it was. Keys typed while the copy is being made
      // stay in this field and on this device (the journal, as a new version), then move to the copy.
      var fk = key(p.id, stem), fjk = jkey(p.id, stem) + '#fork';
      if (S.forking[fk]) { S.forking[fk].text = t.value; rememberFork(p, stem, t.value); return; }
      if (prefs().fork && !S.born[fk]) {
        var was = textOf(p, stem), path = S.path;
        S.forking[fk] = { text: t.value, first: t.value };
        rememberFork(p, stem, t.value);
        call({ action: 'add', passage: p.id, from: stem, text: t.value }, path).then(function (body) {
          var latest = S.forking[fk].text, first = S.forking[fk].first;
          delete S.forking[fk];
          forget(fjk);
          var sha = shaIn(body.versions, p.id, body.stem);
          if (S.path !== path) {
            // Another article is open: the later words go to the new version from the journal.
            if (latest !== first) { rememberAt(path, p.id, body.stem, latest, sha, false); send(jkey(p.id, body.stem, path)).catch(function () { /* waits */ }); }
            return;
          }
          S.born[key(p.id, body.stem)] = true;
          t.value = was;
          adoptQuietly(body.versions);
          var np = passage(p.id), nv = np && versionOf(np, body.stem);
          if (nv && latest !== nv.text) { S.local[key(p.id, body.stem)] = latest; typed(np, body.stem, latest); render(); }
          focusField(p.id, body.stem, 'end');
          toast('Typing made a new version, ' + letter(np, body.stem) + '. ' + letter(np, stem) + ' stays as it was.', null);
        }).catch(function (err) {
          // Still on this device: the journal sends it as a new version on the next load or connection.
          delete S.forking[fk];
          if (S.path === path) toast(err.message, null);
        });
        return;
      }
      typed(p, stem, t.value);
    });
    root.addEventListener('focusin', function (e) {
      var t = e.target;
      if (t.matches && t.matches('.cw-vfield')) t.closest('.cw-vrow').classList.add('editing');
    });
    root.addEventListener('focusout', function (e) {
      var t = e.target;
      if (!(t.matches && t.matches('.cw-vfield'))) return;
      var row = t.closest('.cw-vrow');
      global.setTimeout(function () {
        if (row && !row.contains(D.activeElement)) {
          row.classList.remove('editing');
          var p = passage(t.dataset.passage); if (!p) return;
          var shown = row.querySelector('.cw-vshown'); if (shown) shown.innerHTML = rendered(textOf(p, t.dataset.stem));
          send(jkey(p.id, t.dataset.stem)).catch(function () { /* waits in the journal */ });
          schedulePaint();
        }
      }, 0);
    });
    root.addEventListener('mousedown', function (e) {
      var button = e.target.closest && e.target.closest('button[data-vt]');
      var row = button && button.closest('.cw-vrow');
      var field = D.activeElement;
      // WebKit can blur a field without focusing the button. Keep the compact row
      // from collapsing under the press before the click reaches its action.
      if (row && field && field.matches('.cw-vfield') && row.contains(field)) {
        e.preventDefault();
        return;
      }
      var shown = e.target.closest && e.target.closest('.cw-vshown');
      if (!shown || readOnly() || e.target.closest('a')) return;
      e.preventDefault();
      focusField(shown.dataset.passage, shown.dataset.stem, caretFromPoint(shown, e.clientX, e.clientY));
    });
    root.addEventListener('keydown', onKey);
  }
  // Where in the field a press on the drawn words lands: the drawn words counted up to the press,
  // then the same count of words' characters in the field's text.
  function caretFromPoint(shown, x, y) {
    var ta = shown.parentNode.querySelector('.cw-vfield'), text = ta ? ta.value : '';
    var range = D.caretRangeFromPoint ? D.caretRangeFromPoint(x, y) : null, plainAt = null;
    if (!range && D.caretPositionFromPoint) { var pos = D.caretPositionFromPoint(x, y); if (pos) { range = D.createRange(); range.setStart(pos.offsetNode, pos.offset); } }
    if (range && shown.contains(range.startContainer)) { var r = D.createRange(); r.setStart(shown, 0); r.setEnd(range.startContainer, range.startOffset); plainAt = r.toString().length; }
    if (plainAt == null) return 'end';
    var plain = shown.textContent, i = 0, j = 0;
    while (i < plainAt && j < text.length) { if (text.charAt(j) === plain.charAt(i)) i++; j++; }
    return j;
  }
  function onClick(e) {
    var b = e.target.closest && e.target.closest('[data-vt]');
    if (!b || b.disabled) return;
    if (tip.suppress) { tip.suppress = false; e.preventDefault(); e.stopPropagation(); return; }
    if (b.closest('.cw-vpick') && (e.target.closest('a') || e.target.closest('.cw-vnotes'))) return;
    var sel = global.getSelection && global.getSelection();
    if (b.classList.contains('cw-vline') && sel && !sel.isCollapsed) return;
    e.preventDefault(); e.stopPropagation();
    var id = b.dataset.passage, stem = b.dataset.stem, t = b.dataset.vt;
    hideTip();
    if (t === 'lost' || t === 'leaveLost') {
      S.lostOpen = t === 'lost' && !S.lostOpen;
      S.lostPick = null;
      renderLost();
      return focusLost('[data-vt="lost"]');
    }
    if (t === 'pickLost') {
      S.lostPick = S.lostPick === id ? null : id;
      renderLost();
      return focusLost(S.lostPick && S.lostEl.querySelector('.cw-vlost-pick') ? '.cw-vlost-pick' : '[data-vt="pickLost"][data-passage="' + id + '"]');
    }
    if (t === 'archiveLost' || t === 'restoreLost') return archiveLost(id, t === 'archiveLost');
    if (t === 'open') return A.open(id);
    if (t === 'fold') return A.fold(id);
    if (t === 'add') return A.add(id);
    if (t === 'compare') return A.compare(id);
    if (t === 'keep') return A.keep(id, stem);
    if (t === 'kept') return;
    if (t === 'hide') return A.hide(id, stem, true);
    if (t === 'show') return A.hide(id, stem, false);
    if (t === 'archive') return A.archive(id, stem, true);
    if (t === 'restore') return A.archive(id, stem, false);
    if (t === 'del') return A.del(id, stem);
    if (t === 'pick') return A.pick(id, stem);
    if (t === 'same') return A.pick(id, 'same');
    if (t === 'stop') return A.stop();
    if (t === 'tray') return A.tray(id);
    if (t === 'talk') return A.talk(id, stem);
    if (t === 'talkAll') return A.talk(id, 'all');
    if (t === 'note') return A.note(id, stem);
    if (t === 'noteAll') return A.note(id, 'all');
    if (t === 'notePair') return A.note(id, stem);
    if (t === 'cancelNote') return A.cancelNote();
  }
  function onKey(e) {
    var mod = e.metaKey || e.ctrlKey, t = e.target;
    if (t.closest && t.closest('.cw-versions-lost')) return;
    if (t.matches && t.matches('.cw-vcompose textarea')) {
      if (e.key === 'Escape') { e.preventDefault(); A.cancelNote(); }
      else if (mod && e.key === 'Enter') { e.preventDefault(); postNote(); }
      e.stopPropagation();
      return;
    }
    if (t.matches && t.matches('.cw-vfield')) {
      var p = passage(t.dataset.passage), stem = t.dataset.stem;
      e.stopPropagation();
      if (e.altKey && e.key === 'Enter') { e.preventDefault(); A.add(p.id, stem); }
      else if (mod && e.key === 'Enter') { e.preventDefault(); A.keep(p.id, stem); }
      else if (e.key === 'Escape') { e.preventDefault(); t.blur(); var l = S.slot.querySelector('.cw-vrow[data-stem="' + stem + '"] .cw-vletter'); if (l) l.focus({ preventScroll: true }); }
      return;
    }
    if (mod || e.altKey) return;
    var id = S.open; if (!id) return;
    if (S.run) {
      var pair = pairOf(S.run); if (!pair) return;
      if (e.key === '1' || e.key === 'ArrowUp') { e.preventDefault(); A.pick(id, pair[0]); }
      else if (e.key === '2' || e.key === 'ArrowDown') { e.preventDefault(); A.pick(id, pair[1]); }
      else if (e.key === '=') { e.preventDefault(); A.pick(id, 'same'); }
      else if (e.key === 'Escape') { e.preventDefault(); A.stop(); }
      return;
    }
    var row = t.closest && t.closest('.cw-vrow');
    if (e.key === 'n' || e.key === '+') { e.preventDefault(); A.add(id); }
    else if (e.key === 'c') { e.preventDefault(); A.compare(id); }
    else if (e.key === 'h' && row) { e.preventDefault(); A.hide(id, row.dataset.stem, true); }
    else if (e.key === 'Escape') { e.preventDefault(); A.fold(id); }
  }
  // Alt/Option+Return anywhere in the article: a new version of the selected words, or of the
  // passage the caret is in.
  function onDocumentKey(e) {
    if (!(e.altKey && e.key === 'Enter') || e.metaKey || e.ctrlKey || !available() || readOnly()) return;
    var t = e.target;
    if (t.closest && t.closest('.cw-versions-slot, .cw-versions-tools, textarea, input, [popover]') && !(t.closest('.cw-edit'))) return;
    var page = article(); if (!page || !(page.contains(t) || t === D.body)) return;
    if (fromSelection()) { e.preventDefault(); e.stopPropagation(); return; }
    var p = passageAtCaret();
    if (p) { e.preventDefault(); e.stopPropagation(); A.add(p.id, null, turnOn()); }
  }
  function onLayerKey(e) {
    var b = e.target.closest && e.target.closest('.cw-vmark');
    if (b && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); A.open(b.dataset.passage); }
  }

  /* ------------------------------------------------------------------ tooltips */

  var tip = { el: null, t: 0, target: null, press: 0, suppress: false, keys: false };
  function tipEl() {
    if (!tip.el) { tip.el = D.createElement('div'); tip.el.id = 'cw-vtip'; tip.el.setAttribute('role', 'tooltip'); tip.el.setAttribute('data-castor-ui', 'versions-tip'); D.body.appendChild(tip.el); }
    return tip.el;
  }
  function showTip(target) {
    var text = target.getAttribute('data-vtip'); if (!text) return;
    var el = tipEl(); tip.target = target;
    el.innerHTML = '<span>' + esc(text) + '</span>' + (target.dataset.vkey && !phone() ? '<kbd>' + esc(target.dataset.vkey) + '</kbd>' : '');
    el.classList.add('on');
    var r = target.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight;
    var x = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, (global.innerWidth || 1024) - w - 8));
    var y = r.top - h - 8, below = false; if (y < 56) { y = r.bottom + 8; below = true; }
    el.style.left = Math.round(x) + 'px'; el.style.top = Math.round(y) + 'px'; el.setAttribute('data-below', String(below));
    target.setAttribute('aria-describedby', 'cw-vtip');
  }
  function hideTip() {
    global.clearTimeout(tip.t);
    if (tip.el) tip.el.classList.remove('on');
    if (tip.target) tip.target.removeAttribute('aria-describedby');
    tip.target = null;
  }
  function tipTarget(e) { var t = e.target.closest && e.target.closest('[data-vtip]'); return t && t.closest('.cw-versions-tools, .cw-versions-slot, .cw-versions-layer, .cw-versions-lost') ? t : null; }
  function wireTips() {
    D.addEventListener('keydown', function (e) { if (e.key === 'Tab' || /^Arrow/.test(e.key)) tip.keys = true; if (e.key === 'Escape' && tip.el && tip.el.classList.contains('on')) hideTip(); }, true);
    D.addEventListener('pointerdown', function (e) {
      tip.keys = false;
      if (e.pointerType !== 'touch') { if (!tipTarget(e)) hideTip(); return; }
      var t = tipTarget(e); hideTip(); if (!t) return;
      tip.press = global.setTimeout(function () { showTip(t); tip.suppress = true; if (global.navigator.vibrate) global.navigator.vibrate(8); global.setTimeout(hideTip, 2600); }, 480);
    }, true);
    ['pointerup', 'pointercancel'].forEach(function (n) { D.addEventListener(n, function (e) { if (e.pointerType === 'touch') global.clearTimeout(tip.press); }, true); });
    D.addEventListener('pointermove', function (e) { if (e.pointerType === 'touch' && Math.abs(e.movementX) + Math.abs(e.movementY) > 6) global.clearTimeout(tip.press); }, true);
    D.addEventListener('pointerover', function (e) {
      if (e.pointerType === 'touch') return;
      var t = tipTarget(e); if (!t || t === tip.target) return;
      global.clearTimeout(tip.t); tip.t = global.setTimeout(function () { showTip(t); }, tip.el && tip.el.classList.contains('on') ? 60 : 380);
    });
    D.addEventListener('pointerout', function (e) {
      if (e.pointerType === 'touch') return;
      var t = tipTarget(e); if (!t) return;
      if (e.relatedTarget && (t.contains(e.relatedTarget) || (tip.el && tip.el.contains(e.relatedTarget)))) return;
      global.clearTimeout(tip.t); tip.t = global.setTimeout(hideTip, 120);
    });
    D.addEventListener('focusin', function (e) { var t = tipTarget(e); if (t && tip.keys) { global.clearTimeout(tip.t); showTip(t); } else if (!t) hideTip(); });
    D.addEventListener('contextmenu', function (e) { if (tipTarget(e) && global.matchMedia && global.matchMedia('(pointer: coarse)').matches) e.preventDefault(); });
    global.addEventListener('scroll', function () { if (tip.target && !tip.keys) hideTip(); }, { passive: true, capture: true });
  }

  /* -------------------------------------------------------------- the message */

  var toastTimer = 0, toastEl = null, undoFn = null;
  function toast(message, undo) {
    if (!toastEl) {
      toastEl = D.createElement('div'); toastEl.className = 'cw-vtoast'; toastEl.setAttribute('role', 'status'); toastEl.setAttribute('aria-live', 'polite');
      toastEl.setAttribute('data-castor-ui', 'versions-toast');
      toastEl.addEventListener('click', function (e) {
        if (!e.target.closest('[data-vundo]')) return;
        var f = undoFn; undoFn = null; toastEl.classList.remove('on'); if (f) f();
      });
      D.body.appendChild(toastEl);
    }
    // Undo acts on the article it came from, and only while it is open.
    var from = S.path;
    undoFn = undo ? function () { if (S.path === from) undo(); else toast('That was in another article: open it again to undo.', null); } : null;
    toastEl.innerHTML = '<span>' + esc(message) + '</span>' + (undo ? '<button type="button" class="cw-vtext" data-vundo>Undo</button>' : '');
    toastEl.classList.add('on');
    S.message = message;
    global.clearTimeout(toastTimer);
    toastTimer = global.setTimeout(function () { toastEl.classList.remove('on'); undoFn = null; }, undo ? 6000 : 4200);
  }

  /* ------------------------------------------------------------- Settings */

  function paintSettings() {
    var on = shown(), sw0 = D.getElementById('set-versions');
    if (sw0 && sw0.checked !== on) sw0.checked = on;
    var hint = D.getElementById('set-versions-hint');
    if (hint) {
      var waiting = S.data && S.data.path === S.path ? passages().length : 0;
      // Off, nothing is invisible for ever: the switch says how many passages here have versions.
      hint.textContent = 'Show other wordings of a passage beside it.' + (!on && waiting ? '\n' + (waiting === 1 ? '1 passage in this article has' : waiting + ' passages in this article have') + ' versions.' : '');
    }
    // The settings of versions show only while versions do.
    ['set-version-typing', 'set-version-liked', 'set-version-download', 'set-nav-set-version-typing'].forEach(function (id) {
      var el = D.getElementById(id), row = el && (el.classList.contains('set-row') ? el : el.closest && el.closest('.set-row'));
      if (row && row.hidden === on) row.hidden = !on;
    });
    var sel = D.getElementById('set-version-typing'); if (sel && sel.value !== (prefs().fork ? 'fork' : 'change')) sel.value = prefs().fork ? 'fork' : 'change';
    var sw = D.getElementById('set-version-liked'); if (sw) sw.checked = !!prefs().liked;
    var n = choicesCount(), count = D.getElementById('set-version-choices');
    if (count) count.textContent = (S.data ? plural(n, 'choice') + ' saved in this article' : 'Open an article to see its choices');
    var dl = D.getElementById('set-version-download'); if (dl) dl.disabled = !prefs().liked || !n;
  }
  function choicesCount() { return passages().reduce(function (n, p) { return n + (p.choices || []).length; }, 0); }
  function wireSettings() {
    var sw0 = D.getElementById('set-versions');
    if (sw0 && !sw0._versions) { sw0._versions = true; sw0.addEventListener('change', function () { setShown(!!sw0.checked); }); }
    var sel = D.getElementById('set-version-typing');
    if (sel && !sel._versions) { sel._versions = true; sel.addEventListener('change', function () { setPref('fork', sel.value === 'fork'); S.born = {}; S.forkedKept = {}; paintSettings(); }); }
    var sw = D.getElementById('set-version-liked');
    if (sw && !sw._versions) { sw._versions = true; sw.addEventListener('change', function () { setPref('liked', !!sw.checked); paintSettings(); }); }
    var dl = D.getElementById('set-version-download');
    if (dl && !dl._versions) { dl._versions = true; dl.addEventListener('click', download); }
    paintSettings();
  }
  /* What the writer liked, passage by passage, for the writing skill: only on this device, only
     when the switch is on. Built from the choices saved with each passage. */
  function liked() {
    var title = (S.data && S.data.title) || S.path;
    return {
      format: 'descant.what-i-liked.v1', article: S.path, title: title, exportedAt: new Date().toISOString(),
      purpose: 'What the writer preferred, passage by passage, so a writing skill learns what they like. Individual decisions in context, not general rules.',
      passages: passages().filter(function (p) { return (p.choices || []).length; }).map(function (p) {
        var span = S.spans[p.id];
        var wins = {}, seen = {};
        (p.choices || []).forEach(function (c) {
          seen[c.a] = (seen[c.a] || 0) + 1; if (c.b) seen[c.b] = (seen[c.b] || 0) + 1;
          if (c.kind === 'over') wins[c.a] = (wins[c.a] || 0) + 1;
        });
        return {
          passage: p.id,
          before: span ? S.source.slice(Math.max(0, span.start - 80), span.start) : p.anchor.prefix,
          after: span ? S.source.slice(span.end, span.end + 80) : p.anchor.suffix,
          kept: { version: letter(p, p.kept), wording: keptText(p), by: (versionOf(p, p.kept) || {}).by },
          versions: p.versions.map(function (v) { return { version: v.letter, wording: textOf(p, v.stem), by: v.by, preferred: wins[v.stem] || 0, compared: seen[v.stem] || 0, archived: !!v.archived }; }),
          choices: (p.choices || []).map(function (c) { return { at: c.at, kind: c.kind, a: letter(p, c.a), b: c.b ? letter(p, c.b) : null }; })
        };
      })
    };
  }
  function download() {
    if (!prefs().liked) return false;
    var blob = new global.Blob([JSON.stringify(liked(), null, 2)], { type: 'application/json' });
    var a = D.createElement('a'); a.href = global.URL.createObjectURL(blob); a.download = 'descant-what-i-liked.json';
    D.body.appendChild(a); a.click(); a.remove();
    global.setTimeout(function () { global.URL.revokeObjectURL(a.href); }, 1000);
    return true;
  }

  /* ------------------------------------------------------------------ mount */

  // The app mounts this with its modules, once its bus exists and the first article is drawn.
  function mount() {
    if (S.mounted || reviewing()) return;
    S.mounted = true;
    var bus = Castor.bus;
    if (bus && bus.on) {
      bus.on('piece:open', function () { load(); });
      bus.on('piece:opened', function () { if (articlePath() !== S.path) load(); });
      bus.on('doc:change', function (p) { if (S.data && p && typeof p.source === 'string') { if (articlePath() !== S.path) return; onDocChange(p); } });
      bus.on('editor:paint', schedulePaint);
      bus.on('layout', schedulePaint);
      bus.on('who:set', function () { S.born = {}; });
      bus.on('live:reload', function () { global.setTimeout(function () { if (articlePath() !== S.path) load(); else { respan(); render(); } }, 0); });
      bus.on('piece:saved', function (e) { if (e && e.path === S.path) scheduleAnchor(); });
      bus.on('save:state', function () { if (S.lost.map(passage).some(recoverable)) scheduleRecovery(); });
    }
    // On the window, so it comes before the editor's own keys: its Enter over selected words replaces them.
    global.addEventListener('keydown', onDocumentKey, true);
    D.addEventListener('keydown', function (e) { if (e.target.closest && e.target.closest('.cw-versions-layer')) onLayerKey(e); });
    global.addEventListener('resize', schedulePaint);
    global.addEventListener('online', function () { if (!S.data || S.fetched !== S.path || S.lost.length) load(); else replayJournal(); });
    if (D.fonts && D.fonts.ready) D.fonts.ready.then(schedulePaint);
    wireTips();
    wireSettings();
    var C = Castor.commands;
    if (C && C.register) C.register({ id: 'view.versions', title: 'Versions', hint: 'show or hide other wordings of a passage beside it', section: 'View',
      run: function () { setShown(!shown()); } });
    var draft = read(COMPOSER, null);
    if (draft && draft.text) S.draft = { passage: draft.passage, on: draft.on, text: draft.text, path: draft.path };
    global.setTimeout(load, 0);
  }

  Castor.versions = {
    _pure: pure,
    mount: mount,
    available: function () { return available() && !readOnly(); },
    fromSelection: fromSelection,
    shown: shown,
    setShown: setShown,
    hasPendingWords: hasPendingWords,
    load: load,
    render: render,
    open: function (id) { A.open(id); },
    state: function () { return { shown: shown(), path: S.path, open: S.open, comparing: !!S.run, passages: passages().map(function (p) { return { id: p.id, kept: p.kept, span: S.spans[p.id] || null, versions: p.versions.map(function (v) { return v.letter + (v.hidden ? '-hidden' : '') + (v.archived ? '-archived' : ''); }) }; }), lost: S.lost.slice(), message: S.message, journal: Object.keys(journal()).length }; },
    liked: liked
  };
})(typeof window !== 'undefined' ? window : globalThis);

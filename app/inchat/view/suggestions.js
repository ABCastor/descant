/* Descant in the chat: an assistant's suggested edits, shown the way Descant shows another hand's words.
   Each pending suggestion paints its words in the page (the agent's teal, under the words it would change) and
   has a card in the Suggestions panel: the cut words with a faint strike, the new words washed in teal, the
   assistant's one-line reason, then Accept and Reject. Accept replaces the words in the editor itself
   (Castor.editor.replaceBlock, so Undo takes it back) and hands the decision to the bridge, which saves it.
   Runs after the engine, as the bridge loads it. Nothing here talks to the chat: the bridge does. */
(function (global) {
  'use strict';
  var Castor = global.Castor || (global.Castor = {});
  var S = { list: [], decide: null, body: null, busy: {}, failed: {}, paintQueued: false };
  var KEY = 'inchat-suggest';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  /* What the words read as on the page: the Markdown marks the reader never sees taken out. */
  function plain(md) { return String(md || '').replace(/\*\*|__|==|~~|`|(^|[^\\])[*_]/g, '$1'); }
  function pending() { return S.list.filter(function (s) { return s.status === 'pending'; }); }

  /* The block and place in its Markdown where the suggestion's words are, or null when they are gone. */
  function locate(s) {
    if (!(Castor.editor && Castor.editor.getBlocks)) return null;
    var hits = [];
    Castor.editor.getBlocks().forEach(function (b) {
      if (b.type === 'frontmatter') return;
      for (var i = b.source.indexOf(s.quote); i >= 0; i = b.source.indexOf(s.quote, i + 1)) hits.push({ b: b, i: i });
    });
    var fits = hits.filter(function (h) {
      return h.b.source.slice(Math.max(0, h.i - s.prefix.length), h.i) === s.prefix.slice(-h.i || undefined) &&
        h.b.source.slice(h.i + s.quote.length, h.i + s.quote.length + s.suffix.length) === s.suffix.slice(0, Math.max(0, h.b.source.length - h.i - s.quote.length));
    });
    var h = fits.length === 1 ? fits[0] : hits.length === 1 ? hits[0] : null;
    return h ? { blockId: h.b.id, start: h.i, end: h.i + s.quote.length, source: h.b.source } : null;
  }

  /* ---- the words in the page ---------------------------------------------------------------- */
  function paint() {
    S.paintQueued = false;
    if (!(global.CSS && CSS.highlights && typeof global.Highlight === 'function')) return;
    var page = document.getElementById('page-article');
    var ranges = [];
    if (page) {
      var nodes = [], text = '';
      var walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT, {
        acceptNode: function (n) { return n.parentElement && n.parentElement.closest('.cw-edit, script, style, [data-castor-ui]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT; }
      });
      for (var n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push({ node: n, at: text.length }); text += n.nodeValue; }
      pending().forEach(function (s) {
        var words = plain(s.quote);
        var at = words ? text.indexOf(words) : -1;
        if (at < 0) return;
        var r = rangeAt(nodes, at, at + words.length);
        if (r) ranges.push(r);
      });
    }
    if (ranges.length) CSS.highlights.set(KEY, new Highlight(...ranges));
    else CSS.highlights.delete(KEY);
  }
  function rangeAt(nodes, start, end) {
    var s = null, e = null;
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i], len = n.node.nodeValue.length;
      if (!s && start >= n.at && start <= n.at + len) s = { node: n.node, off: start - n.at };
      if (!e && end >= n.at && end <= n.at + len) e = { node: n.node, off: end - n.at };
    }
    if (!s || !e) return null;
    var r = document.createRange();
    try { r.setStart(s.node, s.off); r.setEnd(e.node, e.off); } catch (err) { return null; }
    return r;
  }
  function queuePaint() {
    if (S.paintQueued) return;
    S.paintQueued = true;
    (global.requestAnimationFrame || setTimeout)(paint);
  }

  /* ---- the panel ------------------------------------------------------------------------------ */
  function card(s) {
    var gone = s.status === 'pending' && !(s.serverAnchored ?? !!locate(s));
    var by = String(s.by || 'assistant').replace(/[-_]?ai$/i, '');
    var who = esc(by.charAt(0).toUpperCase() + by.slice(1));
    var initial = esc(by.replace(/[^A-Za-z]/g, '').charAt(0).toUpperCase() || 'A');
    var head = '<div class="inchat-sg-head"><span class="inchat-sg-who" aria-hidden="true">' + initial + '</span><span class="inchat-sg-by">' + who + '</span>' +
      (s.status !== 'pending' ? '<span class="inchat-sg-state">' + (s.status === 'accepted' ? 'Accepted' : 'Rejected') + '</span>' : '') + '</div>';
    var change = '<p class="inchat-sg-change">' + (s.quote ? '<del>' + esc(plain(s.quote)) + '</del>' : '') + (s.quote && s.replace ? ' ' : '') + (s.replace ? '<ins>' + esc(plain(s.replace)) + '</ins>' : '') + '</p>';
    var note = s.note ? '<p class="inchat-sg-note">' + esc(s.note) + '</p>' : '';
    var problem = S.failed[s.id] ? '<p class="inchat-sg-problem" role="status">' + esc(S.failed[s.id]) + '</p>' : gone ? '<p class="inchat-sg-problem">Its words are no longer in the text.</p>' : '';
    var busy = S.busy[s.id];
    var actions = s.status !== 'pending' ? '' : '<div class="inchat-sg-actions">' +
      (gone ? '' : '<button type="button" class="word inchat-sg-accept" data-sg-act="accept"' + (busy ? ' disabled aria-busy="true"' : '') + '>' + (busy === 'accept' ? 'Accepting…' : 'Accept') + '</button>') +
      '<button type="button" class="word inchat-sg-reject" data-sg-act="reject"' + (busy ? ' disabled aria-busy="true"' : '') + '>' + (busy === 'reject' ? 'Rejecting…' : gone ? 'Dismiss' : 'Reject') + '</button></div>';
    return '<article class="inchat-sg" data-sg="' + esc(s.id) + '" data-state="' + esc(s.status) + '" tabindex="-1">' + head + change + note + problem + actions + '</article>';
  }

  function render() {
    queuePaint();
    count();
    if (!S.body) return;
    var open = pending(), decided = S.list.filter(function (s) { return s.status !== 'pending'; });
    var html = open.length ? open.map(card).join('') : '<p class="inchat-sg-empty">No suggestions waiting. When your assistant suggests an edit, it appears here to accept or reject.</p>';
    if (decided.length) html += '<details class="inchat-sg-decided"><summary>' + decided.length + ' decided</summary>' + decided.map(card).join('') + '</details>';
    var keep = S.body.querySelector('details.inchat-sg-decided');
    var wasOpen = keep && keep.open;
    S.body.innerHTML = html;
    if (wasOpen) S.body.querySelector('details.inchat-sg-decided').open = true;
  }

  function count() {
    var word = document.getElementById('inchat-suggestions-word');
    if (!word) return;
    var n = pending().length;
    var c = word.querySelector('.count');
    if (c) c.textContent = n ? String(n) : '';
    word.hidden = !S.list.length;
    word.setAttribute('aria-label', n ? 'Suggestions, ' + n + ' waiting' : 'Suggestions');
  }

  function act(id, what) {
    var s = S.list.filter(function (x) { return x.id === id; })[0];
    if (!s || s.status !== 'pending' || S.busy[id] || !S.decide) return;
    delete S.failed[id];
    var edit = null;
    if (what === 'accept') {
      var at = locate(s);
      if (!(s.serverAnchored ?? !!at)) { S.failed[id] = 'Its words are no longer in the text.'; render(); return; }
      if (at) edit = function () {
        // The editor's own replacement: one undo step, and the save follows the editor's text.
        return Castor.editor.replaceBlock(at.blockId, at.source.slice(0, at.start) + s.replace + at.source.slice(at.end));
      };
    }
    S.busy[id] = what;
    render();
    Promise.resolve(S.decide(s, what === 'accept' ? 'accepted' : 'rejected', edit)).then(function (ok) {
      delete S.busy[id];
      if (ok) s.status = what === 'accept' ? 'accepted' : 'rejected';
      else S.failed[id] = 'Not saved yet. Your text is kept here; try again in a moment.';
      render();
    }, function (err) {
      delete S.busy[id];
      S.failed[id] = (err && err.message) || 'Not saved yet. Try again in a moment.';
      render();
    });
  }

  function mount(root) {
    S.body = root;
    root.classList.add('inchat-sg-panel');
    root.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[data-sg-act]');
      var c = e.target.closest && e.target.closest('[data-sg]');
      if (b && c) return act(c.getAttribute('data-sg'), b.getAttribute('data-sg-act'));
      if (c && !e.target.closest('summary')) {
        var s = S.list.filter(function (x) { return x.id === c.getAttribute('data-sg'); })[0];
        if (s && Castor.editor && Castor.editor.flashAnchor) Castor.editor.flashAnchor({ quote: plain(s.quote), prefix: plain(s.prefix), suffix: plain(s.suffix) });
      }
    });
    render();
  }

  Castor.inchatSuggestions = {
    /* decide(suggestion, 'accepted'|'rejected', edit|null) -> Promise<boolean>: the bridge saves the decision. */
    mount: function (decide) {
      S.decide = decide;
      if (Castor.panels && Castor.panels.register) Castor.panels.register('suggestions', { title: 'Suggestions', ready: true, mount: mount });
      if (Castor.bus) {
        Castor.bus.on('doc:change', function () { queuePaint(); count(); });
        Castor.bus.on('layout', queuePaint);
        Castor.bus.on('theme', queuePaint);
      }
      global.addEventListener('resize', queuePaint);
    },
    set: function (list) { S.list = (list || []).filter(function (s) { return !s.passageVersion; }).map(function (s) { return Object.assign({}, s); }); render(); },
    list: function () { return S.list.slice(); },
    pending: function () { return pending().length; },
    locate: locate,
    render: render
  };
})(window);

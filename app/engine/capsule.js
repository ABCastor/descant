/* Layout-owned writing chrome. Existing controls keep their state and actions. */
(function (global) {
  'use strict';
  var doc = global.document;
  if (!doc) return;
  var Castor = global.Castor = global.Castor || {};
  var menu, arranging = false, peek = null, commentControl;
  function bar() { return doc.getElementById('topbar'); }
  function words() { return doc.querySelector('.nav.topwords'); }
  function phone() { var app = doc.getElementById('app'); return !!(app && app.dataset.mode === 'phone'); }
  function move(node, target) { if (node && target && node.parentNode !== target) target.appendChild(node); }
  function commentPeek(value) {
    // The caret moves on every keystroke; with no comment under it before or after, nothing changes.
    if (!value && !peek) return commentControl;
    peek = value;
    if (menu) paintCommentPeek();
    return commentControl;
  }
  function paintCommentPeek() {
    var control = commentControl;
    if (!control) return;
    var app = doc.getElementById('app'), save = doc.getElementById('writing-save-slot');
    var writing = app.dataset.keyboard === 'up' && save && save.parentNode;
    var compact = peek && writing && phone();
    var target = peek && writing ? save.parentNode : words();
    move(control, target);
    var next = peek && writing ? save : phone() ? menu.word : target.querySelector('[data-panel="changes"]') || menu.word;
    if (next && control.nextSibling !== next) target.insertBefore(control, next);
    // The phone chip yields history's pinned space to the formatting strip.
    if (writing) ['undo', 'redo'].forEach(function (id) {
      var button = doc.querySelector('.command-island[data-arrangement="writing"] [data-command="' + id + '"]');
      var history = compact ? doc.querySelector('.command-island[data-arrangement="writing"] .command-island-row') : save.parentNode;
      if (button && button.parentNode !== history) {
        if (compact) history.appendChild(button);
        else history.insertBefore(button, peek ? control : save);
      }
    });
    var preview = control.querySelector('.comment-preview');
    if (!peek) {
      control.removeAttribute('data-comment-peek');
      if (preview) { preview.remove(); preview = null; }
      // Learnt by its resize observer once the chrome has one (watchSlot); asked only before that.
      if (!control._slotWatched) {
        var width = control.getBoundingClientRect().width;
        if (width) control.style.setProperty('--comment-slot-width', width + 'px');
      }
    }
    if (peek) {
      if (!preview) {
        preview = doc.createElement('span'); preview.className = 'comment-preview';
        var author = doc.createElement('span'); author.className = 'comment-preview-author'; preview.appendChild(author);
        var text = doc.createElement('span'); text.className = 'comment-preview-text'; preview.appendChild(text);
        var more = doc.createElement('span'); more.className = 'comment-preview-more'; preview.appendChild(more);
        control.appendChild(preview);
      }
      var label = (peek.short || peek.author).trim().split(/\s+/)[0], count = peek.ids.length > 1 ? '+' + (peek.ids.length - 1) : '';
      if (preview.firstChild.textContent !== label) preview.firstChild.textContent = label;
      if (preview.children[1].textContent !== peek.words) preview.children[1].textContent = peek.words;
      if (preview.lastChild.textContent !== count) preview.lastChild.textContent = count;
      control.setAttribute('data-comment-peek', '');
      var additional = peek.ids.length - 1;
      var accessibleWords = additional ? peek.words.replace(/[.!?]+$/, '') + ', and ' + additional + ' more thread' + (additional === 1 ? '' : 's') : peek.words;
      control.setAttribute('aria-label', 'Comment by ' + peek.author + ': ' + accessibleWords + (/[.!?]$/.test(accessibleWords) ? ' ' : '. ') + 'Open thread');
    } else {
      control.removeAttribute('data-comment-peek'); control.removeAttribute('aria-label');
      if (preview) preview.remove();
    }
  }
  /* The peek takes the Comments control's own width, so the bar does not move when a comment shows
     in it. That width is learnt when the control resizes (after layout, where it costs nothing),
     never asked for while the chrome rearranges: that runs inside a click that just changed the
     page, and the question would lay the whole article out there. */
  function watchSlot(control) {
    if (!control || control._slotWatched || !global.ResizeObserver) return;
    control._slotWatched = true;
    new global.ResizeObserver(function () {
      if (peek || control !== commentControl) return;
      var width = control.getBoundingClientRect().width;
      if (width) control.style.setProperty('--comment-slot-width', width + 'px');
    }).observe(control);
  }
  function labelWords() {
    Array.prototype.forEach.call(doc.querySelectorAll('.topwords .word, #more-sheet .word, .descant-share'), function (w) {
      if (!w.querySelector(':scope > .word-label')) {
        for (var n = w.firstChild; n; n = n.nextSibling) {
          if (n.nodeType === 3 && n.nodeValue.trim()) {
            var label = doc.createElement('span'); label.className = 'word-label'; label.textContent = n.nodeValue.trim();
            w.replaceChild(label, n); break;
          }
        }
      }
      if (!w.querySelector(':scope > .chrome-icon') && !w.classList.contains('capsule-publish')) {
        var icon = doc.createElement('span'); icon.className = 'chrome-icon'; icon.setAttribute('aria-hidden', 'true');
        w.insertBefore(icon, w.firstChild);
      }
    });
  }
  function writer() {
    var app = doc.getElementById('app');
    return !!(app && app.hasAttribute('data-preset') && !(Castor.role && Castor.role.reviewer) && Castor.publishState && Castor.publishState.open);
  }
  function publishButton() {
    var button = doc.querySelector('.capsule-publish');
    if (!button) {
      button = doc.createElement('button'); button.type = 'button'; button.className = 'word capsule-publish';
      var label = doc.createElement('span'); label.className = 'word-label'; label.textContent = 'Publish'; button.appendChild(label);
      button.addEventListener('click', function () { if (Castor.publishState) Castor.publishState.open(); });
    }
    button.hidden = !writer(); return button;
  }
  function updateCounts() {
    var b = bar();
    if (!b) return;
    var counts = {
      comments: Castor.comments && Castor.comments.list ? Castor.comments.list().filter(function (t) { return !t.done && !t.on; }).length : 0,   // comments on versions show with them (versions.js)
      changes: Castor.changes && Castor.changes.current ? Castor.changes.current().unread : 0
    };
    if (Castor.drafts && Castor.drafts.count) counts.drafts = Castor.drafts.count();
    Object.keys(counts).forEach(function (id) {
      var w = b.querySelector('[data-panel="' + id + '"]') || doc.querySelector('#app [data-panel="' + id + '"]');
      if (!w) return;
      var count = w.querySelector('.count');
      if (!count) { count = doc.createElement('span'); count.className = 'count'; w.appendChild(count); }
      var value = String(counts[id] || 0); if (count.textContent !== value) count.textContent = value;
      // Open versions show Versions in every preset, so a rewrite beside the article is never missed.
      if (id === 'drafts') { if (counts[id]) w.setAttribute('data-open', ''); else w.removeAttribute('data-open'); }
    });
  }
  function proxy(sheet, id, label, source, action, icon) {
    var button = doc.getElementById(id);
    if (button) return button;
    button = doc.createElement('button'); button.type = 'button'; button.className = 'word menu-tool'; button.id = id;
    button.dataset.icon = icon || id;
    var text = doc.createElement('span'); text.className = 'word-label'; text.textContent = label; button.appendChild(text);
    button.addEventListener('click', function () { var target = source && doc.querySelector(source); if (target) target.click(); else if (action) action(); });
    sheet.appendChild(button); return button;
  }
  // A named group of the phone's Menu: its title, then its rows on one card, as in Settings.
  function group(sheet, id, title) {
    var section = doc.getElementById(id);
    if (section) return section.querySelector('.menu-rows');
    section = doc.createElement('section'); section.id = id; section.className = 'menu-group';
    if (title) { section.setAttribute('aria-label', title); var heading = doc.createElement('h2'); heading.textContent = title; section.appendChild(heading); }
    var rows = doc.createElement('div'); rows.className = 'menu-rows'; section.appendChild(rows);
    sheet.appendChild(section); return rows;
  }
  function publishRow(rows) {
    var row = proxy(rows, 'menu-publish-row', 'Publish', null, function () { if (Castor.publishState && Castor.publishState.open) Castor.publishState.open(); }, 'publish');
    var value = row.querySelector('.menu-value');
    if (!value) { value = doc.createElement('span'); value.className = 'menu-value'; row.appendChild(value); }
    var live = doc.querySelector('.descant-live-marker .live-long') || doc.querySelector('.descant-live-marker');
    var words = live ? live.textContent.trim() : '';
    if (value.textContent !== words) value.textContent = words;
    row.hidden = !writer();
    return row;
  }
  function layoutMenu(value) {
    menu = value;
    var b = bar(), nav = words(), foot = doc.getElementById('footline'), meta = foot && foot.querySelector('.foot-meta');
    if (!b || !nav || !foot || !meta) return;
    foot.classList.add('dock-bar');
    if (!foot._chromePointer) { foot._chromePointer = true; foot.addEventListener('pointerdown', function (event) { event.stopPropagation(); }); }
    var small = phone(), sheet = menu.sheet;
    move(nav, small ? b : foot); move(menu.word, nav); move(sheet, b);
    var menuLabel = menu.word.querySelector('.more-label');
    if (menuLabel && menuLabel.textContent !== (small ? 'Menu' : 'More')) menuLabel.textContent = small ? 'Menu' : 'More';
    menu.word.setAttribute('aria-label', small ? 'Menu' : 'More');
    sheet.setAttribute('aria-label', small ? 'Menu' : 'More');
    /* Phone: one sheet of named groups, by what the writer is doing: working on this
       article, sending it out (Publish, Share), then going elsewhere (the library, the
       open articles), and Settings last, below the open articles, where an app keeps
       it. Settings is an untitled group of one row. */
    var groups = small && {
      article: group(sheet, 'menu-article', 'This article'),
      publish: group(sheet, 'menu-publish', 'Publish'),
      library: group(sheet, 'menu-library', 'Library'),
      articles: group(sheet, 'menu-articles', 'Open articles'),
      app: group(sheet, 'menu-app', '')
    };
    var groupOf = { outline: 'article', changes: 'article', drafts: 'article', links: 'article', workspace: 'article', files: 'library', 'for-you': 'library' };
    // The library starts with New article (app.js newArticle): one tap, the caret in its title.
    if (groups && Castor.pieces && Castor.pieces.create) {
      var fresh = proxy(groups.library, 'menu-new-article', 'New article', null, function () { Castor.pieces.create(); }, 'new');
      fresh.hidden = !!(Castor.role && Castor.role.reviewer);
    }
    ['outline', 'comments', 'changes', 'drafts', 'links', 'workspace', 'files', 'for-you'].forEach(function (id) {
      var button = id === 'comments' && commentControl || doc.querySelector('.topwords [data-panel="' + id + '"], #more-sheet [data-panel="' + id + '"]');
      if (id === 'comments' && button) {
        commentControl = button;
        watchSlot(button);
        if (!button._peekClick) {
          button._peekClick = true;
          button.addEventListener('mousedown', function (event) { if (peek) event.preventDefault(); });
          button.addEventListener('click', function (event) { if (peek) { event.preventDefault(); event.stopImmediatePropagation(); peek.open(); } }, true);
        }
      }
      if (id !== 'comments') move(button, groups ? groups[groupOf[id]] : ['outline', 'changes', 'drafts'].indexOf(id) >= 0 ? nav : sheet);
      if (button && Castor.panels) {
        if (Castor.panels.isReady) button.hidden = !Castor.panels.isReady(id);
        if (Castor.panels.isOpen) button.setAttribute('aria-pressed', String(Castor.panels.isOpen(id)));
      }
    });
    // The phone has no bar to carry the word count: its Menu does, as the article's last row,
    // with a goal's ring as its icon. It opens the same goal sheet as the count on the bar.
    if (groups && Castor.goals) Castor.goals.paintMenuRow(proxy(groups.article, 'menu-goal', 'Words', null, function () { Castor.goals.open(); }, 'goal'));
    // The live state and the Publish pill stay on the dock; the phone's Publish row opens the same sheet.
    var pub = publishButton(), live = doc.querySelector('.descant-live-marker');
    move(live, meta); move(pub, meta);
    if (groups) publishRow(groups.publish);
    // Search is not listed: on the phone it sits at the top right of the row.
    move(proxy(sheet, 'menu-share', 'Share', '.descant-share', null, 'share'), groups ? groups.publish : sheet);
    // Appearance is the first row of Settings, with its value: the Menu has no entry for it; the dock keeps its toggle.
    move(proxy(sheet, 'menu-settings', 'Settings', '#castor-settings-gear', null, 'settings'), groups ? groups.app : sheet);
    // Keyboard shortcuts are a keyboard's: the phone's Menu leaves them out.
    var shortcuts = doc.getElementById('castor-shortcuts'); move(shortcuts, sheet);
    if (shortcuts) shortcuts.dataset.icon = 'shortcuts';
    var list = doc.getElementById('menu-article-list');
    if (!list) { list = doc.createElement('div'); list.id = 'menu-article-list'; list.setAttribute('role', 'group'); list.setAttribute('aria-label', 'Open articles'); }
    if (groups && list.parentNode !== groups.articles) groups.articles.insertBefore(list, groups.articles.firstChild);
    var tabs = Array.prototype.slice.call(doc.querySelectorAll('#castor-tabs .castor-tab'));
    var stamp = tabs.map(function (tab) { return tab.textContent + ':' + tab.getAttribute('aria-selected'); }).join('|');
    if (list._stamp !== stamp) {
      list._stamp = stamp; list.textContent = '';
      tabs.forEach(function (tab, i) {
        // The title, then the piece's private label as every list shows it (after a quiet dot): inside the
        // row's words, so a long one is cut first and the title stays whole.
        var name = tab.querySelector('.castor-tab-name'), mark = tab.querySelector('.castor-tab-label');
        var button = proxy(list, 'menu-article-' + i, (name || tab).textContent.trim(), null, function () { tab.click(); }, 'article');
        if (mark && mark.textContent.trim()) {
          var label = doc.createElement('span'); label.className = 'castor-label'; label.textContent = mark.textContent.trim();
          button.querySelector('.word-label').appendChild(label);
        }
        button.setAttribute('aria-current', tab.getAttribute('aria-selected') === 'true' ? 'page' : 'false');
      });
    }
    move(doc.querySelector('.foot-by'), sheet);
    var save = doc.getElementById('phone-save-slot');
    if (!save) { save = doc.createElement('span'); save.id = 'phone-save-slot'; b.insertBefore(save, nav.parentNode === b ? nav : b.querySelector('.bar-tools')); }
    var strip = doc.getElementById('castor-tabs');
    if (strip && strip.parentNode !== b) b.insertBefore(strip, b.querySelector('.brand').nextSibling);
    var share = doc.querySelector('.descant-share'), tools = b.querySelector('.bar-tools');
    if (share && tools && share.parentNode !== tools) tools.insertBefore(share, tools.firstChild);
    if (Castor.touchLayout) Castor.touchLayout.placeSave();
    labelWords(); updateCounts(); paintCommentPeek();
  }
  function openPublishFromLive(event) {
    var live = event.target.closest && event.target.closest('.descant-live-marker');
    if (!live || !Castor.publishState || !Castor.publishState.open) return;
    // The marker's older target listener can stop other target listeners.
    // Capture from its ancestor so the dock's promised action wins first.
    event.preventDefault(); event.stopImmediatePropagation();
    Castor.publishState.open();
    if (menu) {
      menu.sheet.hidden = true;
      menu.word.setAttribute('aria-expanded', 'false'); menu.word.setAttribute('aria-pressed', 'false');
    }
  }
  /* The room beside the column places the docks. The column's width comes from its resize
     observer, which reports after layout; reading the box here instead, as the chrome rearranges in
     the middle of a click, would make the browser lay the page out early. A column the observer has
     not reported yet is read once. */
  var columnWidth = null, columnSeen = null;
  function measureMargins() {
    var app = doc.getElementById('app'), col = doc.querySelector('#page .page-column');
    if (!app || !col) return;
    var width = col === columnSeen && columnWidth != null ? columnWidth : col.getBoundingClientRect().width;
    var free = Math.floor(((global.innerWidth || 0) - width) / 2 - 24);
    if (app._marginFree !== free) { app._marginFree = free; app.style.setProperty('--margin-free', free + 'px'); }
  }
  function columnResized(entries) {
    var target = entries && entries.length ? entries[entries.length - 1].target : null;
    if (!target) return;
    columnSeen = target; columnWidth = target.getBoundingClientRect().width;
    measureMargins();
  }
  function arrange() {
    if (arranging) return;
    arranging = true;
    try { if (menu) layoutMenu(menu); measureMargins(); } finally { arranging = false; }
  }
  /* A panel opened or closed: its words in the bar change state; the column has not moved (its own
     resize observer measures it when it does). */
  function arrangeChrome() {
    if (arranging) return;
    arranging = true;
    try { if (menu) layoutMenu(menu); } finally { arranging = false; }
  }
  function start() {
    var app = doc.getElementById('app'); if (!app || !bar()) return;
    arrange();
    app.addEventListener('click', openPublishFromLive, true);
    // Typing rewrites the article and the status words (save, session, live, the word count) many
    // times a second; the chrome rearranges only when its own controls change. A node already taken
    // out of the document (a comment mark the page drew again) is no longer under #page to be known,
    // and lays nothing out.
    var quiet = '#page, #castor-save, .castor-session, .descant-live-marker, .command-island-tuck, #castor-words';
    // A panel's contents in its dock are not the chrome either (panels.js reports open and close).
    var docks = '.dock';
    var observer = new global.MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var node = records[i].target, el = node.nodeType === 1 ? node : node.parentNode;
        if (el && el.isConnected === false) continue;
        if (!(el && el.closest && (el.closest(quiet) || el.closest(docks)))) { arrange(); return; }
      }
    });
    observer.observe(app, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-mode', 'data-keyboard', 'data-preset'] });
    if (Castor.bus && Castor.bus.on) ['comments:pending', 'comments:saved', 'comments:unsaved', 'piece:opened', 'live:reload'].forEach(function (name) { Castor.bus.on(name, arrange); });
    if (Castor.panels && Castor.panels.onLayout) Castor.panels.onLayout(arrangeChrome);
    global.addEventListener('resize', arrange, { passive: true });
    if (global.ResizeObserver) { var col = doc.querySelector('#page .page-column'); if (col) new global.ResizeObserver(columnResized).observe(col); }
  }
  Castor.capsule = { arrange: arrange, layoutMenu: layoutMenu, commentPeek: commentPeek };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start); else start();
})(typeof window !== 'undefined' ? window : this);

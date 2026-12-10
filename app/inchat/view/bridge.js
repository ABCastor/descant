/* Descant in the chat: the bridge between the chat (an MCP Apps host) and the Descant engine in this page.
   1. It speaks to the chat through the official MCP Apps client (@modelcontextprotocol/ext-apps, inlined by the
      build as globalThis.DescantMcpApps). The draft arrives as the result of open_draft or suggest_edits.
   2. It hands the engine that draft and only then runs the engine's scripts, which the build left unrun.
   3. It saves the writer's words itself, with no model turn: straight to the Descant server through the draft's
      door (a URL whose key opens this draft only; the view resource declares its origin in connectDomains) and,
      when there is no door or it does not answer, through the chat's tool calls (save_draft, save_comments,
      decide_suggestion). It tells the model what changed (ui/update-model-context) once the writer pauses.
   Word safety, the app's rules: every change is kept on this device first (when the chat gives the frame a
   storage), then saved against the revision it started from; a save the server refuses because the draft
   changed elsewhere never overwrites: the writer chooses. While the server cannot be reached, the words stay
   here and are saved when it answers again. The door is what keeps words out of the card's memory alone: a chat
   whose session for the server stopped (T3 Code releases an idle one) cannot carry a save, and a chat that
   rebuilds the card (T3, ChatGPT, Claude) starts it from the original tool result; through the door every pause
   is saved, the page sends what is left as it goes, and every mount reads the latest revision from the server. */
const { App } = globalThis.DescantMcpApps;
const ENGINE_TYPE = 'text/x-descant-engine';
const INLINE_HEIGHT = 640;
const SAVE_AFTER = 700, TELL_AFTER = 2500, PULL_EVERY = 20000;
/* A request sent with keepalive (as the page leaves) may carry this much; more waits for the next mount. */
const LEAVE_MAX = 60000;

/* ---- storage: the engine gets its own, in memory; the device copy goes to the real one, when there is one --- */
function memoryStorage() {
  const m = new Map();
  return {
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
    setItem: (k, v) => void m.set(String(k), String(v)),
    removeItem: (k) => void m.delete(String(k)),
    clear: () => m.clear(),
  };
}
const device = (() => {
  try {
    const s = window.localStorage;
    s.setItem('descant.probe', '1');
    s.removeItem('descant.probe');
    return s;
  } catch { return null; }
})();
// The engine keys its storage by world and path, not by draft or chat: in a shared frame origin, one draft's
// comments would show in another's. So it never sees the real storage.
for (const name of ['localStorage', 'sessionStorage']) {
  const store = memoryStorage();
  try { Object.defineProperty(window, name, { configurable: true, get: () => store }); } catch { /* keeps the real one */ }
}

/* ---- fonts, from the bytes the build put in the page (a frame's default rules allow no font download) ---- */
try {
  const f = JSON.parse(document.getElementById('inchat-fonts').textContent);
  for (const face of f.faces) {
    const bin = atob(f.bytes[face.file] || '');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const ff = new FontFace(face.family, bytes, { weight: face.weight, style: face.style });
    document.fonts.add(ff);
    ff.load().catch(() => {});
  }
} catch { /* the system's faces read fine */ }

/* ---- state ---------------------------------------------------------------------------------------------------- */
const S = {
  id: '', title: '', opened: '', server: null, base: '', savedText: '', commentsSaved: '',
  booted: false, saving: false, failures: 0, retry: 0, saveTimer: 0, tellTimer: 0, journalTimer: 0,
  conflict: null, hold: false, decisions: [], told: '', state: 'saved', mode: 'inline', journalOk: !!device,
  door: '', page: '', sending: null, pulling: false,
};
const app = new App({ name: 'descant', version: '0.1.0' }, { availableDisplayModes: ['inline', 'fullscreen'] }, { autoResize: false });
const caps = () => app.getHostCapabilities() || {};
const canTools = () => !!caps().serverTools;
const canSave = () => !!S.door || canTools();
const canTell = () => !!caps().updateModelContext;
const ctx = () => app.getHostContext() || {};

const refusal = (r) => Object.assign(new Error((r.content || []).map((c) => c.text || '').join(' ') || r.error || 'The server refused.'), { refused: true });
/* Straight to the server: the draft's door. A body sent as text/plain is a simple request (no preflight), which a
   leaving page can still send. Throws `refused` for the server's own no; anything else means "not reachable". */
async function direct(name, args, keepalive) {
  const { draft_id, ...rest } = args;
  const body = JSON.stringify({ tool: name, arguments: rest });
  // A write that is on its way when the page goes still arrives (keepalive), if it is small enough to.
  const stay = keepalive || (name !== 'read_draft' && body.length < LEAVE_MAX);
  const r = await fetch(S.door, {
    method: 'POST', headers: { 'content-type': 'text/plain' }, body, keepalive: stay, credentials: 'omit',
    ...(!window.AbortSignal || !AbortSignal.timeout ? {} : { signal: AbortSignal.timeout(15000) }),
  });
  if (r.status === 404 || r.status === 429 || r.status >= 500) throw new Error('door ' + r.status);
  const d = await r.json();
  if (r.status !== 200 || d.isError) throw refusal(d);
  return d.structuredContent || {};
}
async function call(name, args) {
  if (S.door) {
    try { return await direct(name, args); } catch (e) { if (e.refused) throw e; /* then the chat's way */ }
  }
  if (!canTools()) throw new Error('Neither the door nor the chat reaches the server.');
  const r = await app.callServerTool({ name, arguments: args }, { timeout: 20000 });
  if (r.isError) throw refusal(r);
  return r.structuredContent || {};
}

async function passageRequest(body) {
  let reply;
  const keep = body?.action === 'keep';
  if (keep && (S.conflict || current() !== S.savedText)) throw new Error('Save the article before keeping a version.');
  if (keep) S.hold = true;
  try {
    if (S.door) {
      try {
        const request = body ? { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body) } : {};
        const response = await fetch(S.door + '/versions', {
          ...request, credentials: 'omit', cache: 'no-store',
          ...(window.AbortSignal?.timeout ? { signal: AbortSignal.timeout(15000) } : {}),
        });
        reply = { status: response.status, body: await response.json() };
      } catch (e) {
        // A missing reply to a write can mean it landed. A second route must not add it again.
        if (body || !canTools()) throw Object.assign(new Error('The writing home did not answer.'), { offline: true });
      }
    }
    if (!reply) {
      if (!canTools()) throw Object.assign(new Error('The writing home did not answer.'), { offline: true });
      const r = await app.callServerTool({ name: 'passage_versions', arguments: { draft_id: S.id, body } }, { timeout: 20000 });
      if (r.isError) throw refusal(r);
      reply = r.structuredContent;
    }
    if (!reply?.body) throw new Error('The writing home did not return passage versions.');
    if (reply.status >= 400) throw Object.assign(new Error(reply.body.error || `The server answered ${reply.status}.`), reply);
    return reply.body;
  } finally {
    if (keep) S.hold = false;
  }
}
/* The revision the server gives this text once saved (revisionOf in drafts.ts), or '' where the page cannot hash. */
async function revisionOf(text) {
  try {
    const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return 'r' + [...new Uint8Array(h)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch { return ''; }
}
/* The page is going (the chat rebuilds or closes the card): what has not reached the server goes now, through the
   door, with keepalive. If the draft changed meanwhile it goes beside the article, never over it, never nowhere. */
function leave() {
  if (!S.booted || !S.door || S.conflict) return;
  const text = current();
  const send = (tool, args) => {
    const body = JSON.stringify({ tool, arguments: args });
    if (body.length > LEAVE_MAX) return;
    try { fetch(S.door, { method: 'POST', headers: { 'content-type': 'text/plain' }, body, keepalive: true, credentials: 'omit' }).catch(() => {}); } catch { /* the page is gone */ }
  };
  if (text !== S.savedText) {
    // A save on its way (sent with keepalive, so it lands) carries part of it: this text starts from that one.
    const sending = S.sending;
    if (!sending || sending.text !== text) send('save_draft', { base_revision: sending && sending.rev ? sending.rev : S.base, markdown: text, if_conflict: 'keep' });
  }
  const comments = commentsWire();
  if (JSON.stringify(comments) !== S.commentsSaved) send('save_comments', { threads: comments });
}

/* ---- the device copy ---------------------------------------------------------------------------------------- */
const journalKey = () => 'descant.inchat.' + (S.journalScope || '') + S.id;
function readJournal() {
  if (!device) return null;
  try { return JSON.parse(device.getItem(journalKey()) || 'null'); } catch { return null; }
}
function writeJournal() {
  clearTimeout(S.journalTimer);
  if (!device || !S.booted) return (S.journalOk = false);
  const text = current(), comments = commentsWire();
  const clean = text === S.savedText && JSON.stringify(comments) === S.commentsSaved && !S.decisions.length;
  try {
    if (clean) device.removeItem(journalKey());
    else device.setItem(journalKey(), JSON.stringify({ base: S.base, markdown: text, comments, decisions: S.decisions, time: Date.now() }));
    return (S.journalOk = true);
  } catch { return (S.journalOk = false); }
}

/* ---- the engine --------------------------------------------------------------------------------------------- */
function current() {
  const ed = window.Castor && Castor.editor;
  if (!ed) return S.savedText;
  return ed.getCurrentSource ? ed.getCurrentSource() : ed.getSource();
}
function wireThread(t) {
  const a = t.anchor || {};
  return {
    id: String(t.id), ...(t.clientId ? { clientId: String(t.clientId) } : {}), ...(t.number ? { number: String(t.number) } : {}),
    anchor: { quote: String(a.quote || ''), prefix: String(a.prefix || ''), suffix: String(a.suffix || ''), blockText: String(a.blockText || ''), version: String(a.version || '') },
    author: String(t.author || 'You'), by: t.by === 'agent' ? 'agent' : 'human', text: String(t.text || ''), created: String(t.created || ''),
    status: String(t.status || (t.done ? 'done' : 'open')), done: !!t.done,
    replies: (t.replies || []).map((r) => ({ ...(r.id ? { id: String(r.id) } : {}), author: String(r.author || 'You'), by: r.by === 'agent' ? 'agent' : 'human', text: String(r.text || ''), created: String(r.created || '') })),
  };
}
function commentsWire() {
  const c = window.Castor && Castor.comments;
  if (!c || !c.list) return [];
  // A thread the engine marks pending is waiting for a server of its own, which this page does not have: the
  // bridge is its saver, so pending threads are the writer's words to save like any other.
  return c.list().filter((t) => t && String(t.text || '').trim()).map(wireThread);
}
function runEngine() {
  for (const old of [...document.querySelectorAll(`script[type="${ENGINE_TYPE}"]`)]) {
    const s = document.createElement('script');
    s.textContent = old.textContent;
    old.replaceWith(s);
  }
}

function boot(draft, opening) {
  S.id = draft.id;
  S.title = draft.title;
  S.server = draft;
  S.opened = draft.markdown;
  S.base = opening.base;
  S.savedText = draft.markdown;
  S.commentsSaved = JSON.stringify((draft.comments || []).map(wireThread));
  const tag = document.getElementById('castor-data');
  const data = JSON.parse(tag.textContent);
  data.piece = { title: draft.title, folder: (draft.passageVersions ? 'articles/' : 'inchat/') + draft.id, files: ['article.md'], fileEntries: [] };
  // The engine still needs its initial document entry to mount the editor.
  data.versions = [{ id: 'v1', label: 'current', author: '', when: '', summary: '', markdown: opening.markdown }];
  data.current = 'v1';
  data.comments = opening.comments;
  // The writer, as Descant's people: comments are signed with their first name, in the person's colour.
  const writer = draft.writer && /^[a-z][a-z0-9-]{0,23}$/.test(draft.writer.key) ? draft.writer : { key: 'writer', name: 'You' };
  data.people = [{ id: writer.key, name: writer.name || 'You', color: '#8d5031' }, { name: 'Your assistant', kind: 'agent' }];
  tag.textContent = JSON.stringify(data).replace(/</g, '\\u003c');
  // The writer is the person in this chat: no sign-in to wait for before a comment is posted.
  window.Castor = window.Castor || {};
  Castor.inchat = data.inchat === true;
  Castor.role = { reviewer: false, confirmed: true, name: '' };
  if (draft.passageVersions) {
    let tail = Promise.resolve();
    Castor.passageVersionsRequest = (body) => {
      const request = tail.then(() => passageRequest(body));
      tail = request.catch(() => {});
      return request;
    };
  }
  keepEditorOptions();
  sessionStorage.setItem('castor.session', JSON.stringify([writer.key]));
  runEngine();
  S.booted = true;
  if (draft.passageVersions) {
    Castor.saver.flush = settle;
    Castor.saver.snapshot = () => ({
      path: Castor.piecePath(), base: S.base, clean: !S.saving && !S.conflict && current() === S.savedText,
    });
    Castor.app.reload = reloadAfterVersion;
    Castor.versions.setShown(true);
  } else {
    document.documentElement.classList.add('inchat-no-versions');
  }
  const theme = ctx().theme;
  if ((theme === 'light' || theme === 'dark') && Castor.app && Castor.app.setTheme) Castor.app.setTheme(theme, false);
  chrome();
  if (Castor.inchatSuggestions) {
    Castor.inchatSuggestions.mount(decide);
    Castor.inchatSuggestions.set(draft.suggestions || []);
  }
  Castor.bus.on('doc:change', edited);
  setInterval(watchComments, 1000);
  setInterval(pull, PULL_EVERY);
  window.addEventListener('focus', () => { retryNow(); pull(); });
  window.addEventListener('online', retryNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { writeJournal(); save(); }
    else { retryNow(); pull(); }
  });
  window.addEventListener('pagehide', () => { writeJournal(); leave(); });
  if (opening.dirty) { writeJournal(); later(300); }
  setState(opening.conflict ? 'conflict' : opening.dirty ? 'saving' : 'saved');
  if (opening.conflict) showConflict(opening.conflict);
  if (S.decisions.length) later(300);
}

/* ---- the chrome a chat adds to the bar ----------------------------------------------------------------------- */
/* The engine lays its chrome out by the card's width, as the app is laid out by the window's (capsule.js): a card
   under 600 px is Descant's phone (mark, save state, Comments and Menu in one top row, the rest in Menu); a wider
   one has the docked bar. Its nav moves between the two after boot, so the chat's controls are placed by `place()`
   on every layout, never once into wherever the nav happened to be. */
const ICON_FULL = '<svg class="castor-tool-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
const ICON_SMALL = '<svg class="castor-tool-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>';
/* A word as the bar and Menu draw theirs: an icon (the engine's mask, named by --icon in inchat.css), then its word. */
function word(id, label, onClick, extra) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'word' + (extra ? ' ' + extra : '');
  b.id = id;
  b.innerHTML = '<span class="chrome-icon" aria-hidden="true"></span><span class="word-label"></span>';
  b.querySelector('.word-label').textContent = label;
  b.addEventListener('click', onClick);
  return b;
}
const keepIt = () => { app.openLink({ url: S.page }).catch(() => {}); };
async function toggleFullscreen() {
  try {
    const r = await app.requestDisplayMode({ mode: S.mode === 'fullscreen' ? 'inline' : 'fullscreen' });
    setMode(r.mode);
  } catch { /* the chat keeps its mode */ }
  if (S.paintFull) S.paintFull();
}
const C = {};
function chrome() {
  document.documentElement.classList.add('inchat');
  // Suggestions: a bar word beside Comments, or a row of Menu on the phone; out of sight until there are some.
  C.suggest = word('inchat-suggestions-word', 'Suggestions', () => Castor.panels.toggle('suggestions'));
  C.suggest.setAttribute('aria-pressed', 'false');
  C.suggest.hidden = true;
  C.suggest.insertAdjacentHTML('beforeend', '<span class="count"></span>');
  Castor.bus.on('layout', () => C.suggest.setAttribute('aria-pressed', String(!!Castor.panels.isOpen('suggestions'))));
  // The save state of this draft, where the app keeps its own.
  C.save = document.createElement('span');
  C.save.className = 'inchat-save';
  C.save.id = 'inchat-save';
  C.save.setAttribute('role', 'status');
  C.save.setAttribute('aria-live', 'polite');
  if (S.page) {
    // A draft with no account lives behind its private link: its page keeps it for good (a folder, or a git home).
    // On the bar it stands where the app's Publish does, drawn as Publish is; on the phone it is a row of Menu.
    C.keep = document.createElement('button');
    C.keep.type = 'button';
    C.keep.className = 'inchat-keep';
    C.keep.id = 'inchat-keep';
    C.keep.title = 'Download this draft as a folder, or send it to a git home';
    C.keep.innerHTML = '<span class="word-label">Keep it</span>';
    C.keep.addEventListener('click', keepIt);
    C.keepRow = word('inchat-menu-keep', 'Keep it', keepIt, 'menu-tool');
  }
  if ((ctx().availableDisplayModes || []).includes('fullscreen')) {
    // A 32 px icon in the top row's tools beside theme and Settings; on the phone (whose top row has no room) a row of Menu.
    const f = document.createElement('button');
    f.type = 'button';
    f.id = 'inchat-fullscreen';
    f.className = 'inchat-fullscreen';
    f.addEventListener('click', toggleFullscreen);
    C.full = f;
    C.fullRow = word('inchat-menu-full', 'Full screen', toggleFullscreen, 'menu-tool');
    S.paintFull = () => {
      const full = S.mode === 'fullscreen';
      f.innerHTML = full ? ICON_SMALL : ICON_FULL;
      f.setAttribute('aria-label', full ? 'Back into the chat' : 'Full screen');
      f.title = full ? 'Back into the chat' : 'Full screen';
      C.fullRow.querySelector('.word-label').textContent = full ? 'Back into the chat' : 'Full screen';
      C.fullRow.dataset.full = String(full);
    };
    S.paintFull();
  }
  place();
  // The engine moves its chrome when the card's width or the keyboard changes it: the chat's controls follow.
  const app$ = document.getElementById('app');
  if (app$) new MutationObserver(place).observe(app$, { attributes: true, attributeFilter: ['data-mode', 'data-keyboard'] });
  Castor.bus.on('layout', place);
  Castor.bus.on('size', place);
  window.addEventListener('resize', place, { passive: true });
  const notice = document.createElement('div');
  notice.className = 'inchat-notice';
  notice.id = 'inchat-notice';
  notice.setAttribute('role', 'alert');
  notice.hidden = true;
  const page = document.getElementById('page');
  if (page) page.insertBefore(notice, page.firstChild);
  if (S.server.passageVersions === false) {
    const note = document.createElement('p');
    note.className = 'inchat-no-versions-note';
    note.textContent = 'Passage versions are unavailable for private-link drafts.';
    if (page) page.insertBefore(note, notice.nextSibling);
  }
}

/* Puts each of the chat's controls where the current layout keeps its kind. Moves a node only when it is not already
   there, so the engine's own rearranging (which this triggers, and which triggers this) settles at once. */
function place() {
  if (!C.save) return;
  const at = (node, parent, before = null) => {
    if (node && parent && (node.parentNode !== parent || (before && node.nextSibling !== before && node !== before))) parent.insertBefore(node, before);
  };
  const root = document.getElementById('app');
  const phone = !!root && root.dataset.mode === 'phone';
  const tools = document.querySelector('#topbar .bar-tools');
  if (C.full && tools && C.full.parentNode !== tools) tools.insertBefore(C.full, tools.firstChild);
  if (phone) {
    const slot = (root.dataset.keyboard === 'up' && document.getElementById('writing-save-slot')) || document.getElementById('phone-save-slot');
    at(C.save, slot);
    const article = document.querySelector('#menu-article .menu-rows');
    for (const row of [C.suggest, C.keepRow]) at(row, article);
    const rows = document.querySelector('#menu-app .menu-rows');
    at(C.fullRow, rows, rows && document.getElementById('menu-settings'));
  } else {
    const meta = document.querySelector('#footline .foot-meta');
    at(C.save, meta, meta && meta.firstChild);
    if (C.keep && meta && C.save.parentNode === meta && C.save.nextSibling !== C.keep) meta.insertBefore(C.keep, C.save.nextSibling);
    at(C.suggest, document.querySelector('.nav.topwords') || document.querySelector('.topwords'));
  }
}

const WORDS = { saved: 'Saved', saving: 'Saving…', device: 'On this device', unsaved: 'Not saved', conflict: 'Changed elsewhere' };
function setState(state) {
  S.state = state;
  const el = C.save;
  if (!el) return;
  el.dataset.state = state;
  el.textContent = WORDS[state] || '';
  el.title = S.saveProblem && (state === 'device' || state === 'unsaved') ? S.saveProblem
    : state === 'device' ? 'The server cannot be reached. Your words are kept on this device and saved when it answers.'
    : state === 'unsaved' ? 'The server cannot be reached. Keep this chat open: your words are saved when it answers.'
    : state === 'conflict' ? 'This draft changed somewhere else. Choose which text to keep.' : '';
}

function setMode(mode) {
  if (mode !== 'inline' && mode !== 'fullscreen' && mode !== 'pip') return;
  S.mode = mode;
  document.documentElement.dataset.inchatMode = mode;
  if (S.paintFull) S.paintFull();
  if (mode === 'inline') app.sendSizeChanged({ height: INLINE_HEIGHT }).catch(() => {});
}

/* ---- saving --------------------------------------------------------------------------------------------------- */
function edited() {
  if (!S.booted) return;
  clearTimeout(S.journalTimer);
  S.journalTimer = setTimeout(writeJournal, 300);
  later(SAVE_AFTER);
  tellLater();
}
function later(ms) {
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(save, ms);
}
function retryNow() {
  if (S.retry) { clearTimeout(S.retry); S.retry = 0; }
  if (S.state === 'device' || S.state === 'unsaved' || S.state === 'saving') save();
}
function failed(error) {
  S.failures++;
  S.saveProblem = error && error.message || '';
  setState(writeJournal() ? 'device' : 'unsaved');
  if (S.server?.serverPiece && error && !S.conflict) {
    const notice = document.getElementById('inchat-notice');
    if (notice) {
      notice.dataset.saveProblem = 'true';
      notice.textContent = S.saveProblem + (S.journalOk ? ' Your unsaved words are kept on this device.' : ' Keep this chat open to hold your unsaved words.');
      notice.hidden = false;
    }
  }
  const wait = Math.min(30000, 1000 * 2 ** Math.min(S.failures, 5));
  clearTimeout(S.retry);
  S.retry = setTimeout(() => { S.retry = 0; save(); }, wait);
}

async function save() {
  if (!S.booted || S.saving || S.conflict || S.hold || !canSave()) return;
  clearTimeout(S.saveTimer);
  const text = current();
  const comments = commentsWire();
  const commentsKey = JSON.stringify(comments);
  if (text === S.savedText && commentsKey === S.commentsSaved && !S.decisions.length) {
    if (S.state !== 'saved') setState('saved');
    writeJournal();
    return;
  }
  S.saving = true;
  if (S.state !== 'device' && S.state !== 'unsaved') setState('saving');
  try {
    if (text !== S.savedText) {
      S.sending = { text, rev: S.door && !S.server?.serverPiece ? await revisionOf(text) : '' };
      const r = await call('save_draft', { draft_id: S.id, base_revision: S.base, markdown: text }).finally(() => { S.sending = null; });
      if (!r.saved) { S.conflict = r.draft; showConflict(r.draft); setState('conflict'); return; }
      S.base = r.draft.revision;
      S.savedText = text;
      S.server = r.draft;
      Castor.bus.emit('piece:saved', { path: Castor.piecePath() });
    }
    while (S.decisions.length) {
      const d = S.decisions[0];
      const r = await call('decide_suggestion', { draft_id: S.id, suggestion_id: d.id, decision: d.decision, base_revision: S.base, ...(d.decision === 'accepted' ? { markdown: S.savedText } : {}) }).catch((e) => {
        if (e.refused && /already/.test(e.message)) return { saved: true, draft: S.server };
        throw e;
      });
      if (!r.saved) { S.conflict = r.draft; showConflict(r.draft); setState('conflict'); return; }
      S.decisions.shift();
      S.base = r.draft.revision;
      S.server = r.draft;
      Castor.inchatSuggestions && Castor.inchatSuggestions.set(r.draft.suggestions);
    }
    if (commentsKey !== S.commentsSaved) {
      const r = await call('save_comments', { draft_id: S.id, threads: comments });
      S.commentsSaved = commentsKey;
      S.server = r.draft;
    }
    S.failures = 0;
    S.saveProblem = '';
    const notice = document.getElementById('inchat-notice');
    if (notice?.dataset.saveProblem) {
      notice.hidden = true;
      delete notice.dataset.saveProblem;
    }
    writeJournal();
    setState(current() === S.savedText ? 'saved' : 'saving');
    tellLater();
  } catch (e) {
    failed(e);
  } finally {
    S.saving = false;
    if (!S.conflict && !S.retry && (current() !== S.savedText || JSON.stringify(commentsWire()) !== S.commentsSaved)) later(300);
  }
}
function watchComments() {
  if (!S.booted || S.saving) return;
  if (JSON.stringify(commentsWire()) !== S.commentsSaved) { writeJournal(); later(400); tellLater(); }
}
/* Wait for a save in flight, then save what is left, so a decision starts from the saved text. */
async function settle() {
  for (let i = 0; i < 100 && S.saving; i++) await new Promise((r) => setTimeout(r, 50));
  if (!S.saving) await save();
}

/* A suggestion the writer accepted or rejected. Accepting changes the editor's text (one undo step) and saves
   text and decision in one call; offline, both wait here and are saved when the server answers. */
async function decide(s, decision, edit) {
  if (S.conflict) return false;
  await settle();
  if (S.conflict) return false;
  S.hold = true;
  try {
    if (S.server?.serverPiece) {
      // The writer API keeps the exact passage and commit together. Until it confirms, leave
      // the editor's text alone so a refused decision cannot later autosave as a human edit.
      if (current() !== S.savedText) return false;
      const before = current();
      const r = await call('decide_suggestion', { draft_id: S.id, suggestion_id: s.id, decision, base_revision: S.base });
      if (!r.saved || decision === 'accepted' && current() !== before) { S.conflict = r.draft; showConflict(r.draft); setState('conflict'); return false; }
      if (decision === 'accepted' && (!edit || !edit() || current() !== r.draft.markdown)) remount(r.draft.markdown);
      S.base = r.draft.revision;
      S.savedText = r.draft.markdown;
      S.server = r.draft;
      setTimeout(() => Castor.inchatSuggestions.set(r.draft.suggestions), 0);
      writeJournal();
      setState(current() === S.savedText ? 'saved' : 'saving');
      tellLater();
      return true;
    }
    if (edit && !edit()) throw new Error('The editor could not change those words.');
    const text = current();
    if (!canSave()) throw new Error('This chat does not let the editor save.');
    let r;
    try {
      r = await call('decide_suggestion', { draft_id: S.id, suggestion_id: s.id, decision, base_revision: S.base, ...(decision === 'accepted' ? { markdown: text } : {}) });
    } catch (e) {
      if (e.refused) throw e;
      // The server cannot be reached: the decision and the text wait on this device.
      S.decisions.push({ id: s.id, decision });
      S.hold = false;
      failed();
      tellLater();
      return true;
    }
    if (!r.saved) { S.conflict = r.draft; showConflict(r.draft); setState('conflict'); return false; }
    S.base = r.draft.revision;
    S.savedText = decision === 'accepted' ? text : S.savedText;
    S.server = r.draft;
    setTimeout(() => Castor.inchatSuggestions.set(r.draft.suggestions), 0);
    writeJournal();
    setState(current() === S.savedText ? 'saved' : 'saving');
    tellLater();
    return true;
  } finally {
    S.hold = false;
  }
}

/* ---- the draft changed somewhere else ------------------------------------------------------------------------- */
function showConflict(theirs) {
  const n = document.getElementById('inchat-notice');
  if (!n) return;
  delete n.dataset.saveProblem;
  n.hidden = false;
  n.innerHTML = '<p><b>This draft changed somewhere else</b> since you started typing here. Your words are kept on this page.</p>' +
    '<div class="inchat-notice-actions"><button type="button" class="word" data-conflict="mine">Keep my text</button>' +
    '<button type="button" class="word" data-conflict="theirs">Use the newer text</button></div>';
  n.onclick = async (e) => {
    const b = e.target.closest('[data-conflict]');
    if (!b) return;
    n.querySelectorAll('button').forEach((x) => { x.disabled = true; });
    try {
      if (b.dataset.conflict === 'mine') {
        // Saved over the newer text, which stays in the draft's history.
        S.base = theirs.revision;
        S.savedText = theirs.markdown;
        S.conflict = null;
      } else {
        // The writer's words go beside the article as a version before the newer text replaces them here.
        await call('keep_version', { draft_id: S.id, markdown: current(), name: 'kept from the chat' });
        S.conflict = null;
        S.base = theirs.revision;
        S.savedText = theirs.markdown;
        S.server = theirs;
        remount(theirs.markdown);
      }
      n.hidden = true;
      n.innerHTML = '';
      setState('saving');
      await save();
    } catch {
      n.querySelectorAll('button').forEach((x) => { x.disabled = false; });
      failed();
    }
  };
}
/* The editor shows a newer text by being mounted again, with the very options the app mounted it with (app.js
   editorOptions(): onChange, spellcheck, typingHelp, showWriterNotes, showMarks, onComment, ...). The editor's own
   setters (Settings) change that object in place, so it carries the writer's current choices too. Built here instead,
   the spelling marks, typing help, Markdown marks and the writer-notes choice were lost (test/remount.browser.mjs). */
function keepEditorOptions() {
  let editor = Castor.editor || null;
  const wrap = (v) => {
    if (!v || typeof v.mount !== 'function' || v.mount.keepsOptions) return v;
    const mount = v.mount;
    v.mount = function (page, doc, options) { if (options) S.editorOptions = options; return mount.apply(this, arguments); };
    v.mount.keepsOptions = true;
    return v;
  };
  wrap(editor);
  Object.defineProperty(Castor, 'editor', { configurable: true, enumerable: true, get: () => editor, set: (v) => { editor = wrap(v); } });
}
function remount(markdown) {
  const page = document.getElementById('page-article');
  if (!(Castor.editor && Castor.md && page)) return;
  Castor.editor.mount(page, Castor.md.parse(markdown), S.editorOptions || {
    onComment: (a) => Castor.comments && Castor.comments.compose && Castor.comments.compose(a),
  });
}
async function reloadAfterVersion() {
  S.hold = true;
  try {
    const { draft } = await call('read_draft', { draft_id: S.id });
    if (current() !== S.savedText) {
      S.conflict = draft;
      showConflict(draft);
      setState('conflict');
      throw new Error('The version was kept. Choose how to handle the words you typed while it was saving.');
    }
    takeDraft(draft);
    writeJournal();
    tellLater();
  } finally {
    S.hold = false;
  }
}

function takeDraft(draft) {
  if (draft.revision !== S.base && current() === S.savedText && !S.saving) {
    S.base = draft.revision;
    S.savedText = draft.markdown;
    remount(draft.markdown);
  }
  const comments = JSON.stringify((draft.comments || []).map(wireThread));
  if (comments !== S.commentsSaved && JSON.stringify(commentsWire()) === S.commentsSaved) {
    Castor.comments.replaceFromHome(draft.comments || []);
    S.commentsSaved = JSON.stringify(commentsWire());
  }
  S.server = draft;
  Castor.inchatSuggestions?.set(draft.suggestions);
}
/* Another copy of this draft (a newer card in the chat, the assistant's suggestions) may have saved: take its
   text when nothing typed here is waiting, and its suggestions always. */
async function pull() {
  const canRefresh = () => !S.saving && !S.hold && !S.conflict &&
    document.visibilityState !== 'hidden' && !Castor.editor?.isComposing?.();
  if (!S.booted || S.pulling || !canSave() || !canRefresh()) return;
  S.pulling = true;
  try {
    const base = S.base;
    const r = await call('read_draft', { draft_id: S.id });
    const d = r.draft;
    if (!d || !canRefresh() || base !== S.base) return;
    takeDraft(d);
    if (d.passageVersions) await Castor.versions.load();
  } catch { /* the next pull or save says so */ }
  finally {
    S.pulling = false;
  }
}

/* ---- telling the model ---------------------------------------------------------------------------------------- */
function tellLater() {
  clearTimeout(S.tellTimer);
  S.tellTimer = setTimeout(tell, TELL_AFTER);
}
function changeSummary(before, after) {
  if (before === after) return '';
  const a = before.split(/(\s+)/), b = after.split(/(\s+)/);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const cut = a.slice(i, a.length - j).join('').trim(), put = b.slice(i, b.length - j).join('').trim();
  if (cut.length + put.length > 240) return 'They rewrote part of it.';
  if (cut && put) return `They changed “${cut}” to “${put}”.`;
  if (put) return `They added “${put}”.`;
  return `They cut “${cut}”.`;
}
function tell() {
  if (!S.booted || !canTell()) return;
  const text = current();
  const comments = commentsWire();
  const open = comments.filter((c) => !c.done);
  const sug = Castor.inchatSuggestions ? Castor.inchatSuggestions.list() : [];
  const words = (text.match(/\S+/g) || []).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  const structured = {
    source: 'Descant editor in the chat', draftId: S.id, title: S.title, revision: S.base, words, saved: S.state === 'saved',
    changedSinceOpened: text !== S.opened,
    comments: open.map((c) => ({ quote: c.anchor.quote, text: c.text, replies: c.replies.length })),
    suggestions: sug.map((s) => ({ id: s.id, status: s.status })),
  };
  const key = JSON.stringify(structured) + text;
  if (key === S.told) return;
  S.told = key;
  const lines = [`The writer has “${S.title}” (draft ${S.id}) open in the Descant editor in this chat, ${words} words, ${S.state === 'saved' ? 'all saved' : 'some changes not saved yet'}.`];
  if (text !== S.opened) lines.push(changeSummary(S.opened, text) + ' read_draft returns their exact Markdown.');
  if (open.length) lines.push(`Open comments: ${open.map((c) => `${c.anchor.quote ? `“${c.anchor.quote}”: ` : ''}${c.text}`).join(' · ')}`);
  const decided = sug.filter((s) => s.status !== 'pending');
  if (sug.length) lines.push(`Suggestions: ${sug.length - decided.length} waiting${decided.length ? `, ${decided.map((s) => `${s.id} ${s.status}`).join(', ')}` : ''}.`);
  const params = {};
  const kinds = caps().updateModelContext || {};
  const any = !Object.keys(kinds).length;
  if (any || kinds.text) params.content = [{ type: 'text', text: lines.join('\n') }];
  if (any || kinds.structuredContent) params.structuredContent = structured;
  app.updateModelContext(params).catch(() => {});
}

/* ---- the chat talks ------------------------------------------------------------------------------------------- */
async function opened(result) {
  const sc = result && result.structuredContent;
  const draft = sc && sc.draft;
  if (!draft || !draft.id) return;
  if (S.booted || S.opening) {
    // Some hosts reuse the card for a new proposal on the same draft.
    if (draft.id === S.id && Castor.inchatSuggestions) {
      Castor.inchatSuggestions.set(draft.suggestions || []);
      if (draft.passageVersions) Castor.versions.load();
      if (sc.added?.some((s) => !s.passageVersion)) Castor.panels.open('suggestions');
    }
    return;
  }
  S.opening = true;
  let server = draft, fresh = false;
  S.door = typeof draft.door === 'string' && /^https?:\/\//.test(draft.door) ? draft.door : '';
  if (canSave()) {
    // The result may be old (the chat was reloaded): the server's copy is the one to start from.
    try { server = (await call('read_draft', { draft_id: draft.id })).draft || draft; fresh = true; } catch { /* start from the result */ }
  }
  S.page = typeof server.page === 'string' && /^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)[:/])/.test(server.page) ? server.page : '';
  S.id = draft.id;
  S.journalScope = server.serverPiece ? server.serverPiece + ':' + (server.writer?.key || '') + ':' : '';
  const kept = readJournal();
  const opening = { base: server.revision, markdown: server.markdown, comments: server.comments || [], dirty: false, conflict: null };
  if (kept && typeof kept.markdown === 'string') {
    if (kept.markdown !== server.markdown) {
      opening.markdown = kept.markdown;
      opening.dirty = true;
      // Words kept here start from the text they were typed on. Only the server's own copy can say that text has
      // changed since: then the writer chooses now; otherwise the first save asks the server.
      if (kept.base !== server.revision) {
        opening.base = kept.base;
        if (fresh) { opening.conflict = server; S.conflict = server; }
      }
    }
    if (Array.isArray(kept.comments) && JSON.stringify(kept.comments) !== JSON.stringify((server.comments || []).map(wireThread))) { opening.comments = kept.comments; opening.dirty = true; }
    if (Array.isArray(kept.decisions)) S.decisions = kept.decisions;
  }
  boot(server, opening);
  if (sc.added?.some((s) => !s.passageVersion) && Castor.inchatSuggestions.pending()) Castor.panels.open('suggestions');
  tellLater();
}

app.ontoolresult = (params) => { opened(params).catch((e) => console.error('[descant] opening', e)); };
app.onhostcontextchanged = (c) => {
  if (c.displayMode) setMode(c.displayMode);
  if ((c.theme === 'light' || c.theme === 'dark') && window.Castor && Castor.app && Castor.app.setTheme) Castor.app.setTheme(c.theme, false);
};
app.onteardown = async () => { writeJournal(); await save().catch(() => {}); return {}; };

await app.connect();
setMode(ctx().displayMode || 'inline');

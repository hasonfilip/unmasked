// Unmasked web client. Renders everything from the latest server snapshot.
// Protocol: docs/protocol.md. Dev mock: open with ?mock.

const $ = (id) => document.getElementById(id);
const MOCK = new URLSearchParams(location.search).has('mock');
const LS_NAME = 'unmasked:name';
const tokenKey = (code) => `unmasked:${code}`;
const ackKey = (code) => `unmasked:ack:${code}`;
// per-tab first (several tabs on one device keep their own seats), localStorage as fallback after closing the tab
const getToken = (code) => sessionStorage.getItem(tokenKey(code)) || localStorage.getItem(tokenKey(code));
const setToken = (code, t) => { sessionStorage.setItem(tokenKey(code), t); localStorage.setItem(tokenKey(code), t); };
const dropToken = (code) => { sessionStorage.removeItem(tokenKey(code)); localStorage.removeItem(tokenKey(code)); };
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

const S = {
  snap: null,          // latest snapshot
  roles: new Map(),    // id -> role
  playerId: null,
  code: null,
  ws: null,
  backoff: 500,
  sentTokenJoin: false,
  ui: {
    sel: null,          // selected opponent id (board shown)
    picker: null,       // guess picker state {opp, char}
    menu: false,        // table sheet open
    ansHiddenRound: null, // answer sheet swiped away in this round
    ansSeen: { round: null, max: 0 }, // for "1 of 3"
    lastAnswerQ: null,
    sheet: null,        // sheet currently shown
  },
};
const badIcons = new Set();

/* ---------------- utils ---------------- */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function setHTML(el, html) {
  if (el.__html !== html) { el.innerHTML = html; el.__html = html; }
}
function show(el, on) { el.classList.toggle('hidden', !on); }

function role(id) {
  if (!id) return null;
  return S.roles.get(id) || { id, name: id.charAt(0).toUpperCase() + id.slice(1), team: 'townsfolk', ability: '', icon: `icons/${id}.webp` };
}
const isEvil = (r) => r && (r.team === 'minion' || r.team === 'demon');
const initials = (name) => name.split(/[\s'-]+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase();

function iconHTML(r) {
  if (!r.icon || badIcons.has(r.icon)) return `<span class="tk-init">${esc(initials(r.name))}</span>`;
  // icon path is relative to the site root; resolve relative to the page so it also works under /client/
  return `<img class="tk-img" src="${esc(r.icon.replace(/^\//, ''))}" data-icon="${esc(r.icon)}" alt="" draggable="false">`;
}
// small static token (strip, results, cards)
function tok(id, cls = '') {
  const r = role(id);
  if (!r) return '';
  return `<span class="tok ${cls}" role="img" aria-label="${esc(r.name)}"><span class="tkf">${iconHTML(r)}</span></span>`;
}
// big flippable board token
function boardTok(id, { cls = '', action = 'flip', pressed = null } = {}) {
  const r = role(id);
  return `<div class="tw ${cls}" data-char="${esc(id)}">
    <button type="button" class="tk" data-action="${action}" data-char="${esc(id)}" aria-label="${esc(r.name)}"${pressed == null ? '' : ` aria-pressed="${pressed}"`}>
      <span class="tki"><span class="tkf">${iconHTML(r)}</span><span class="tkb">${iconHTML(r)}</span></span>
    </button><span class="shroud" aria-hidden="true"></span>
    <div class="tn">${esc(r.name)}</div></div>`;
}

// broken icon -> initials (error doesn't bubble, so capture)
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.classList.contains('tk-img')) return;
  badIcons.add(img.dataset.icon);
  const r = [...S.roles.values()].find((x) => x.icon === img.dataset.icon);
  const span = document.createElement('span');
  span.className = 'tk-init';
  span.textContent = initials(r ? r.name : '?');
  img.replaceWith(span);
}, true);

const players = () => S.snap?.players || [];
const player = (id) => players().find((p) => p.id === id);
const pname = (id) => (id == null ? 'Your hunter' : player(id)?.name ?? '?');
const me = () => player(S.snap?.you);
const amHost = () => S.snap && S.snap.hostId === S.snap.you;

function hue(name) {
  let h = 0;
  for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}
function av(p, cls = '', dot = false) {
  const name = p?.name || '?';
  return `<span class="av ${cls}" style="--h:${hue(name)}" aria-hidden="true">${esc(name.trim().charAt(0).toUpperCase() || '?')}${dot ? '<span class="wdot"></span>' : ''}</span>`;
}

function namesList(names) {
  if (names.length <= 1) return names.join('');
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}

function toast(text, kind = '') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = text;
  $('toasts').appendChild(t);
  setTimeout(() => t.classList.add('bye'), 3800);
  setTimeout(() => t.remove(), 4300);
}

function ansKind(v) { return v === 'yes' ? 'yes' : v === 'no' ? 'no' : (v === '—' || v === 'out') ? 'none' : 'text'; }
function ansLabel(v) { return v === 'yes' ? 'Yes' : v === 'no' ? 'No' : v === '—' ? 'no answer' : v; }
function ansBadge(v) {
  if (v === undefined) return '<span class="ans wait" aria-label="waiting"><span class="dots"><i></i><i></i><i></i></span></span>';
  return `<span class="ans ${ansKind(v)}">${esc(ansLabel(v))}</span>`;
}

/* ---------------- networking ---------------- */

function connect() {
  if (MOCK) return;
  const wsUrl = new URL('ws', location.href); // relative, so the game also works under a sub-path
  wsUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'; wsUrl.hash = ''; wsUrl.search = '';
  const ws = new WebSocket(wsUrl);
  S.ws = ws;
  ws.onopen = () => {
    S.backoff = 500;
    show($('conn'), false);
    const code = hashCode();
    const token = code && getToken(code);
    if (code && token && !S.noRejoin) {
      S.sentTokenJoin = true;
      ws.send(JSON.stringify({ t: 'join', code, name: savedName() || 'Player', token }));
    }
  };
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    onMessage(m);
  };
  ws.onclose = () => {
    if (S.ws !== ws) return;
    show($('conn'), true);
    setTimeout(connect, S.backoff);
    S.backoff = Math.min(S.backoff * 2, 8000);
  };
}

function send(msg) {
  if (MOCK) return mockSend(msg);
  if (!S.ws || S.ws.readyState !== 1) { toast('Not connected', 'err'); return; }
  S.ws.send(JSON.stringify(msg));
}

function onMessage(m) {
  switch (m.t) {
    case 'joined':
      S.code = m.code; S.playerId = m.playerId; S.sentTokenJoin = false; S.noRejoin = false;
      setToken(m.code, m.token);
      if (location.hash !== `#${m.code}`) history.replaceState(null, '', `${location.pathname}${location.search}#${m.code}`);
      break;
    case 'state': {
      const { t, ...snap } = m;
      const prev = S.snap;
      S.snap = snap;
      S.code = snap.code;
      if (prev?.phase !== 'playing' && snap.phase === 'playing') onGameStart();
      render();
      break;
    }
    case 'event': toast(m.text); break;
    case 'left':
      if (m.reason === 'elsewhere') {
        // seat opened in another tab: keep token, stop auto-rejoin fights
        S.noRejoin = true;
        toast('Opened in another tab', 'err');
        break;
      }
      if (S.code) dropToken(S.code);
      if (m.reason === 'kick') toast('You were removed from the room', 'err');
      goHome();
      break;
    case 'error':
      if (S.sentTokenJoin && !S.snap) {
        // stale token / room gone
        S.sentTokenJoin = false;
        const code = hashCode();
        if (code) dropToken(code);
      }
      toast(m.msg, 'err');
      break;
  }
}

function onGameStart() {
  S.ui.sel = null; S.ui.ansHiddenRound = null; S.ui.ansSeen = { round: null, max: 0 };
  if (S.snap.game?.round === 1 && S.snap.game.step === 'ask' && !S.snap.game.myQuestions.length) toast('New game · everyone asks at once');
}

const hashCode = () => (location.hash.replace('#', '').toUpperCase().match(/^[A-Z]{4}$/) || [null])[0];
const savedName = () => localStorage.getItem(LS_NAME) || '';

/* ---------------- render ---------------- */

let curScreen = null;
function screen(name) {
  if (curScreen === name) return;
  curScreen = name;
  for (const s of ['home', 'lobby', 'game', 'results']) show($(`s-${s}`), s === name);
  document.body.classList.toggle('in-game', name === 'game');
  if (name !== 'game') { S.ui.picker = null; S.ui.menu = false; }
  window.scrollTo(0, 0);
}

function render() {
  const s = S.snap;
  if (!s) { screen('home'); renderHome(); }
  else if (s.phase === 'lobby') { screen('lobby'); renderLobby(); }
  else if (s.phase === 'playing') { screen('game'); renderGame(); }
  else { screen('results'); renderResults(); }
  syncOverlays();
}

/* --- home --- */
const codeBoxes = () => [...$('home-code').querySelectorAll('.codebox')];
const getCode = () => codeBoxes().map((b) => b.value).join('').toUpperCase();
function setCode(str) {
  const letters = String(str || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  codeBoxes().forEach((b, i) => { b.value = letters[i] || ''; });
}

function renderHome() {
  const n = $('home-name');
  if (!n.value && document.activeElement !== n) n.value = savedName();
  const code = hashCode();
  if (code && !getCode()) setCode(code);
}

/* --- lobby --- */
const autoSize = (n) => (n <= 4 ? 20 : n <= 8 ? 24 : 30);

function playerRow(p, { kick = false, extra = '' } = {}) {
  const s = S.snap;
  return `<li class="${p.connected ? '' : 'dc'} ${p.alive ? '' : 'out'}">
    ${p.character && !p.alive ? tok(p.character, 'grey') : av(p, 'sm')}
    <span class="pn">${esc(p.name)}${p.id === s.you ? ' <small>(you)</small>' : ''}${p.connected ? '' : ' <small>· offline</small>'}</span>
    ${extra}
    ${p.isHost ? '<span class="badge gold">host</span>' : ''}
    ${kick ? `<button class="btn tiny outline" data-action="kick" data-id="${p.id}" aria-label="Kick ${esc(p.name)}">Kick</button>` : ''}
  </li>`;
}

function renderLobby() {
  const s = S.snap, host = amHost();
  setHTML($('lobby-code'), [...s.code].map((c) => `<span class="codetile">${esc(c)}</span>`).join(''));
  $('lobby-code').setAttribute('aria-label', `Room code ${s.code.split('').join(' ')}`);
  setHTML($('lobby-count'), `${s.players.length}/20`);
  setHTML($('lobby-players'), s.players.map((p) => playerRow(p, { kick: host && p.id !== s.you })).join(''));
  setHTML($('lobby-host-note'), host ? '' : 'host decides');

  const bs = $('set-boardSize');
  const auto = autoSize(s.players.length);
  let opts = `<option value="auto">Auto (${auto})</option>`;
  for (let i = 12; i <= 40; i += 2) opts += `<option value="${i}">${i}</option>`;
  setHTML(bs, opts);

  const vals = { mode: s.settings.mode, boardSize: s.settings.boardSize == null ? 'auto' : String(s.settings.boardSize), pool: s.settings.pool, timer: String(s.settings.timer) };
  for (const k of Object.keys(vals)) {
    const el = $(`set-${k}`);
    el.disabled = !host;
    if (document.activeElement !== el) {
      if (k === 'boardSize' && ![...el.options].some((o) => o.value === vals[k])) {
        el.insertAdjacentHTML('beforeend', `<option value="${vals[k]}">${vals[k]}</option>`); el.__html = null;
      }
      el.value = vals[k];
    }
  }
  setHTML($('mode-help'), s.settings.mode === 'ring'
    ? 'Ring: you only know your target. Ask and guess only them — someone secret is hunting you. 3+ players.'
    : 'Free-for-all: everyone asks everyone at once. Guess anyone, any time — guess wrong and you\'re out.');
  const need = s.settings.mode === 'ring' ? 3 : 2;
  show($('btn-start'), host);
  $('btn-start').disabled = s.players.length < need;
  const wait = host ? (s.players.length < need ? `Waiting for players — need ${need}+` : '') : 'Waiting for the host to start';
  show($('lobby-wait'), !!wait);
  setHTML($('lobby-wait-text'), esc(wait));
}

/* --- game --- */
const isRing = () => S.snap?.settings.mode === 'ring';
function oppIds() {
  const g = S.snap.game;
  const order = players().map((p) => p.id);
  return Object.keys(g.boards).sort((a, b) => order.indexOf(a) - order.indexOf(b));
}
function boardLeft(oppId) {
  const g = S.snap.game, b = g.boards[oppId];
  return b ? g.board.length - b.flipped.length : 0;
}

function renderGame() {
  const s = S.snap, g = s.game, my = me(), ring = isRing();
  const alive = !!my?.alive;

  // selection
  const opps = oppIds();
  if (ring) S.ui.sel = g.target && g.boards[g.target] ? g.target : opps[0] || null;
  else if (!opps.includes(S.ui.sel)) S.ui.sel = opps.find((id) => player(id)?.alive) || opps[0] || null;

  // top bar
  setHTML($('g-round'), `R${g.round} · ${g.step === 'ask' ? 'ASK' : 'ANSWER'}<span class="mono" data-timer></span>`);

  renderPressure();

  // out banner
  const banner = $('g-out-banner');
  if (!alive && my) {
    show(banner, true);
    setHTML(banner, `${my.character ? tok(my.character, 'grey') : ''}<span>You're out — ${esc(outText(my))}. Watching the rest.</span>`);
  } else show(banner, false);

  renderStrip(opps);
  renderQChips();
  renderBoard();

  const n = g.myQuestions.length;
  setHTML($('g-loglink'), `Your questions <b>${n}</b> ›`);

  renderLog();
  renderDock();
  renderAnswerSheet();
  renderResultSheet();
  renderMenu();
  if (S.ui.picker) renderPicker();
  tickDeadline();
}

function renderPressure() {
  const g = S.snap.game, total = g.board.length, ring = isRing();
  const bar = (label, left) => {
    const flipped = Math.max(0, total - left);
    let segs = '';
    for (let i = 0; i < total; i++) segs += `<i class="${i < flipped ? 'on' : ''}"></i>`;
    return `<div class="pbar ${left <= 3 ? 'hot' : ''}" role="img" aria-label="${esc(label.replace(/<[^>]+>/g, ''))}: ${left} candidates left on you">
      <span class="lab">${label}</span><span class="segs">${segs}</span><span class="num">${left} left</span></div>`;
  };
  if (!me()?.alive || !g.pressure.length) { setHTML($('g-pressure'), ''); return; }
  if (ring) { setHTML($('g-pressure'), bar('Your hunter', g.pressure[0].left)); return; }
  const list = g.pressure.filter((x) => player(x.from)?.alive).sort((a, b) => a.left - b.left);
  const shown = list.length <= 3 ? list : list.slice(0, 1);
  setHTML($('g-pressure'), shown.map((x, i) => bar(list.length > 3 && i === 0 ? `Closest · <b>${esc(pname(x.from))}</b>` : `<b>${esc(pname(x.from))}</b> on you`, x.left)).join(''));
}

function renderStrip(opps) {
  const g = S.snap.game, ring = isRing();
  if (ring) {
    const t = g.target ? player(g.target) : null;
    setHTML($('g-strip'), t ? `<button class="opp sel target" data-action="sel" data-id="${t.id}" aria-pressed="true">
      ${t.character ? tok(t.character) : av(t, '', g.waitingOn.includes(t.id))}
      <span class="opp-t"><span class="opp-k">Your target</span><span class="opp-n">${esc(t.name)}${t.connected ? '' : ' · offline'}</span><span class="opp-l">${boardLeft(t.id)} left</span></span></button>`
      : '');
    return;
  }
  setHTML($('g-strip'), opps.map((id) => {
    const p = player(id); if (!p) return '';
    const waiting = p.alive && g.waitingOn.includes(id);
    const sel = id === S.ui.sel;
    const face = p.character ? tok(p.character, p.alive ? '' : 'grey') : av(p, '', waiting);
    const sub = p.alive ? `${boardLeft(id)} left` : `out · ${esc(role(p.character)?.name || '')}`;
    return `<button class="opp ${sel ? 'sel' : ''} ${p.alive ? '' : 'out'} ${p.connected ? '' : 'dc'}" data-action="sel" data-id="${id}" aria-pressed="${sel}" title="${esc(p.name)}${p.connected ? '' : ' (offline)'}">
      ${face}<span class="opp-t"><span class="opp-n">${esc(p.name)}</span><span class="opp-l">${sub}</span></span></button>`;
  }).join(''));
}

function expectedResponders(q) {
  // best-effort pending list for the current round's question
  const g = S.snap.game;
  if (q.round !== g.round || g.step !== 'answer') return [];
  const ids = isRing() ? [g.target] : players().filter((p) => p.alive && p.id !== S.snap.you).map((p) => p.id);
  return ids.filter((id) => id && !(id in q.answers));
}

function renderQChips() {
  const g = S.snap.game, opp = S.ui.sel;
  if (!opp) { setHTML($('g-qchips'), ''); return; }
  const rows = g.myQuestions.filter((q) => opp in q.answers || expectedResponders(q).includes(opp));
  const max = 6;
  const html = rows.slice(0, max).map((q) => `<span class="qchip" title="${esc(q.text)}"><span class="qchip-q">${esc(q.text)}</span>${ansBadge(q.answers[opp])}</span>`).join('')
    + (rows.length > max ? `<button class="qchip more" data-action="to-log">+${rows.length - max} more</button>` : '');
  setHTML($('g-qchips'), html);
  $('g-qchips').setAttribute('aria-label', `${pname(opp)}'s answers to your questions`);
}

function outText(p) {
  const o = p.out; if (!o) return '';
  if (o.kind === 'hit') return `unmasked by ${pname(o.by)} in round ${o.round}`;
  if (o.kind === 'miss') return `wrong guess in round ${o.round}`;
  if (o.kind === 'kick') return `removed in round ${o.round}`;
  return `left in round ${o.round}`;
}

let boardKey = null;
function renderBoard() {
  const g = S.snap.game, el = $('g-board'), opp = S.ui.sel, b = opp && g.boards[opp];
  const key = `${opp}|${b ? 1 : 0}|${g.board.join(',')}`;
  const flipped = new Set(b?.flipped || []), locked = new Set(b?.locked || []);
  const mine = me()?.character;
  const cls = (c) => `bt ${flipped.has(c) ? 'down' : ''} ${locked.has(c) ? 'locked' : ''} ${c === mine ? 'mine' : ''}`;
  if (key !== boardKey) {
    // fresh nodes get their state baked in, so switching boards doesn't replay flips
    boardKey = key;
    el.innerHTML = b ? g.board.map((id) => boardTok(id, { cls: cls(id), pressed: flipped.has(id) })).join('')
      : '<p class="empty" style="grid-column:1/-1">No board to track right now.</p>';
  }
  if (!b) return;
  el.setAttribute('aria-label', `Your board for ${pname(opp)}`);
  const revealed = new Map(players().filter((x) => !x.alive && x.character).map((x) => [x.character, x.name]));
  for (const t of el.children) {
    const c = t.dataset.char; if (!c) continue;
    const down = flipped.has(c), lk = locked.has(c);
    t.classList.toggle('down', down);
    t.classList.toggle('locked', lk);
    t.classList.toggle('mine', c === mine);
    const btn = t.firstElementChild;
    btn.setAttribute('aria-pressed', String(down));
    btn.disabled = lk;
    const name = esc(role(c).name);
    const label = c === mine ? `${name} · you` : lk && revealed.has(c) ? `${name} · <span class="tn-who">${esc(revealed.get(c))}</span>` : name;
    setHTML(t.lastElementChild, label);
  }
}

function renderLog() {
  const g = S.snap.game;
  const qs = g.myQuestions.slice().sort((a, b) => a.round - b.round);
  if (!qs.length) { setHTML($('g-log-body'), '<p class="empty">No questions yet. Ask one below.</p>'); return; }
  let html = '', lastRound = null;
  for (const q of qs) {
    if (q.round !== lastRound) { html += `<div class="rsep">R${q.round}</div>`; lastRound = q.round; }
    html += `<div class="bub me">${esc(q.text)}</div>`;
    const ids = [...Object.keys(q.answers), ...expectedResponders(q)];
    html += `<div class="answers">${ids.map((pid) => `<span class="ansrow"><span class="nm">${esc(pname(pid))}</span>${ansBadge(q.answers[pid])}</span>`).join('') || '<span class="small muted">no answers</span>'}</div>`;
  }
  setHTML($('g-log-body'), html);
}

function renderDock() {
  const s = S.snap, g = s.game, my = me(), alive = !!my?.alive, ring = isRing();
  const askEl = $('a-ask'), alertEl = $('a-alert'), waitEl = $('a-wait');
  let mode = 'wait';
  if (alive && g.step === 'ask' && !g.asked) mode = 'ask';
  else if (alive && g.step === 'answer' && g.toAnswer.length) mode = 'alert';
  show(askEl, mode === 'ask'); show(alertEl, mode === 'alert'); show(waitEl, mode === 'wait');

  if (mode === 'ask') {
    setHTML($('a-ask-label'), ring ? `Ask ${esc(pname(g.target))} a yes/no question` : 'Your turn — ask a yes/no question');
    $('ask-input').placeholder = ring ? `Ask ${pname(g.target)}…` : 'Type your question…';
  } else if (mode === 'alert') {
    const q = g.toAnswer[0];
    const { index, total } = answerCounter();
    setHTML($('a-alert-label'), `${esc(q.from == null ? 'Your hunter' : pname(q.from))} asked${total > 1 ? ` · ${index} of ${total}` : ''}`);
    setHTML($('a-alert-q'), esc(q.text));
  } else {
    show($('a-wait-guess'), alive);
    show($('a-wait-dots'), alive);
    setHTML($('a-wait-text'), alive ? esc(waitingText()) : 'You\'re out — spectating');
  }
}

function waitingText() {
  const g = S.snap.game;
  const w = g.waitingOn.filter((id) => id !== S.snap.you && player(id)?.alive);
  if (!w.length) return 'Next round starting…';
  const names = namesList(w.map(pname));
  return g.step === 'ask' ? `Waiting for ${names} to ask` : `Waiting for ${names} to answer`;
}

function tickDeadline() {
  const g = S.snap?.game;
  const els = document.querySelectorAll('[data-timer]');
  let txt = '', urgent = false;
  if (g && g.deadline && S.snap.phase === 'playing') {
    const sec = Math.max(0, Math.ceil((g.deadline - Date.now()) / 1000));
    txt = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
    urgent = sec <= 10;
  }
  for (const el of els) {
    const t = el.closest('.roundpill') && txt ? ` · ${txt}` : txt;
    if (el.textContent !== t) el.textContent = t;
    el.classList.toggle('urgent', urgent);
  }
}
setInterval(tickDeadline, 250);

/* --- sheets: answer / result / menu --- */

function answerCounter() {
  const g = S.snap.game, n = g.toAnswer.length;
  if (S.ui.ansSeen.round !== g.round) S.ui.ansSeen = { round: g.round, max: 0 };
  S.ui.ansSeen.max = Math.max(S.ui.ansSeen.max, n);
  const total = S.ui.ansSeen.max;
  return { index: total - n + 1, total };
}

function answerWanted() {
  const s = S.snap, g = s?.game;
  return !!(s && s.phase === 'playing' && me()?.alive && g.step === 'answer' && g.toAnswer.length && S.ui.ansHiddenRound !== g.round);
}

function renderAnswerSheet() {
  const g = S.snap.game, my = me();
  if (!g.toAnswer.length || !my?.character) return;
  const q = g.toAnswer[0];
  const { index, total } = answerCounter();
  setHTML($('ans-label'), `${esc(q.from == null ? 'Your hunter' : pname(q.from))} asked`);
  setHTML($('ans-count'), total > 1 ? `${index} of ${total}` : '');
  const qb = $('ans-q');
  if (S.ui.lastAnswerQ !== q.questionId) {
    S.ui.lastAnswerQ = q.questionId;
    qb.textContent = q.text; qb.__html = null;
    qb.classList.remove('swap'); void qb.offsetWidth; qb.classList.add('swap');
  }
  const r = role(my.character);
  setHTML($('ans-me'), `${tok(my.character)}<div><b class="${isEvil(r) ? 'evil' : ''}">You are the ${esc(r.name)}.</b> ${esc(r.ability)}</div>`);
}

function latestComplete() {
  const s = S.snap, g = s?.game;
  if (!s || s.phase !== 'playing' || !me()?.alive) return null;
  const q = g.myQuestions[0];
  if (!q || !Object.keys(q.answers).length || q.round < g.round - 1) return null;
  if (sessionStorage.getItem(ackKey(s.code)) === q.id) return null;
  const done = q.round < g.round || (g.step === 'answer' && expectedResponders(q).length === 0);
  return done ? q : null;
}

function renderResultSheet() {
  const q = latestComplete();
  if (!q) return;
  setHTML($('res-q'), esc(q.text));
  setHTML($('res-answers'), Object.entries(q.answers).map(([pid, v], i) => `<div class="res-row" style="animation-delay:${i * 0.08}s">
    <span class="nm">${esc(pname(pid))}</span><span class="big-ans ${ansKind(v)}">${esc(ansLabel(v))}</span></div>`).join(''));
}
function ackResult() {
  const q = latestComplete();
  if (q) sessionStorage.setItem(ackKey(S.snap.code), q.id);
}

function renderMenu() {
  const s = S.snap, host = amHost(), g = s.game;
  setHTML($('menu-code'), `ROOM ${esc(s.code)}`);
  setHTML($('menu-players'), s.players.map((p) => {
    let extra = '';
    if (!p.alive) extra = `<span class="badge red">${esc(p.character ? role(p.character).name : 'out')}</span>`;
    else if (p.character && p.id !== s.you) extra = `<span class="badge">${esc(role(p.character).name)}</span>`;
    else if (g.waitingOn.includes(p.id)) extra = `<span class="badge">${g.step === 'ask' ? 'asking' : 'answering'}</span>`;
    return playerRow(p, { kick: host && p.alive && p.id !== s.you, extra });
  }).join(''));
}

function wantedSheet() {
  if (curScreen !== 'game' || S.ui.picker) return null;
  if (S.ui.menu) return 'menu';
  if (answerWanted()) return 'answer';
  if (latestComplete()) return 'result';
  return null;
}

function syncOverlays() {
  const want = wantedSheet();
  if (want !== S.ui.sheet) {
    for (const k of ['answer', 'result', 'menu']) {
      const el = $(`sh-${k}`);
      show(el, k === want);
      el.style.transform = '';
    }
    S.ui.sheet = want;
    if (want) {
      const el = $(`sh-${want}`);
      const ae = document.activeElement;
      el.tabIndex = -1;
      // don't yank focus out of a text field the user is typing in
      if (!el.contains(ae)) el.focus({ preventScroll: true });
    }
  }
  const pickerOpen = !!S.ui.picker && curScreen === 'game';
  show($('sh-guess'), pickerOpen);
  show($('scrim'), !!want);
  document.body.classList.toggle('locked', !!want || pickerOpen);
}

function dismissSheet() {
  const g = S.snap?.game;
  if (S.ui.sheet === 'answer' && g) S.ui.ansHiddenRound = g.round;
  else if (S.ui.sheet === 'result') ackResult();
  else if (S.ui.sheet === 'menu') S.ui.menu = false;
  render();
}

// swipe down on the grab bar
let drag = null;
document.addEventListener('pointerdown', (e) => {
  const grab = e.target.closest('[data-grab]');
  if (!grab) return;
  const sheet = grab.closest('.sheet');
  drag = { sheet, y0: e.clientY, dy: 0, id: e.pointerId };
  grab.setPointerCapture(e.pointerId);
  sheet.classList.add('dragging');
});
document.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  drag.dy = Math.max(0, e.clientY - drag.y0);
  drag.sheet.style.transform = `translate(-50%, ${drag.dy}px)`;
});
const endDrag = (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  const { sheet, dy } = drag;
  drag = null;
  sheet.classList.remove('dragging');
  if (dy > 70) { sheet.style.transform = ''; dismissSheet(); return; }
  if (dy < 6 && e.type === 'pointerup') { sheet.style.transform = ''; dismissSheet(); return; } // tap on the handle
  sheet.classList.add('settle');
  sheet.style.transform = '';
  setTimeout(() => sheet.classList.remove('settle'), 220);
};
document.addEventListener('pointerup', endDrag);
document.addEventListener('pointercancel', endDrag);

/* --- guess picker --- */
function guessable() {
  const g = S.snap.game;
  if (isRing()) return g.target && player(g.target)?.alive ? [g.target] : [];
  return oppIds().filter((id) => player(id)?.alive);
}
function openPicker() {
  const opts = guessable();
  if (!opts.length) return;
  const opp = opts.length === 1 ? opts[0] : (opts.includes(S.ui.sel) ? S.ui.sel : null);
  S.ui.picker = { opp, char: null };
  renderPicker();
  syncOverlays();
  $('sh-guess').querySelector('.guess-col').scrollTop = 0;
  $('sh-guess').querySelector('[data-action="pk-close"]').focus({ preventScroll: true });
}
function closePicker() { S.ui.picker = null; syncOverlays(); }

function renderPicker() {
  const pk = S.ui.picker, s = S.snap, g = s?.game;
  if (!pk || !g || s.phase !== 'playing' || !me()?.alive) { S.ui.picker = null; return; }
  const opts = guessable();
  if (pk.opp && !opts.includes(pk.opp)) { pk.opp = opts.length === 1 ? opts[0] : null; pk.char = null; }
  if (!opts.length) { S.ui.picker = null; return; }

  setHTML($('pk-opps'), opts.length > 1 ? opts.map((id) => {
    const p = player(id);
    return `<button class="opp ${id === pk.opp ? 'sel' : ''}" data-action="pk-opp" data-id="${id}" aria-pressed="${id === pk.opp}">${av(p)}<span class="opp-t"><span class="opp-n">${esc(p.name)}</span><span class="opp-l">${boardLeft(id)} left</span></span></button>`;
  }).join('') : '');

  let cands = [];
  if (pk.opp) {
    const flipped = new Set(g.boards[pk.opp]?.flipped || []);
    cands = g.board.filter((c) => !flipped.has(c));
    if (pk.char && !cands.includes(pk.char)) pk.char = null;
  }
  setHTML($('pk-left'), pk.opp ? `${cands.length} LEFT` : '');
  setHTML($('pk-sub'), `${pk.opp && opts.length === 1 ? `Unmasking <b>${esc(pname(pk.opp))}</b>. ` : ''}One shot. Guess wrong and you're out.`);
  setHTML($('pk-grid'), pk.opp
    ? cands.map((c) => boardTok(c, { cls: c === pk.char ? 'picked' : '', action: 'pk-char', pressed: c === pk.char })).join('') || '<p class="empty pk-empty">Nothing left — unflip something first.</p>'
    : '<p class="empty pk-empty">Who are you unmasking? Pick an opponent above.</p>');
  const go = $('pk-go');
  go.disabled = !(pk.opp && pk.char);
  go.textContent = pk.opp && pk.char ? `Unmask ${pname(pk.opp)} as the ${role(pk.char).name}` : 'Pick a character';
}

/* --- results --- */
function renderResults() {
  const s = S.snap, g = s.game;
  if (!g) return;
  const my = me(), w = g.winner && player(g.winner), iWon = g.winner === s.you;

  setHTML($('r-banner'), iWon ? '<div class="banner">You win!</div>'
    : w ? `<div class="banner red">${esc(w.name)} wins!</div>` : '<div class="banner red">Game over</div>');

  let line = '';
  if (iWon) {
    const hits = g.guesses.filter((x) => x.by === s.you && x.hit);
    line = hits.length === 1 ? `You guessed the <b>${esc(role(hits[0].characterId).name)}</b>. Nailed it.`
      : hits.length > 1 ? `You unmasked <b>${hits.length}</b> players. Last one standing.` : 'Last one standing.';
  } else if (my?.out) {
    const o = my.out;
    if (o.kind === 'hit') line = `<b>${esc(pname(o.by))}</b> worked out you were the <b>${esc(role(my.character)?.name)}</b>.`;
    else if (o.kind === 'miss') {
      const x = g.guesses.find((y) => y.by === s.you && !y.hit);
      line = x ? `You guessed <b>${esc(pname(x.target))}</b> was the <b>${esc(role(x.characterId).name)}</b>. Not quite.` : 'Wrong guess.';
    } else line = o.kind === 'kick' ? 'You were removed from the game.' : 'You left the game.';
    if (w) line += ` ${esc(w.name)} was the <b>${esc(role(w.character)?.name)}</b>.`;
  }
  setHTML($('r-line'), line);

  const ordered = s.players.slice().sort((a, b) => (a.id === g.winner ? -1 : b.id === g.winner ? 1 : (b.out?.n || 0) - (a.out?.n || 0)));
  setHTML($('r-players'), ordered.map((p) => `<div class="rp ${p.id === g.winner ? 'win' : ''} ${p.out ? 'out' : ''} ${p.id === s.you ? 'me' : ''}">
    ${p.character ? tok(p.character) : av(p)}
    <span class="rp-badge">${p.id === g.winner ? 'WIN' : p.out ? `#${p.out.n}` : ''}</span>
    <span class="rp-n">${esc(p.name)}${p.id === s.you ? ' · you' : ''}</span>
    <span class="rp-c">${p.character ? esc(role(p.character).name) : '?'}</span></div>`).join(''));

  const asked = (g.allQuestions || []).filter((q) => q.from === s.you).length;
  const rounds = my?.out ? my.out.round : g.round;
  const hits = g.guesses.filter((x) => x.by === s.you && x.hit).length;
  setHTML($('r-stats'), [[asked, 'Questions'], [rounds, 'Rounds'], [hits, hits === 1 ? 'Unmasked' : 'Unmasked']]
    .map(([v, l]) => `<div class="stat"><b>${v}</b><span>${l}</span></div>`).join(''));

  setHTML($('r-timeline'), timeline().map((e) => `<li>${e.char ? tok(e.char, 'grey') : ''}<span class="rn">R${e.round}</span><span>${e.html}</span></li>`).join('')
    || '<li class="muted">Nobody went out.</li>');

  const favs = new Set(g.favs || []);
  const favItems = favEntries(favs);
  setHTML($('r-favs'), favItems.length ? favItems.map((f) => `<div><div class="fq">${esc(pname(f.q.from))}: ${esc(f.q.text)}</div>${f.answers.map(([pid, v]) => `<div class="fa">${esc(pname(pid))}: ${esc(ansLabel(v))}</div>`).join('')}</div>`).join('')
    : '<span class="muted">No favourites yet. Double-tap a question or answer below.</span>');

  const qs = (g.allQuestions || []).slice().sort((a, b) => a.round - b.round);
  let html = '', lastRound = null;
  for (const q of qs) {
    if (q.round !== lastRound) { html += `<div class="rsep">R${q.round}</div>`; lastRound = q.round; }
    const mine = q.from === s.you;
    html += `<div class="bub ${mine ? 'me' : 'them'} fav-target ${favs.has(q.id) ? 'faved' : ''}" data-fav="${esc(q.id)}">${mine ? '' : `<span class="by">${esc(pname(q.from))}</span>`}${esc(q.text)}<span class="heart" aria-hidden="true">❤️</span></div>`;
    html += `<div class="answers ${mine ? 'right' : ''}">${Object.entries(q.answers).map(([pid, v]) => {
      const id = `${q.id}:${pid}`;
      return `<span class="ansrow fav-target ${favs.has(id) ? 'faved' : ''}" data-fav="${esc(id)}"><span class="nm">${esc(pname(pid))}</span>${ansBadge(v)}<span class="heart" aria-hidden="true">❤️</span></span>`;
    }).join('')}</div>`;
  }
  setHTML($('r-log'), html || '<p class="empty">No questions were asked.</p>');

  const host = amHost();
  show($('btn-rematch'), host); show($('btn-to-lobby'), host);
  show($('btn-rematch').parentElement, host);
  show($('r-wait'), !host);
}

function favEntries(favs) {
  const out = [];
  for (const q of S.snap.game.allQuestions || []) {
    const qFav = favs.has(q.id);
    const aFav = Object.entries(q.answers).filter(([pid]) => favs.has(`${q.id}:${pid}`));
    if (qFav || aFav.length) out.push({ q, answers: qFav ? Object.entries(q.answers) : aFav });
  }
  return out;
}

function timeline() {
  const g = S.snap.game;
  return players().filter((p) => p.out).sort((a, b) => a.out.n - b.out.n).map((p) => {
    const o = p.out, ch = p.character && role(p.character).name;
    let html;
    if (o.kind === 'hit') html = `<b>${esc(pname(o.by))}</b> unmasked <b>${esc(p.name)}</b> — ${esc(ch)} <span class="hit">hit</span>`;
    else if (o.kind === 'miss') {
      const x = g.guesses.find((y) => y.by === p.id && !y.hit);
      html = `<b>${esc(p.name)}</b> guessed ${esc(pname(x?.target ?? o.by))} as ${esc(x ? role(x.characterId).name : '?')} <span class="miss">miss</span>`;
    } else html = `<b>${esc(p.name)}</b> ${o.kind === 'kick' ? 'was removed' : 'left'}`;
    return { round: o.round, char: p.character, html, text: html.replace(/<[^>]+>/g, '') };
  });
}

function resultsText() {
  const s = S.snap, g = s.game, w = g.winner && player(g.winner);
  const lines = [`Unmasked · room ${s.code} · ${s.settings.mode === 'ring' ? 'Ring' : 'Free-for-all'} · ${g.round} rounds`];
  lines.push(w ? `Winner: ${w.name} (${role(w.character).name})` : 'No winner');
  lines.push('', 'Characters:');
  for (const p of s.players) lines.push(`- ${p.name}: ${p.character ? role(p.character).name : '?'}`);
  const tl = timeline();
  if (tl.length) { lines.push('', 'Eliminations:'); for (const e of tl) lines.push(`R${e.round} ${e.text}`); }
  const favLines = [];
  for (const f of favEntries(new Set(g.favs || []))) {
    favLines.push(`♥ ${pname(f.q.from)}: ${f.q.text}`);
    for (const [pid, v] of f.answers) favLines.push(`   ${pname(pid)}: ${v}`);
  }
  if (favLines.length) lines.push('', 'Favourites:', ...favLines);
  return lines.join('\n');
}

/* ---------------- input ---------------- */

function submitAsk() {
  const inp = $('ask-input'), text = inp.value.trim();
  if (!text) { inp.focus(); return; }
  send({ t: 'ask', text: text.slice(0, 140) });
  inp.value = '';
}
function submitAnswer(value) {
  const q = S.snap?.game?.toAnswer?.[0];
  if (!q) return;
  send({ t: 'answer', questionId: q.questionId, value });
}

function doLeave() {
  if (S.snap?.phase === 'playing' && me()?.alive && !confirm('Leave the game? You will be out.')) return;
  send({ t: 'leave' });
  if (S.code) dropToken(S.code);
  goHome();
}

function goHome() {
  S.snap = null; S.code = null; S.ui.menu = false; S.ui.picker = null;
  history.replaceState(null, '', location.pathname + location.search);
  setCode('');
  render();
}

function needName() {
  const n = $('home-name').value.trim();
  if (!n) { $('home-name').focus(); toast('Enter your name first', 'err'); return null; }
  localStorage.setItem(LS_NAME, n);
  return n;
}

$('home-name').addEventListener('input', (e) => localStorage.setItem(LS_NAME, e.target.value.trim()));
$('home-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') (getCode().length === 4 ? doJoin : () => $('btn-create').click())(); });

// 4 letter boxes: type, paste, backspace, arrows
codeBoxes().forEach((box, i, all) => {
  box.addEventListener('input', () => {
    const letters = box.value.toUpperCase().replace(/[^A-Z]/g, '');
    if (letters.length > 1) { // paste / autofill into one box
      setCode(getCode().slice(0, i) + letters);
      all[Math.min(3, i + letters.length)].focus();
      return;
    }
    box.value = letters;
    if (letters && i < 3) all[i + 1].focus();
  });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && !box.value && i > 0) { all[i - 1].value = ''; all[i - 1].focus(); e.preventDefault(); }
    else if (e.key === 'ArrowLeft' && i > 0) all[i - 1].focus();
    else if (e.key === 'ArrowRight' && i < 3) all[i + 1].focus();
    else if (e.key === 'Enter') doJoin();
  });
  box.addEventListener('focus', () => box.select());
  box.addEventListener('paste', (e) => {
    const txt = (e.clipboardData?.getData('text') || '').toUpperCase().replace(/[^A-Z]/g, '');
    if (!txt) return;
    e.preventDefault();
    setCode(getCode().slice(0, i) + txt);
    all[Math.min(3, i + txt.length)].focus();
  });
});

$('btn-create').onclick = () => { const name = needName(); if (name) send({ t: 'create', name }); };
function doJoin() {
  const code = getCode();
  if (!/^[A-Z]{4}$/.test(code)) { toast('The code is 4 letters', 'err'); codeBoxes()[Math.min(3, code.length)].focus(); return; }
  const name = needName(); if (!name) return;
  const token = sessionStorage.getItem(tokenKey(code)); // explicit join: only this tab's own seat
  send({ t: 'join', code, name, ...(token ? { token } : {}) });
}
$('btn-join').onclick = doJoin;

// Browsers report accented domains as punycode (xn--…); show the readable form in invite links.
function punyDecode(label) {
  const base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700;
  const cut = label.lastIndexOf('-');
  const out = cut > 0 ? [...label.slice(0, cut)] : [];
  let i = 0, n = 128, bias = 72;
  const adapt = (d, num, first) => {
    d = first ? Math.floor(d / damp) : d >> 1; d += Math.floor(d / num); let k = 0;
    while (d > ((base - tMin) * tMax) >> 1) { d = Math.floor(d / (base - tMin)); k += base; }
    return k + Math.floor(((base - tMin + 1) * d) / (d + skew));
  };
  for (let pos = cut > 0 ? cut + 1 : 0; pos < label.length;) {
    const oldi = i;
    for (let w = 1, k = base; ; k += base) {
      const c = label.charCodeAt(pos++);
      const digit = c - 48 < 10 ? c - 22 : c - 65 < 26 ? c - 65 : c - 97 < 26 ? c - 97 : base;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
    }
    bias = adapt(i - oldi, out.length + 1, oldi === 0);
    n += Math.floor(i / (out.length + 1)); i %= out.length + 1;
    out.splice(i++, 0, String.fromCodePoint(n));
  }
  return out.join('');
}
const prettyHost = () => location.host.split('.').map((l) => { try { return l.startsWith('xn--') ? punyDecode(l.slice(4)) : l; } catch { return l; } }).join('.');
$('btn-copy-link').onclick = () => copy(`${location.protocol}//${prettyHost()}${location.pathname}#${S.snap.code}`, 'Invite link copied');
$('btn-start').onclick = () => send({ t: 'start' });
for (const k of ['mode', 'boardSize', 'pool', 'timer']) {
  $(`set-${k}`).addEventListener('change', (e) => {
    let v = e.target.value;
    if (k === 'boardSize') v = v === 'auto' ? null : Number(v);
    if (k === 'timer') v = Number(v);
    send({ t: 'settings', settings: { [k]: v } });
    e.target.blur();
  });
}

$('btn-ask').onclick = submitAsk;
$('ask-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitAsk(); });
const sendText = () => {
  const inp = $('answer-input'), v = inp.value.trim();
  if (!v) { inp.focus(); return; }
  submitAnswer(v.slice(0, 60));
  inp.value = '';
};
$('btn-answer-text').onclick = sendText;
$('answer-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendText(); });

$('btn-copy-results').onclick = () => copy(resultsText(), 'Results copied');
$('btn-rematch').onclick = () => send({ t: 'rematch' });
$('btn-to-lobby').onclick = () => send({ t: 'lobby' });
$('scrim').addEventListener('click', dismissSheet);
$('sh-guess').addEventListener('click', (e) => { if (e.target.id === 'sh-guess') closePicker(); });

async function copy(text, okMsg) {
  try { await navigator.clipboard.writeText(text); toast(okMsg); }
  catch {
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast(okMsg); } catch { toast('Copy failed', 'err'); }
    ta.remove();
  }
}

// delegated actions
let lastTap = { id: null, t: 0 };
document.addEventListener('click', (e) => {
  const fav = e.target.closest('[data-fav]');
  if (fav) {
    const id = fav.dataset.fav, now = Date.now();
    if (lastTap.id === id && now - lastTap.t < 400) {
      send({ t: 'fav', entryId: id });
      fav.classList.add('pop'); setTimeout(() => fav.classList.remove('pop'), 450);
      lastTap = { id: null, t: 0 };
    } else lastTap = { id, t: now };
    return;
  }
  const a = e.target.closest('[data-action]');
  if (!a) return;
  const g = S.snap?.game;
  switch (a.dataset.action) {
    case 'sel': S.ui.sel = a.dataset.id; renderGame(); break;
    case 'flip': {
      const tw = a.closest('.tw');
      if (!g || !tw || tw.classList.contains('locked') || !S.ui.sel) return;
      const down = !tw.classList.contains('down');
      tw.classList.toggle('down', down); // optimistic; next snapshot is authoritative
      a.setAttribute('aria-pressed', String(down));
      send({ t: 'flip', opponentId: S.ui.sel, characterId: a.dataset.char, down });
      break;
    }
    case 'answer': submitAnswer(a.dataset.value); break;
    case 'open-answer': S.ui.ansHiddenRound = null; render(); break;
    case 'res-ok': ackResult(); render(); break;
    case 'menu': S.ui.menu = true; render(); break;
    case 'close-sheet': dismissSheet(); break;
    case 'guess': openPicker(); break;
    case 'to-log': $('g-log').scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'start' }); break;
    case 'to-top': window.scrollTo({ top: 0, behavior: reduceMotion() ? 'auto' : 'smooth' }); break;
    case 'kick': {
      const p = player(a.dataset.id);
      if (p && confirm(`Kick ${p.name}?`)) send({ t: 'kick', playerId: p.id });
      break;
    }
    case 'leave': S.ui.menu = false; doLeave(); break;
    case 'pk-close': closePicker(); break;
    case 'pk-opp': S.ui.picker.opp = a.dataset.id; S.ui.picker.char = null; renderPicker(); break;
    case 'pk-char': S.ui.picker.char = a.dataset.char; renderPicker(); break;
    case 'pk-go': {
      const { opp, char } = S.ui.picker || {};
      if (!opp || !char) return;
      send({ t: 'guess', opponentId: opp, characterId: char });
      closePicker();
      break;
    }
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (S.ui.picker) closePicker();
  else if (S.ui.sheet) dismissSheet();
});

window.addEventListener('hashchange', () => { if (!S.snap) renderHome(); });

/* ---------------- boot ---------------- */

async function loadRoles() {
  try {
    const r = await fetch('data/roles.json');
    if (!r.ok) throw new Error(r.status);
    for (const x of await r.json()) S.roles.set(x.id, x);
  } catch (err) {
    console.warn('roles.json not loaded', err);
  }
}

async function boot() {
  await loadRoles();
  if (MOCK) {
    mockInline();
  } else connect();
  render();
}

/* ---------------- dev mock (?mock) ---------------- */

let mockSend = () => {};

function mockInline() {
  const TB = {
    washerwoman: 'townsfolk', librarian: 'townsfolk', investigator: 'townsfolk', chef: 'townsfolk', empath: 'townsfolk',
    fortuneteller: 'townsfolk', undertaker: 'townsfolk', monk: 'townsfolk', ravenkeeper: 'townsfolk', virgin: 'townsfolk',
    slayer: 'townsfolk', soldier: 'townsfolk', mayor: 'townsfolk', butler: 'outsider', drunk: 'outsider', recluse: 'outsider',
    saint: 'outsider', poisoner: 'minion', spy: 'minion', scarletwoman: 'minion', baron: 'minion', imp: 'demon',
  };
  for (const [id, team] of Object.entries(TB)) {
    if (!S.roles.has(id)) S.roles.set(id, { id, team, name: id === 'fortuneteller' ? 'Fortune Teller' : id === 'scarletwoman' ? 'Scarlet Woman' : id[0].toUpperCase() + id.slice(1), ability: 'Sample ability text for the mock. Each night, learn something useful about another player.', icon: `icons/${id}.webp` });
  }
  const board = Object.keys(TB).filter((id) => id !== 'virgin' && id !== 'recluse');
  const P = (id, name, extra = {}) => ({ id, name, connected: true, isHost: id === 'p1', alive: true, character: null, out: null, ...extra });
  const settings = { mode: 'ffa', boardSize: null, pool: 'tb', timer: 90 };
  const base = { you: 'p1', code: 'ZMVG', hostId: 'p1' };

  const lobby = { ...base, phase: 'lobby', settings, game: null,
    players: [P('p1', 'Ana'), P('p2', 'Bob'), P('p3', 'Cyril', { connected: false }), P('p4', 'Dana')] };

  const ffaPlayers = () => [P('p1', 'Ana', { character: 'empath' }), P('p2', 'Bob'), P('p3', 'Cyril', { connected: false }),
    P('p4', 'Dana', { alive: false, character: 'baron', out: { round: 2, by: 'p2', kind: 'hit', n: 1 } })];
  const myQs = [
    { id: 'q9', round: 3, text: 'Do you wake on the first night?', answers: { p2: 'yes' } },
    { id: 'q5', round: 2, text: 'Is your character evil?', answers: { p2: 'no', p3: 'no', p4: 'out' } },
    { id: 'q1', round: 1, text: 'Are you an outsider?', answers: { p2: 'no', p3: 'sort of?', p4: 'yes' } },
  ];
  const boards = () => ({
    p2: { flipped: ['empath', 'baron', 'poisoner', 'spy', 'butler', 'drunk', 'imp'], locked: ['empath', 'baron'] },
    p3: { flipped: ['empath', 'baron', 'washerwoman'], locked: ['empath', 'baron'] },
    p4: { flipped: ['empath', 'baron'], locked: ['empath', 'baron'] },
  });
  const game = (over) => ({ round: 3, step: 'ask', deadline: Date.now() + 75000, board, target: null, boards: boards(),
    pressure: [{ from: 'p2', left: 5 }, { from: 'p3', left: 14 }], waitingOn: ['p1', 'p3'], asked: false, toAnswer: [],
    myQuestions: myQs.slice(1), guesses: [{ round: 2, by: 'p2', target: 'p4', characterId: 'baron', hit: true }],
    winner: null, allQuestions: null, favs: [], ...over });

  const ffaAsk = { ...base, phase: 'playing', settings, players: ffaPlayers(), game: game({}) };
  const ffaAnswer = { ...base, phase: 'playing', settings, players: ffaPlayers(), game: game({ step: 'answer', asked: true, waitingOn: ['p1', 'p3'], myQuestions: myQs,
    toAnswer: [{ questionId: 'q8', from: 'p2', text: 'Can your ability kill someone?' }, { questionId: 'q10', from: 'p3', text: 'Do you learn a number?' }] }) };
  const ffaWait = { ...base, phase: 'playing', settings, players: ffaPlayers(), game: game({ step: 'answer', asked: true, waitingOn: ['p3'], myQuestions: myQs, toAnswer: [] }) };
  const ffaDone = { ...base, phase: 'playing', settings, players: ffaPlayers(), game: game({ round: 4, step: 'ask', waitingOn: ['p1', 'p2', 'p3'],
    myQuestions: [{ ...myQs[0], answers: { p2: 'yes', p3: 'only sometimes' } }, ...myQs.slice(1)] }) };
  const ringS = { ...settings, mode: 'ring' };
  const ring = { ...base, phase: 'playing', settings: ringS,
    players: [P('p1', 'Ana', { character: 'empath' }), P('p2', 'Bob'), P('p3', 'Cyril'), P('p4', 'Dana'), P('p5', 'Eve')],
    game: game({ step: 'answer', asked: true, target: 'p3', boards: { p3: { flipped: ['empath', 'imp', 'spy'], locked: ['empath'] } },
      pressure: [{ from: null, left: 9 }], waitingOn: ['p1', 'p2'], guesses: [],
      myQuestions: [{ id: 'q7', round: 3, text: 'Are you a townsfolk?', answers: {} }],
      toAnswer: [{ questionId: 'q6', from: null, text: 'Do you have a once-per-game ability?' }] }) };
  const out = { ...base, phase: 'playing', settings, game: game({ deadline: null, waitingOn: ['p2', 'p3'], pressure: [] }),
    players: [P('p1', 'Ana', { alive: false, character: 'empath', out: { round: 3, by: 'p3', kind: 'miss', n: 2 } }), P('p2', 'Bob', { character: 'chef' }),
      P('p3', 'Cyril', { character: 'imp' }), P('p4', 'Dana', { alive: false, character: 'baron', out: { round: 2, by: 'p2', kind: 'hit', n: 1 } })] };
  const results = { ...base, phase: 'ended', settings,
    players: [P('p1', 'Ana', { character: 'empath', alive: false, out: { round: 4, by: 'p2', kind: 'hit', n: 3 } }), P('p2', 'Bob', { character: 'chef' }),
      P('p3', 'Cyril', { character: 'imp', alive: false, out: { round: 4, by: null, kind: 'kick', n: 2 } }), P('p4', 'Dana', { alive: false, character: 'baron', out: { round: 2, by: 'p2', kind: 'hit', n: 1 } })],
    game: game({ round: 4, deadline: null, winner: 'p2', waitingOn: [],
      guesses: [{ round: 2, by: 'p2', target: 'p4', characterId: 'baron', hit: true }, { round: 4, by: 'p2', target: 'p1', characterId: 'empath', hit: true }],
      allQuestions: [
        { id: 'q1', round: 1, from: 'p1', text: 'Are you an outsider?', answers: { p2: 'no', p3: 'sort of?', p4: 'yes' } },
        { id: 'q2', round: 1, from: 'p2', text: 'Do you wake every night?', answers: { p1: 'yes', p3: 'yes', p4: 'no' } },
        { id: 'q5', round: 2, from: 'p1', text: 'Is your character evil?', answers: { p2: 'no', p3: 'no', p4: 'out' } },
        { id: 'q6', round: 2, from: 'p3', text: 'Would you want to be drunk?', answers: { p1: 'never', p2: '—' } },
      ], favs: ['q6:p1'] }) };
  const win = { ...results, players: results.players.map((p) => (p.id === 'p1' ? { ...p, alive: true, out: null } : p.id === 'p2' ? { ...p, alive: false, out: { round: 4, by: 'p1', kind: 'hit', n: 3 } } : p)),
    game: { ...results.game, winner: 'p1', guesses: [results.game.guesses[0], { round: 4, by: 'p1', target: 'p2', characterId: 'chef', hit: true }] } };

  const samples = { lobby, 'ffa ask': ffaAsk, 'ffa answer': ffaAnswer, 'ffa wait': ffaWait, 'ffa done': ffaDone, ring, out, results, win, home: null };
  const bar = $('devbar');
  show(bar, true);
  bar.innerHTML = Object.keys(samples).map((k) => `<button data-mock="${k}">${k}</button>`).join('');
  const load = (k) => {
    S.snap = samples[k] ? structuredClone(samples[k]) : null;
    if (S.snap?.game?.deadline) S.snap.game.deadline = Date.now() + 75000;
    sessionStorage.removeItem(ackKey('ZMVG'));
    S.ui.ansHiddenRound = null; S.ui.menu = false; S.ui.picker = null; S.ui.ansSeen = { round: null, max: 0 };
    for (const b of bar.children) b.classList.toggle('on', b.dataset.mock === k);
    render();
  };
  bar.addEventListener('click', (e) => { const k = e.target.dataset?.mock; if (k) load(k); });

  mockSend = (msg) => {
    console.log('[mock send]', msg);
    const s = S.snap, g = s?.game;
    switch (msg.t) {
      case 'flip': {
        const b = g.boards[msg.opponentId];
        b.flipped = b.flipped.filter((c) => c !== msg.characterId);
        if (msg.down) b.flipped.push(msg.characterId);
        break;
      }
      case 'ask':
        g.asked = true; g.waitingOn = g.waitingOn.filter((x) => x !== s.you);
        g.myQuestions.unshift({ id: `q${Date.now()}`, round: g.round, text: msg.text, answers: {} });
        break;
      case 'answer': g.toAnswer = g.toAnswer.filter((q) => q.questionId !== msg.questionId); if (!g.toAnswer.length) g.waitingOn = g.waitingOn.filter((x) => x !== s.you); break;
      case 'settings': Object.assign(s.settings, msg.settings); break;
      case 'fav': g.favs = g.favs.includes(msg.entryId) ? g.favs.filter((x) => x !== msg.entryId) : [...g.favs, msg.entryId]; break;
      case 'guess': toast(`Ana guessed ${pname(msg.opponentId)} — ${role(msg.characterId).name}. (mock)`); break;
      case 'kick': s.players = s.players.filter((p) => p.id !== msg.playerId); break;
      case 'create': case 'join': load('lobby'); return;
      case 'leave': return;
      default: toast(`mock: ${msg.t}`);
    }
    render();
  };
  load('ffa ask');
}

boot();

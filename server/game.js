// Pure game rules. No I/O, no timers, no Date.now(): time, randomness and
// role data come in through ctx = { now, roles, rng }.

export class GameError extends Error {}

const fail = (msg) => {
  throw new GameError(msg);
};

export const MODES = ['ffa', 'ring'];
export const POOLS = ['all', 'tb', 'bmr', 'snv', 'exp'];
export const TIMERS = [0, 60, 90, 120];
export const MIN_BOARD = 12;
export const MAX_BOARD = 40;
export const MAX_PLAYERS = 20;
export const MAX_NAME = 20;
export const MAX_QUESTION = 140;
export const MAX_ANSWER = 60;

const GOOD = new Set(['townsfolk', 'outsider']);
const EVIL = new Set(['minion', 'demon']);

export const minPlayers = (mode) => (mode === 'ring' ? 3 : 2);
export const autoBoardSize = (n) => (n <= 4 ? 20 : n <= 8 ? 24 : 30);

export function poolRoles(roles, pool) {
  return roles.filter(
    (r) => (GOOD.has(r.team) || EVIL.has(r.team)) && (pool === 'all' || r.edition === pool),
  );
}

export function boardSizeFor(room, roles, playerCount = room.players.length) {
  const { boardSize, pool } = room.settings;
  if (boardSize != null) return boardSize;
  return Math.min(autoBoardSize(playerCount), poolRoles(roles, pool).length);
}

export function shuffle(list, rng) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function cleanName(name) {
  if (typeof name !== 'string') fail('Name required');
  const n = name.trim().replace(/\s+/g, ' ').slice(0, MAX_NAME);
  if (!n) fail('Name required');
  return n;
}

function cleanText(text, max, what) {
  if (typeof text !== 'string') fail(`${what} required`);
  const t = text.trim().replace(/\s+/g, ' ');
  if (!t) fail(`${what} required`);
  if (t.length > max) fail(`${what} too long (max ${max})`);
  return t;
}

// --- room / lobby -----------------------------------------------------------

export function createRoom({ code, hostId, hostName }) {
  const room = {
    code,
    hostId,
    phase: 'lobby',
    settings: { mode: 'ffa', boardSize: null, pool: 'all', timer: 0 },
    players: [],
    game: null,
  };
  addPlayer(room, { id: hostId, name: hostName });
  return room;
}

export function addPlayer(room, { id, name }) {
  if (room.phase !== 'lobby') fail('Game in progress');
  if (room.players.length >= MAX_PLAYERS) fail('Room is full');
  const n = cleanName(name);
  if (room.players.some((p) => p.name.toLowerCase() === n.toLowerCase())) fail('Name taken');
  const player = { id, name: n, connected: true, alive: true, character: null, out: null, left: false };
  room.players.push(player);
  return player;
}

// --- helpers ----------------------------------------------------------------

const find = (room, id) => room.players.find((p) => p.id === id);
const nameOf = (room, id) => find(room, id)?.name ?? '?';
const roleName = (ctx, id) => ctx.roles.find((r) => r.id === id)?.name ?? id;
const alive = (room) => room.players.filter((p) => p.alive);

const roundQuestions = (g) => g.questions.filter((q) => q.round === g.round);
export const hasAsked = (g, pid) => g.questions.some((q) => q.round === g.round && q.from === pid);

/** Characters locked on every board of `pid`: own character + every revealed one. */
export function lockedFor(room, pid) {
  const set = new Set();
  const me = find(room, pid);
  if (me?.character) set.add(me.character);
  for (const p of room.players) if (!p.alive && p.character) set.add(p.character);
  return [...set];
}

/** Alive players who still owe an answer this round. */
export function owing(room) {
  const g = room.game;
  if (g.step !== 'answer') return [];
  const ids = new Set();
  for (const q of roundQuestions(g))
    for (const r of q.responders ?? []) if (!(r in q.answers)) ids.add(r);
  return room.players.filter((p) => p.alive && ids.has(p.id)).map((p) => p.id);
}

/** Ring: alive player whose target is pid. */
export function hunterOf(room, pid) {
  const g = room.game;
  if (!g?.targets) return null;
  return alive(room).find((p) => p.id !== pid && g.targets[p.id] === pid)?.id ?? null;
}

function requireHost(room, me) {
  if (!me || room.hostId !== me.id) fail('Host only');
}

function requirePhase(room, ...phases) {
  if (!phases.includes(room.phase)) fail('Not now');
}

function requireAlive(room, me) {
  requirePhase(room, 'playing');
  if (!me.alive) fail('You are out');
}

/** Next host after the current one in seat order: connected first, else anyone staying. */
function handover(room, leavingId = room.hostId) {
  const idx = room.players.findIndex((p) => p.id === leavingId);
  const order = [...room.players.slice(idx + 1), ...room.players.slice(0, Math.max(idx, 0))].filter(
    (p) => p.id !== leavingId && !p.left,
  );
  const next = order.find((p) => p.connected) ?? order[0];
  if (next) room.hostId = next.id;
}

// --- dealing ----------------------------------------------------------------

function deal(room, players, ctx) {
  const { mode, pool } = room.settings;
  const min = minPlayers(mode);
  if (players.length < min) fail(`Need at least ${min} players`);
  const size = boardSizeFor(room, ctx.roles, players.length);
  if (size < players.length) fail('Board smaller than player count');
  const candidates = poolRoles(ctx.roles, pool);
  if (candidates.length < size) fail(`Character pool too small (${candidates.length})`);
  const good = shuffle(candidates.filter((r) => GOOD.has(r.team)), ctx.rng);
  const evil = shuffle(candidates.filter((r) => EVIL.has(r.team)), ctx.rng);
  if (!good.length || !evil.length) fail('Pool needs good and evil characters');

  let nEvil = Math.round((size * evil.length) / candidates.length);
  nEvil = Math.max(nEvil, 1, size - good.length);
  nEvil = Math.min(nEvil, evil.length, size - 1);
  const board = shuffle(
    [...good.slice(0, size - nEvil), ...evil.slice(0, nEvil)].map((r) => r.id),
    ctx.rng,
  );
  const dealt = shuffle(board, ctx.rng);

  // validated: mutate
  room.players = players;
  players.forEach((p, i) => {
    p.character = dealt[i];
    p.alive = true;
    p.out = null;
  });
  const ids = players.map((p) => p.id);
  const g = {
    round: 1,
    step: 'ask',
    deadline: null,
    board,
    seq: 0,
    outCount: 0,
    targets: null,
    boards: {},
    questions: [],
    guesses: [],
    winner: null,
    favs: {},
  };
  for (const id of ids) g.boards[id] = {};
  if (mode === 'ring') {
    const ring = shuffle(ids, ctx.rng);
    g.targets = {};
    ring.forEach((id, i) => {
      const t = ring[(i + 1) % ring.length];
      g.targets[id] = t;
      g.boards[id][t] = [];
    });
  } else {
    for (const a of ids) for (const b of ids) if (a !== b) g.boards[a][b] = [];
  }
  room.game = g;
  room.phase = 'playing';
  startStep(room, 'ask', ctx);
}

// --- round flow -------------------------------------------------------------

function startStep(room, step, ctx) {
  const g = room.game;
  g.step = step;
  g.deadline = room.settings.timer > 0 ? ctx.now + room.settings.timer * 1000 : null;
}

function nextRound(room, ctx) {
  room.game.round += 1;
  startStep(room, 'ask', ctx);
}

function beginAnswer(room, ctx) {
  const g = room.game;
  const qs = roundQuestions(g);
  if (!qs.length) return nextRound(room, ctx);
  const aliveIds = alive(room).map((p) => p.id);
  for (const q of qs) {
    q.responders =
      room.settings.mode === 'ring' ? [g.targets[q.from]] : aliveIds.filter((id) => id !== q.from);
  }
  startStep(room, 'answer', ctx);
  checkStep(room, ctx);
}

function checkStep(room, ctx) {
  if (room.phase !== 'playing') return;
  const g = room.game;
  if (g.step === 'ask') {
    if (alive(room).every((p) => hasAsked(g, p.id))) beginAnswer(room, ctx);
  } else if (g.step === 'answer') {
    if (!owing(room).length) nextRound(room, ctx);
  }
}

function eliminate(room, player, { by, kind }, ctx, events) {
  const g = room.game;
  player.alive = false;
  player.out = { round: g.round, by, kind, n: ++g.outCount };
  const pid = player.id;

  // pending question dropped; answers owed by them become "out"
  g.questions = g.questions.filter((q) => !(q.round === g.round && q.from === pid));
  if (g.step === 'answer') {
    for (const q of roundQuestions(g))
      if (q.responders?.includes(pid) && !(pid in q.answers)) q.answers[pid] = 'out';
  }

  // ring: hunter takes over target and board
  if (g.targets) {
    const hunter = hunterOf(room, pid);
    const next = g.targets[pid];
    if (hunter) {
      const inherited = g.boards[pid]?.[next] ?? [];
      const own = g.boards[hunter][next] ?? [];
      delete g.boards[hunter][pid];
      if (next && next !== hunter) {
        g.targets[hunter] = next;
        g.boards[hunter][next] = [...new Set([...own, ...inherited])];
      } else {
        g.targets[hunter] = null;
      }
    }
    delete g.targets[pid];
    g.boards[pid] = {};
  }

  const left = alive(room);
  if (left.length <= 1) {
    room.phase = 'ended';
    g.winner = left[0]?.id ?? null;
    g.deadline = null;
    if (g.winner) events.push(`${nameOf(room, g.winner)} wins!`);
    return;
  }
  checkStep(room, ctx);
}

// --- actions ----------------------------------------------------------------

const handlers = {
  settings(room, me, a) {
    requireHost(room, me);
    requirePhase(room, 'lobby');
    const s = a.settings;
    if (!s || typeof s !== 'object' || Array.isArray(s)) fail('Bad settings');
    const next = { ...room.settings };
    for (const [k, v] of Object.entries(s)) {
      if (k === 'mode') {
        if (!MODES.includes(v)) fail('Bad mode');
      } else if (k === 'boardSize') {
        if (v !== null && !(Number.isInteger(v) && v >= MIN_BOARD && v <= MAX_BOARD))
          fail(`Board size must be ${MIN_BOARD}–${MAX_BOARD}`);
      } else if (k === 'pool') {
        if (!POOLS.includes(v)) fail('Bad pool');
      } else if (k === 'timer') {
        if (!TIMERS.includes(v)) fail('Bad timer');
      } else fail(`Unknown setting ${k}`);
      next[k] = v;
    }
    room.settings = next;
  },

  start(room, me, a, ctx) {
    requireHost(room, me);
    requirePhase(room, 'lobby');
    deal(room, room.players, ctx);
  },

  rematch(room, me, a, ctx) {
    requireHost(room, me);
    requirePhase(room, 'ended');
    deal(room, room.players.filter((p) => !p.left), ctx);
  },

  lobby(room, me) {
    requireHost(room, me);
    requirePhase(room, 'ended');
    room.players = room.players.filter((p) => !p.left);
    for (const p of room.players) {
      p.alive = true;
      p.character = null;
      p.out = null;
    }
    room.game = null;
    room.phase = 'lobby';
  },

  kick(room, me, a, ctx, events) {
    requireHost(room, me);
    const target = find(room, a.playerId);
    if (!target || target.left) fail('No such player');
    if (target.id === me.id) fail('Cannot kick yourself');
    removePlayer(room, target, 'kick', ctx, events);
  },

  leave(room, me, a, ctx, events) {
    removePlayer(room, me, 'leave', ctx, events);
  },

  connect(room, me) {
    me.connected = true;
    if (room.phase !== 'playing' && !find(room, room.hostId)?.connected) room.hostId = me.id;
  },

  disconnect(room, me) {
    me.connected = false;
    if (room.phase !== 'playing' && room.hostId === me.id) handover(room);
  },

  ask(room, me, a, ctx) {
    requireAlive(room, me);
    const g = room.game;
    if (g.step !== 'ask') fail('Not asking now');
    if (hasAsked(g, me.id)) fail('Already asked');
    const text = cleanText(a.text, MAX_QUESTION, 'Question');
    g.questions.push({ id: `q${++g.seq}`, round: g.round, from: me.id, text, responders: null, answers: {} });
    checkStep(room, ctx);
  },

  answer(room, me, a, ctx) {
    requireAlive(room, me);
    const g = room.game;
    if (g.step !== 'answer') fail('Not answering now');
    const q = g.questions.find((x) => x.id === a.questionId && x.round === g.round);
    if (!q || !q.responders?.includes(me.id)) fail('No such question');
    if (me.id in q.answers) fail('Already answered');
    const value = a.value === 'yes' || a.value === 'no' ? a.value : cleanText(a.value, MAX_ANSWER, 'Answer');
    q.answers[me.id] = value;
    checkStep(room, ctx);
  },

  flip(room, me, a) {
    requirePhase(room, 'playing');
    const g = room.game;
    const flipped = g.boards[me.id]?.[a.opponentId];
    if (!flipped) fail('No such board');
    if (!g.board.includes(a.characterId)) fail('Not on the board');
    if (lockedFor(room, me.id).includes(a.characterId)) fail('Locked');
    if (typeof a.down !== 'boolean') fail('Bad flip');
    const i = flipped.indexOf(a.characterId);
    if (a.down && i < 0) flipped.push(a.characterId);
    if (!a.down && i >= 0) flipped.splice(i, 1);
  },

  guess(room, me, a, ctx, events) {
    requireAlive(room, me);
    const g = room.game;
    const target = find(room, a.opponentId);
    if (!target || !target.alive || target.id === me.id) fail('No such opponent');
    if (g.targets && g.targets[me.id] !== target.id) fail('You can only guess your target');
    if (!g.board.includes(a.characterId)) fail('Not on the board');
    if (lockedFor(room, me.id).includes(a.characterId)) fail('Locked');
    const hit = target.character === a.characterId;
    g.guesses.push({ round: g.round, by: me.id, target: target.id, characterId: a.characterId, hit });
    events.push(
      `${me.name} guessed ${target.name} — ${roleName(ctx, a.characterId)}. ` +
        (hit ? 'Hit!' : `Miss! ${me.name} was the ${roleName(ctx, me.character)}.`),
    );
    if (hit) eliminate(room, target, { by: me.id, kind: 'hit' }, ctx, events);
    else eliminate(room, me, { by: target.id, kind: 'miss' }, ctx, events);
  },

  fav(room, me, a) {
    requirePhase(room, 'ended');
    const g = room.game;
    const id = a.entryId;
    if (typeof id !== 'string') fail('Bad entry');
    const [qid, pid, extra] = id.split(':');
    const q = g.questions.find((x) => x.id === qid);
    if (!q || extra !== undefined || (pid !== undefined && !(pid in q.answers))) fail('Bad entry');
    const favs = (g.favs[me.id] ??= []);
    const i = favs.indexOf(id);
    if (i >= 0) favs.splice(i, 1);
    else favs.push(id);
  },

  timeout(room, me, a, ctx) {
    if (me) fail('Unknown action');
    const g = room.game;
    if (room.phase !== 'playing' || a.round !== g.round || a.step !== g.step) return; // stale
    if (g.step === 'ask') return beginAnswer(room, ctx);
    for (const q of roundQuestions(g))
      for (const r of q.responders ?? []) if (!(r in q.answers)) q.answers[r] = '—';
    nextRound(room, ctx);
  },
};

function removePlayer(room, player, kind, ctx, events) {
  const verb = kind === 'kick' ? 'was kicked' : 'left';
  if (room.phase === 'lobby') {
    if (room.hostId === player.id) handover(room, player.id);
    room.players = room.players.filter((p) => p !== player);
    events.push(`${player.name} ${verb}`);
    return;
  }
  const wasHost = room.hostId === player.id;
  player.left = true;
  player.connected = false;
  if (wasHost) handover(room, player.id);
  if (room.phase === 'playing' && player.alive) {
    events.push(`${player.name} ${verb} — ${roleName(ctx, player.character)}.`);
    eliminate(room, player, { by: null, kind }, ctx, events);
  } else {
    events.push(`${player.name} ${verb}`);
  }
}

/**
 * Apply an action. Validates first and throws GameError without mutating;
 * then mutates room and returns toast texts.
 */
export function apply(room, playerId, action, ctx) {
  const h = action && Object.hasOwn(handlers, action.t) ? handlers[action.t] : null;
  if (!h) fail('Unknown action');
  let me = null;
  if (playerId != null) {
    me = find(room, playerId);
    if (!me || me.left) fail('Not in this room');
  } else if (action.t !== 'timeout') fail('Unknown action');
  const events = [];
  h(room, me, action, ctx, events);
  return events;
}

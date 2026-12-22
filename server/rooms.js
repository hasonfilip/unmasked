// Room registry: codes, tokens, sockets, step timers, idle GC.

import { randomBytes, randomInt } from 'node:crypto';
import * as game from './game.js';
import { view } from './view.js';

const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ'; // no I, L, O
const IDLE_MS = 60 * 60 * 1000;
const GC_EVERY_MS = 60 * 1000;
const CLIENT_ACTIONS = new Set([
  'settings', 'start', 'kick', 'leave', 'ask', 'answer', 'flip', 'guess', 'fav', 'rematch', 'lobby',
]);

export function createRegistry({ roles, log = console, now = () => Date.now(), rng = Math.random }) {
  /** code -> { room, tokens: Map<token, pid>, sockets: Map<pid, ws>, nextId, timer, timerKey, idleSince } */
  const rooms = new Map();
  const ctx = () => ({ now: now(), roles, rng });

  const send = (ws, msg) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
  };

  function newCode() {
    for (;;) {
      let code = '';
      for (let i = 0; i < 4; i++) code += CODE_LETTERS[randomInt(CODE_LETTERS.length)];
      if (!rooms.has(code)) return code;
    }
  }

  function broadcast(entry, events = []) {
    for (const [pid, ws] of entry.sockets) {
      for (const text of events) send(ws, { t: 'event', text });
      send(ws, { t: 'state', ...view(entry.room, pid) });
    }
  }

  function syncTimer(entry) {
    const { room } = entry;
    const g = room.game;
    const key = room.phase === 'playing' && g?.deadline ? `${g.round}:${g.step}:${g.deadline}` : null;
    if (key === entry.timerKey) return;
    clearTimeout(entry.timer);
    entry.timer = null;
    entry.timerKey = key;
    if (!key) return;
    const { round, step } = g;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (rooms.get(room.code) !== entry) return;
      try {
        after(entry, game.apply(room, null, { t: 'timeout', round, step }, ctx()));
      } catch (e) {
        log.error(e);
      }
    }, Math.max(0, g.deadline - now()));
  }

  function dropRoom(entry) {
    clearTimeout(entry.timer);
    rooms.delete(entry.room.code);
  }

  function after(entry, events) {
    if (!entry.room.players.length) return dropRoom(entry);
    syncTimer(entry);
    broadcast(entry, events);
  }

  function bind(ws, entry, pid) {
    const old = entry.sockets.get(pid);
    if (old && old !== ws) {
      old.binding = null;
      send(old, { t: 'left', reason: 'elsewhere' });
    }
    entry.sockets.set(pid, ws);
    ws.binding = { code: entry.room.code, pid };
  }

  /** Remove a player's seat binding after leave/kick: socket detached, token void. */
  function unbind(entry, pid, reason) {
    const ws = entry.sockets.get(pid);
    entry.sockets.delete(pid);
    for (const [tok, id] of entry.tokens) if (id === pid) entry.tokens.delete(tok);
    if (ws) {
      ws.binding = null;
      send(ws, { t: 'left', reason });
    }
  }

  /** Socket goes away (closed, or moved to another room): mark disconnected. */
  function detach(ws) {
    const b = ws.binding;
    ws.binding = null;
    if (!b) return;
    const entry = rooms.get(b.code);
    if (!entry || entry.sockets.get(b.pid) !== ws) return;
    entry.sockets.delete(b.pid);
    try {
      after(entry, game.apply(entry.room, b.pid, { t: 'disconnect' }, ctx()));
    } catch (e) {
      if (!(e instanceof game.GameError)) log.error(e);
    }
  }

  function seat(ws, entry, pid, token) {
    bind(ws, entry, pid);
    send(ws, { t: 'joined', code: entry.room.code, playerId: pid, token });
  }

  function create(ws, msg) {
    const code = newCode();
    const room = game.createRoom({ code, hostId: 'p1', hostName: msg.name }); // throws on bad name
    detach(ws);
    const entry = { room, tokens: new Map(), sockets: new Map(), nextId: 2, timer: null, timerKey: null, idleSince: null };
    rooms.set(code, entry);
    const token = randomBytes(16).toString('hex');
    entry.tokens.set(token, 'p1');
    seat(ws, entry, 'p1', token);
    after(entry, []);
  }

  function join(ws, msg) {
    const code = String(msg.code ?? '').trim().toUpperCase();
    const entry = rooms.get(code);
    if (!entry) throw new game.GameError('Room not found');
    if (msg.token != null && !entry.tokens.has(msg.token)) throw new game.GameError('Seat not found');
    const pid = msg.token != null ? entry.tokens.get(msg.token) : undefined;
    if (pid) {
      if (ws.binding?.code !== code || ws.binding?.pid !== pid) detach(ws);
      seat(ws, entry, pid, msg.token);
      return after(entry, game.apply(entry.room, pid, { t: 'connect' }, ctx()));
    }
    const id = `p${entry.nextId}`;
    game.addPlayer(entry.room, { id, name: msg.name }); // throws on bad name / not lobby
    entry.nextId++;
    detach(ws);
    const token = randomBytes(16).toString('hex');
    entry.tokens.set(token, id);
    seat(ws, entry, id, token);
    after(entry, []);
  }

  function onMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return send(ws, { t: 'error', msg: 'Bad message' });
    }
    try {
      if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') throw new game.GameError('Bad message');
      if (msg.t === 'create') return create(ws, msg);
      if (msg.t === 'join') return join(ws, msg);
      if (!CLIENT_ACTIONS.has(msg.t)) throw new game.GameError('Unknown action');
      const b = ws.binding;
      const entry = b && rooms.get(b.code);
      if (!entry) throw new game.GameError('Not in a room');
      const events = game.apply(entry.room, b.pid, msg, ctx());
      if (msg.t === 'leave') unbind(entry, b.pid, 'leave');
      if (msg.t === 'kick') unbind(entry, msg.playerId, 'kick');
      after(entry, events);
    } catch (e) {
      if (e instanceof game.GameError) send(ws, { t: 'error', msg: e.message });
      else {
        log.error(e);
        send(ws, { t: 'error', msg: 'Server error' });
      }
    }
  }

  function connection(ws) {
    ws.binding = null;
    ws.on('message', (raw) => onMessage(ws, raw));
    ws.on('close', () => detach(ws));
  }

  function gc() {
    const t = now();
    for (const entry of [...rooms.values()]) {
      if (entry.sockets.size) entry.idleSince = null;
      else if (entry.idleSince == null) entry.idleSince = t;
      else if (t - entry.idleSince >= IDLE_MS) dropRoom(entry);
    }
  }
  const gcTimer = setInterval(gc, GC_EVERY_MS);
  gcTimer.unref();

  function close() {
    clearInterval(gcTimer);
    for (const entry of rooms.values()) clearTimeout(entry.timer);
    rooms.clear();
  }

  return { connection, rooms, gc, close };
}

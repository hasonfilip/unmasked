import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, addPlayer, createRoom, GameError, hunterOf } from '../server/game.js';
import { view } from '../server/view.js';

// --- fixtures ---------------------------------------------------------------

const ROLES = [
  ...Array.from({ length: 24 }, (_, i) => ({
    id: `good${i}`, name: `Good ${i}`, team: i % 4 === 3 ? 'outsider' : 'townsfolk', edition: i < 12 ? 'tb' : 'bmr',
  })),
  ...Array.from({ length: 8 }, (_, i) => ({
    id: `evil${i}`, name: `Evil ${i}`, team: i % 4 === 3 ? 'demon' : 'minion', edition: i < 4 ? 'tb' : 'bmr',
  })),
  { id: 'traveller0', name: 'Traveller', team: 'traveller', edition: 'tb' },
  { id: 'fabled0', name: 'Fabled', team: 'fabled', edition: 'tb' },
];
const EVIL = new Set(ROLES.filter((r) => r.team === 'minion' || r.team === 'demon').map((r) => r.id));

function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function setup(n, settings = {}, seed = 1) {
  const ctx = { now: 1000, roles: ROLES, rng: mulberry32(seed) };
  const room = createRoom({ code: 'TEST', hostId: 'p1', hostName: 'P1' });
  for (let i = 2; i <= n; i++) addPlayer(room, { id: `p${i}`, name: `P${i}` });
  if (Object.keys(settings).length) apply(room, 'p1', { t: 'settings', settings }, ctx);
  apply(room, 'p1', { t: 'start' }, ctx);
  const act = (pid, action) => apply(room, pid, action, ctx);
  return { room, ctx, act };
}

const P = (room, id) => room.players.find((p) => p.id === id);
const charOf = (room, id) => P(room, id).character;
/** A board character nobody holds (always a miss, never locked). */
const spares = (room) => room.game.board.filter((c) => room.players.every((p) => p.character !== c));
const askAll = (room, act, ids = room.players.filter((p) => p.alive).map((p) => p.id)) =>
  ids.forEach((id) => act(id, { t: 'ask', text: `q from ${id}` }));
const questionOf = (room, pid, round = room.game.round) =>
  room.game.questions.find((q) => q.round === round && q.from === pid);

// --- deal -------------------------------------------------------------------

test('deal: unique characters from board, good/evil mix, pool filter', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const { room } = setup(6, {}, seed);
    const g = room.game;
    assert.equal(g.board.length, 24);
    assert.equal(new Set(g.board).size, 24);
    const chars = room.players.map((p) => p.character);
    assert.equal(new Set(chars).size, 6);
    for (const c of chars) assert.ok(g.board.includes(c));
    assert.equal(g.board.filter((c) => EVIL.has(c)).length, 6); // round(24 * 8/32)
    assert.ok(!g.board.includes('traveller0') && !g.board.includes('fabled0'));
  }
  const { room } = setup(3, { pool: 'tb', boardSize: 12 });
  assert.ok(room.game.board.every((c) => ROLES.find((r) => r.id === c).edition === 'tb'));
  assert.equal(room.game.board.filter((c) => EVIL.has(c)).length, 3);
});

test('start/settings validation; auto board size clamps to pool', () => {
  const ctx = { now: 0, roles: ROLES, rng: mulberry32(1) };
  const room = createRoom({ code: 'X', hostId: 'p1', hostName: 'A' });
  assert.throws(() => apply(room, 'p1', { t: 'start' }, ctx), /at least 2/);
  addPlayer(room, { id: 'p2', name: 'B' });
  assert.throws(() => addPlayer(room, { id: 'p3', name: ' b ' }), /Name taken/);
  assert.throws(() => apply(room, 'p2', { t: 'start' }, ctx), /Host only/);
  apply(room, 'p1', { t: 'settings', settings: { mode: 'ring' } }, ctx);
  assert.throws(() => apply(room, 'p1', { t: 'start' }, ctx), /at least 3/);
  apply(room, 'p1', { t: 'settings', settings: { mode: 'ffa', pool: 'tb', boardSize: 20 } }, ctx);
  assert.throws(() => apply(room, 'p1', { t: 'start' }, ctx), /pool too small/);
  assert.throws(() => apply(room, 'p1', { t: 'settings', settings: { boardSize: 50 } }, ctx), GameError);
  assert.throws(() => apply(room, 'p1', { t: 'settings', settings: { timer: 30, mode: 'ring' } }, ctx), GameError);
  assert.equal(room.settings.boardSize, 20); // unchanged on error
  assert.equal(room.settings.mode, 'ffa');
  apply(room, 'p1', { t: 'settings', settings: { boardSize: null } }, ctx);
  apply(room, 'p1', { t: 'start' }, ctx);
  assert.equal(room.game.board.length, 16); // tb pool has 16
});

// --- rounds -----------------------------------------------------------------

test('ask -> answer -> next round', () => {
  const { room, act } = setup(3);
  const g = room.game;
  assert.equal(g.step, 'ask');
  assert.equal(g.deadline, null);
  act('p1', { t: 'ask', text: '  Are you   evil? ' });
  assert.throws(() => act('p1', { t: 'ask', text: 'again' }), /Already asked/);
  assert.throws(() => act('p2', { t: 'ask', text: '  ' }), GameError);
  assert.throws(() => act('p2', { t: 'ask', text: 'x'.repeat(141) }), /too long/);
  act('p2', { t: 'ask', text: 'Q2' });
  assert.equal(g.step, 'ask');
  assert.deepEqual(view(room, 'p1').game.waitingOn, ['p3']);
  assert.equal(view(room, 'p1').game.asked, true);
  assert.equal(view(room, 'p3').game.asked, false);
  act('p3', { t: 'ask', text: 'Q3' });
  assert.equal(g.step, 'answer');
  const q1 = questionOf(room, 'p1');
  assert.equal(q1.text, 'Are you evil?');
  assert.deepEqual(q1.responders, ['p2', 'p3']);

  const v2 = view(room, 'p2').game;
  assert.deepEqual(v2.toAnswer.map((x) => x.from).sort(), ['p1', 'p3']);

  assert.throws(() => act('p1', { t: 'answer', questionId: q1.id, value: 'yes' }), /No such question/);
  act('p2', { t: 'answer', questionId: q1.id, value: 'yes' });
  assert.throws(() => act('p2', { t: 'answer', questionId: q1.id, value: 'no' }), /Already answered/);
  assert.deepEqual(view(room, 'p1').game.myQuestions[0].answers, { p2: 'yes' });
  assert.equal(view(room, 'p2').game.toAnswer.length, 1);
  act('p3', { t: 'answer', questionId: q1.id, value: ' kind of ' });
  for (const from of ['p2', 'p3']) {
    const q = questionOf(room, from);
    for (const r of q.responders) act(r, { t: 'answer', questionId: q.id, value: 'no' });
  }
  assert.equal(g.round, 2);
  assert.equal(g.step, 'ask');
  const mine = view(room, 'p1').game.myQuestions;
  assert.equal(mine.length, 1);
  assert.deepEqual(mine[0].answers, { p2: 'yes', p3: 'kind of' });
});

test('round with no questions skips to next ask', () => {
  const { room, act } = setup(2, { timer: 60 });
  const g = room.game;
  assert.equal(g.deadline, 1000 + 60000);
  act(null, { t: 'timeout', round: 1, step: 'ask' });
  assert.equal(g.round, 2);
  assert.equal(g.step, 'ask');
});

test('timeout fills "—"; stale timeouts ignored', () => {
  const { room, act } = setup(3, { timer: 90 });
  const g = room.game;
  act('p1', { t: 'ask', text: 'Q1' });
  act(null, { t: 'timeout', round: 1, step: 'ask' });
  assert.equal(g.step, 'answer');
  const q = questionOf(room, 'p1');
  assert.deepEqual(q.responders, ['p2', 'p3']);
  act('p2', { t: 'answer', questionId: q.id, value: 'no' });
  act(null, { t: 'timeout', round: 1, step: 'ask' }); // stale
  assert.equal(g.step, 'answer');
  act(null, { t: 'timeout', round: 1, step: 'answer' });
  assert.deepEqual(q.answers, { p2: 'no', p3: '—' });
  assert.equal(g.round, 2);
  assert.throws(() => act('p2', { t: 'timeout', round: 2, step: 'ask' }), GameError);
});

// --- guesses ----------------------------------------------------------------

test('guess hit eliminates target, miss eliminates guesser; locked characters', () => {
  const { room, act } = setup(4);
  const g = room.game;
  assert.throws(() => act('p1', { t: 'guess', opponentId: 'p2', characterId: charOf(room, 'p1') }), /Locked/);
  assert.throws(() => act('p1', { t: 'flip', opponentId: 'p2', characterId: charOf(room, 'p1'), down: false }), /Locked/);
  assert.throws(() => act('p1', { t: 'guess', opponentId: 'p1', characterId: g.board[0] }), GameError);

  const ev = act('p1', { t: 'guess', opponentId: 'p2', characterId: charOf(room, 'p2') });
  assert.match(ev[0], /Hit!/);
  assert.equal(P(room, 'p2').alive, false);
  assert.deepEqual(P(room, 'p2').out, { round: 1, by: 'p1', kind: 'hit', n: 1 });
  assert.throws(() => act('p2', { t: 'guess', opponentId: 'p3', characterId: g.board[0] }), /out/);
  assert.throws(() => act('p1', { t: 'guess', opponentId: 'p2', characterId: g.board[0] }), GameError);

  // revealed character is locked (and flipped) on every board
  const v3 = view(room, 'p3').game;
  for (const c of [charOf(room, 'p2'), charOf(room, 'p3')]) {
    assert.ok(v3.boards.p4.locked.includes(c));
    assert.ok(v3.boards.p4.flipped.includes(c));
  }
  assert.throws(() => act('p3', { t: 'guess', opponentId: 'p4', characterId: charOf(room, 'p2') }), /Locked/);

  const miss = act('p3', { t: 'guess', opponentId: 'p4', characterId: spares(room)[0] });
  assert.match(miss[0], /Miss!/);
  assert.equal(P(room, 'p3').alive, false);
  assert.deepEqual(P(room, 'p3').out, { round: 1, by: 'p4', kind: 'miss', n: 2 });
  assert.equal(g.guesses.length, 2);
  assert.deepEqual(view(room, 'p4').game.guesses[1], {
    round: 1, by: 'p3', target: 'p4', characterId: spares(room)[0], hit: false,
  });
});

test('mid-step elimination in ask step re-checks completion', () => {
  const { room, act } = setup(3);
  const g = room.game;
  act('p1', { t: 'ask', text: 'Q1' });
  act('p2', { t: 'ask', text: 'Q2' });
  act('p3', { t: 'guess', opponentId: 'p1', characterId: spares(room)[0] }); // p3 out, never asked
  assert.equal(g.step, 'answer');
  assert.deepEqual(questionOf(room, 'p1').responders, ['p2']);
});

test('mid-step elimination in answer step: question dropped, "out" answers, completion', () => {
  const { room, act } = setup(4);
  askAll(room, act);
  assert.equal(room.game.step, 'answer');
  // everyone answers everything except p4's owed answers; p4's question gets only p1's answer
  for (const from of ['p1', 'p2', 'p3']) {
    const q = questionOf(room, from);
    for (const id of q.responders) if (id !== 'p4') act(id, { t: 'answer', questionId: q.id, value: 'yes' });
  }
  act('p1', { t: 'answer', questionId: questionOf(room, 'p4').id, value: 'no' });
  assert.deepEqual(view(room, 'p1').game.waitingOn.sort(), ['p2', 'p3', 'p4']);
  act('p1', { t: 'guess', opponentId: 'p4', characterId: charOf(room, 'p4') });
  assert.equal(room.game.questions.some((q) => q.from === 'p4'), false);
  assert.equal(room.game.round, 2, 'step completes once nothing is owed');
  assert.equal(questionOf(room, 'p1', 1).answers.p4, 'out');
  assert.equal(view(room, 'p2').game.myQuestions[0].answers.p4, 'out');
});

test('flip toggles own board; pressure counts opponents’ flips', () => {
  const { room, act } = setup(3);
  const c = spares(room)[0];
  act('p1', { t: 'flip', opponentId: 'p2', characterId: c, down: true });
  act('p1', { t: 'flip', opponentId: 'p2', characterId: c, down: true });
  assert.deepEqual(view(room, 'p1').game.boards.p2.flipped.sort(), [c, charOf(room, 'p1')].sort());
  const pressure = view(room, 'p2').game.pressure;
  assert.deepEqual(pressure.find((x) => x.from === 'p1'), { from: 'p1', left: 18 });
  assert.deepEqual(pressure.find((x) => x.from === 'p3'), { from: 'p3', left: 19 });
  act('p1', { t: 'flip', opponentId: 'p2', characterId: c, down: false });
  assert.deepEqual(view(room, 'p1').game.boards.p2.flipped, [charOf(room, 'p1')]);
  assert.throws(() => act('p1', { t: 'flip', opponentId: 'p1', characterId: c, down: true }), /No such board/);
});

test('FFA win: last alive player, game ends with full log', () => {
  const { room, act } = setup(3);
  askAll(room, act);
  act('p1', { t: 'guess', opponentId: 'p2', characterId: charOf(room, 'p2') });
  const ev = act('p1', { t: 'guess', opponentId: 'p3', characterId: charOf(room, 'p3') });
  assert.equal(room.phase, 'ended');
  assert.equal(room.game.winner, 'p1');
  assert.ok(ev.includes('P1 wins!'));
  const v = view(room, 'p3');
  assert.ok(v.players.every((p) => p.character));
  assert.equal(v.game.allQuestions.length, 1); // p2/p3 pending questions dropped
  assert.equal(v.game.deadline, null);
  assert.deepEqual(v.game.waitingOn, []);
  assert.throws(() => act('p1', { t: 'ask', text: 'x' }), GameError);
});

test('2-player FFA', () => {
  const { room, act } = setup(2);
  act('p2', { t: 'guess', opponentId: 'p1', characterId: spares(room)[0] });
  assert.equal(room.phase, 'ended');
  assert.equal(room.game.winner, 'p1');
});

// --- ring -------------------------------------------------------------------

test('Ring: single cycle, answer only hunter, guess only target', () => {
  const { room, act } = setup(4, { mode: 'ring' });
  const g = room.game;
  const ids = ['p1', 'p2', 'p3', 'p4'];
  let cur = 'p1';
  const seen = new Set();
  for (let i = 0; i < 4; i++) {
    seen.add(cur);
    cur = g.targets[cur];
  }
  assert.equal(cur, 'p1');
  assert.equal(seen.size, 4);
  for (const id of ids) {
    const v = view(room, id).game;
    assert.equal(v.target, g.targets[id]);
    assert.deepEqual(Object.keys(v.boards), [g.targets[id]]);
    assert.deepEqual(v.pressure, [{ from: null, left: 19 }]); // auto board 20
  }
  const notTarget = ids.find((id) => id !== 'p1' && id !== g.targets.p1);
  assert.throws(
    () => act('p1', { t: 'guess', opponentId: notTarget, characterId: charOf(room, notTarget) }),
    /only guess your target/,
  );
  askAll(room, act);
  for (const id of ids) assert.deepEqual(questionOf(room, id).responders, [g.targets[id]]);
  const v1 = view(room, 'p1').game;
  assert.equal(v1.toAnswer.length, 1);
  assert.equal(v1.toAnswer[0].from, null);
  assert.equal(v1.toAnswer[0].questionId, questionOf(room, hunterOf(room, 'p1')).id);
});

test('Ring: board inheritance on hit', () => {
  const { room, act } = setup(4, { mode: 'ring' });
  const g = room.game;
  const a = 'p1';
  const b = g.targets[a];
  const c = g.targets[b];
  const [s0, s1] = spares(room);
  act(a, { t: 'flip', opponentId: b, characterId: s0, down: true });
  act(b, { t: 'flip', opponentId: c, characterId: s1, down: true });
  act(a, { t: 'guess', opponentId: b, characterId: charOf(room, b) });
  assert.equal(g.targets[a], c);
  const v = view(room, a).game;
  assert.deepEqual(Object.keys(v.boards), [c]);
  assert.ok(v.boards[c].flipped.includes(s1), 'inherits b’s board on c');
  assert.ok(!v.boards[c].flipped.includes(s0));
  assert.deepEqual(view(room, b).game.boards, {});
  assert.equal(view(room, b).game.target, null);
  assert.equal(hunterOf(room, c), a);
});

test('Ring: board inheritance on miss', () => {
  const { room, act } = setup(4, { mode: 'ring' });
  const g = room.game;
  const a = 'p1';
  const b = g.targets[a];
  const h = hunterOf(room, a);
  const [s0, s1] = spares(room);
  act(a, { t: 'flip', opponentId: b, characterId: s0, down: true });
  act(a, { t: 'guess', opponentId: b, characterId: s1 });
  assert.equal(P(room, a).alive, false);
  assert.equal(g.targets[h], b);
  const vh = view(room, h).game;
  assert.deepEqual(Object.keys(vh.boards), [b]);
  assert.ok(vh.boards[b].flipped.includes(s0));
  assert.equal(hunterOf(room, b), h);
});

test('Ring: 2-player endgame targets each other, then win', () => {
  const { room, act } = setup(3, { mode: 'ring' });
  const g = room.game;
  const a = 'p1';
  const b = g.targets[a];
  const c = g.targets[b];
  act(a, { t: 'guess', opponentId: b, characterId: charOf(room, b) });
  assert.equal(g.targets[a], c);
  assert.equal(g.targets[c], a);
  askAll(room, act);
  assert.deepEqual(questionOf(room, a).responders, [c]);
  assert.deepEqual(questionOf(room, c).responders, [a]);
  act(c, { t: 'guess', opponentId: a, characterId: charOf(room, a) });
  assert.equal(room.phase, 'ended');
  assert.equal(g.winner, c);
});

// --- view -------------------------------------------------------------------

test('view hides others’ characters and answers; spectators see all', () => {
  const { room, act } = setup(3);
  const v = view(room, 'p2');
  for (const p of v.players) assert.equal(p.character, p.id === 'p2' ? charOf(room, 'p2') : null);
  askAll(room, act);
  const q1 = questionOf(room, 'p1');
  act('p2', { t: 'answer', questionId: q1.id, value: 'yes' });
  const v3 = view(room, 'p3').game;
  assert.equal(v3.myQuestions.length, 1);
  assert.equal(v3.myQuestions[0].text, 'q from p3');
  assert.equal(v3.allQuestions, null);
  assert.ok(!JSON.stringify(view(room, 'p3')).includes('"yes"'));

  // out player (spectator) sees all characters
  act('p3', { t: 'guess', opponentId: 'p1', characterId: spares(room)[0] });
  assert.ok(view(room, 'p3').players.every((p) => p.character));
  assert.equal(view(room, 'p2').players.find((p) => p.id === 'p1').character, null);
});

test('view hides hunter identity in Ring', () => {
  const { room } = setup(5, { mode: 'ring' });
  for (const id of ['p1', 'p2', 'p3', 'p4', 'p5']) {
    const h = hunterOf(room, id);
    const vv = view(room, id);
    assert.ok(vv.game.pressure.every((x) => x.from === null));
    assert.equal(vv.game.target, room.game.targets[id]);
    assert.ok(!JSON.stringify(vv).includes('targets'));
    assert.ok(!(h in vv.game.boards));
    // with 5 players nobody's target is their hunter; the hunter id must not leak via targeting fields
    const { target, boards, pressure, toAnswer, myQuestions } = vv.game;
    assert.equal(JSON.stringify({ target, boards, pressure, toAnswer, myQuestions }).includes(`"${h}"`), false);
  }
});

// --- membership -------------------------------------------------------------

test('kick and leave in game count as out; host handover', () => {
  const { room, act } = setup(4);
  act('p1', { t: 'kick', playerId: 'p4' });
  assert.equal(P(room, 'p4').out.kind, 'kick');
  assert.throws(() => act('p2', { t: 'kick', playerId: 'p3' }), /Host only/);
  act('p1', { t: 'leave' });
  assert.equal(P(room, 'p1').out.kind, 'leave');
  assert.equal(room.hostId, 'p2');
  assert.throws(() => act('p1', { t: 'ask', text: 'x' }), /Not in this room/);
});

test('lobby: leave removes, disconnect hands host over, kick removes', () => {
  const ctx = { now: 0, roles: ROLES, rng: mulberry32(3) };
  const room = createRoom({ code: 'X', hostId: 'p1', hostName: 'A' });
  addPlayer(room, { id: 'p2', name: 'B' });
  addPlayer(room, { id: 'p3', name: 'C' });
  apply(room, 'p1', { t: 'disconnect' }, ctx);
  assert.equal(room.hostId, 'p2');
  apply(room, 'p1', { t: 'connect' }, ctx);
  assert.equal(room.hostId, 'p2');
  apply(room, 'p2', { t: 'leave' }, ctx);
  assert.deepEqual(room.players.map((p) => p.id), ['p1', 'p3']);
  assert.equal(room.hostId, 'p3');
  apply(room, 'p3', { t: 'kick', playerId: 'p1' }, ctx);
  assert.deepEqual(room.players.map((p) => p.id), ['p3']);
});

test('favs, rematch and back to lobby', () => {
  const { room, act } = setup(3);
  askAll(room, act);
  const q = questionOf(room, 'p1');
  act('p2', { t: 'answer', questionId: q.id, value: 'yes' });
  assert.throws(() => act('p1', { t: 'fav', entryId: q.id }), GameError);
  act('p1', { t: 'guess', opponentId: 'p2', characterId: charOf(room, 'p2') });
  act('p1', { t: 'guess', opponentId: 'p3', characterId: charOf(room, 'p3') });
  act('p3', { t: 'fav', entryId: `${q.id}:p2` });
  act('p3', { t: 'fav', entryId: q.id });
  act('p3', { t: 'fav', entryId: q.id });
  assert.deepEqual(view(room, 'p3').game.favs, [`${q.id}:p2`]);
  assert.deepEqual(view(room, 'p1').game.favs, []);
  assert.throws(() => act('p3', { t: 'fav', entryId: `${q.id}:p1` }), /Bad entry/);
  assert.throws(() => act('p2', { t: 'rematch' }), /Host only/);

  act('p3', { t: 'leave' });
  act('p1', { t: 'rematch' });
  assert.equal(room.phase, 'playing');
  assert.deepEqual(room.players.map((p) => p.id), ['p1', 'p2']);
  assert.ok(room.players.every((p) => p.alive && p.character && !p.out));
  assert.equal(room.game.round, 1);
  assert.deepEqual(room.game.questions, []);

  act('p2', { t: 'guess', opponentId: 'p1', characterId: charOf(room, 'p1') });
  act('p1', { t: 'lobby' });
  assert.equal(room.phase, 'lobby');
  assert.equal(room.game, null);
  assert.ok(room.players.every((p) => p.alive && !p.character));
  assert.equal(view(room, 'p1').game, null);
});

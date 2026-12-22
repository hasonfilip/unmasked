// Per-player filtered snapshot of a room (protocol.md "Snapshot", without t).

import { hasAsked, hunterOf, lockedFor, owing } from './game.js';

export function view(room, playerId) {
  const me = room.players.find((p) => p.id === playerId);
  const seeAll = room.phase === 'ended' || (room.phase === 'playing' && me && !me.alive);
  return {
    you: playerId,
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    settings: { ...room.settings },
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      isHost: p.id === room.hostId,
      alive: p.alive,
      character: p.id === playerId || !p.alive || seeAll ? p.character : null,
      out: p.out ? { ...p.out } : null,
    })),
    game: room.game ? gameView(room, playerId) : null,
  };
}

function gameView(room, pid) {
  const g = room.game;
  const ring = !!g.targets;
  const ended = room.phase === 'ended';
  const me = room.players.find((p) => p.id === pid);
  const myAlive = !!me?.alive && !ended;

  const locked = lockedFor(room, pid);
  const boards = {};
  for (const [oid, flipped] of Object.entries(g.boards[pid] ?? {})) {
    boards[oid] = { flipped: [...new Set([...flipped, ...locked])], locked: [...locked] };
  }

  const leftFor = (from) => {
    const lockedF = lockedFor(room, from);
    const down = new Set([...(g.boards[from]?.[pid] ?? []), ...lockedF]);
    return g.board.filter((c) => !down.has(c)).length;
  };
  let pressure = [];
  if (myAlive) {
    if (ring) {
      const h = hunterOf(room, pid);
      if (h) pressure = [{ from: null, left: leftFor(h) }];
    } else {
      pressure = room.players
        .filter((p) => p.alive && p.id !== pid)
        .map((p) => ({ from: p.id, left: leftFor(p.id) }));
    }
  }

  let waitingOn = [];
  if (room.phase === 'playing') {
    waitingOn =
      g.step === 'ask'
        ? room.players.filter((p) => p.alive && !hasAsked(g, p.id)).map((p) => p.id)
        : owing(room);
  }

  const toAnswer =
    myAlive && g.step === 'answer'
      ? g.questions
          .filter((q) => q.round === g.round && q.responders?.includes(pid) && !(pid in q.answers))
          .map((q) => ({ questionId: q.id, from: ring ? null : q.from, text: q.text }))
      : [];

  return {
    round: g.round,
    step: g.step,
    deadline: ended ? null : g.deadline,
    board: [...g.board],
    target: ring ? (g.targets[pid] ?? null) : null,
    boards,
    pressure,
    waitingOn,
    asked: hasAsked(g, pid),
    toAnswer,
    myQuestions: g.questions
      .filter((q) => q.from === pid)
      .reverse()
      .map((q) => ({ id: q.id, round: q.round, text: q.text, answers: { ...q.answers } })),
    guesses: g.guesses.map((x) => ({ ...x })),
    winner: g.winner,
    allQuestions: ended
      ? g.questions.map((q) => ({ id: q.id, round: q.round, from: q.from, text: q.text, answers: { ...q.answers } }))
      : null,
    favs: [...(g.favs[pid] ?? [])],
  };
}

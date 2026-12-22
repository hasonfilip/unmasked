# Unmasked — protocol & module contracts

The contract between server and client. Rules are in [design.md](design.md).
Both modes, reconnect, timer, kick, rematch are in scope; "later twists" are not.

## Transport

One WebSocket at `/ws` on the same origin as the static client. JSON text
frames, every message has `t`.

## Client → server

| t | fields | who / when |
|---|---|---|
| `create` | `name` | anyone, not in a room |
| `join` | `code`, `name`, `token?` | `token` restores a seat (any phase); unknown token → `error` "Seat not found" (client drops it and may join fresh). Without token: lobby only. Names 1–20 chars, unique (case-insensitive), max 20 players |
| `leave` | — | leaves room; lobby = removed, in game = counts as out (`kind:"leave"`); seat token voided |
| `settings` | `settings` (partial) | host, lobby |
| `start` | — | host, lobby, enough players |
| `kick` | `playerId` | host; in lobby removes, in game = out (`kind:"kick"`); seat token voided |
| `ask` | `text` (1–140 chars, trimmed) | alive, step `ask`, once per round |
| `answer` | `questionId`, `value` (`"yes"`, `"no"`, or text 1–60 chars) | alive, a responder of that question, once |
| `flip` | `opponentId`, `characterId`, `down` (bool) | alive or out, own board of that opponent, not locked |
| `guess` | `opponentId`, `characterId` | alive, playing; FFA any alive opponent, Ring only own target; character on board and not locked |
| `fav` | `entryId` (question id or `questionId:playerId` for an answer) | ended; toggles |
| `rematch` | — | host, ended → new deal, same players, `playing` |
| `lobby` | — | host, ended → back to `lobby` |

## Server → client

- `{t:"joined", code, playerId, token}` — after `create`/`join`; client stores
  `token` in `localStorage` under `unmasked:<code>` and puts `#<code>` in the URL.
- `{t:"state", ...snapshot}` — after every change, to every connected player
  in the room, filtered for them.
- `{t:"event", text}` — short toast ("Ana guessed Bob — Saint. Hit!").
- `{t:"error", msg}` — rejected action; nothing changed.
- `{t:"left", reason: "leave" | "kick" | "elsewhere"}` — this socket no longer
  holds a seat. `leave`/`kick`: token is void, client drops it and goes home.
  `elsewhere`: the same seat was opened on another socket; keep the token, don't
  auto-rejoin (that would steal it back).

## Snapshot (`t:"state"`)

```js
{
  t: "state",
  you: "p2",                        // your playerId
  code: "ZMVG",
  hostId: "p1",
  phase: "lobby" | "playing" | "ended",
  settings: {
    mode: "ffa" | "ring",
    boardSize: null | 12..40,       // null = auto: ≤4 players 20, 5–8 24, 9+ 30,
                                    //   capped at the pool size (TB has 22)
    pool: "all" | "tb" | "bmr" | "snv" | "exp",
    timer: 0 | 60 | 90 | 120        // seconds per step, 0 = off
  },
  players: [{
    id, name, connected, isHost,
    alive,                          // true in lobby
    character: null | "saint",      // shown for: yourself, out players; everyone
                                    // when ended or when you are out (spectator)
    out: null | { round, by: playerId|null, kind: "hit" | "miss" | "kick" | "leave",
                  n }               // n = elimination order (1, 2, …)
                                    // hit: by = guesser; miss: by = the opponent
                                    // they guessed; kick/leave: by = null
  }],
  game: null | {                    // null in lobby
    round: 1,
    step: "ask" | "answer",
    deadline: null | epochMs,
    board: ["saint", "imp", ...],   // character ids, display order
    target: null | playerId,        // Ring: your current target; FFA: null
    boards: {                       // your boards, keyed by opponent you track
      [opponentId]: { flipped: [characterId], locked: [characterId] }
    },                              // FFA: every opponent (also out ones, frozen)
                                    // Ring: only your current target
    pressure: [{ from: playerId | null, left: n }],
                                    // candidates an opponent still has on you;
                                    // Ring: one entry, from: null (hunter is secret)
    waitingOn: [playerId],          // ask step: who hasn't asked; answer step: who still owes answers
    asked: bool,                    // you submitted a question this round
    toAnswer: [{ questionId, from: playerId | null, text }],
                                    // unanswered questions you owe; Ring: from = null
    myQuestions: [{                 // newest first, all rounds
      id, round, text,
      answers: { [playerId]: "yes" | "no" | text | "—" | "out" }
                                    // only responders; missing key = not yet
    }],
    guesses: [{ round, by, target, characterId, hit }],   // public
    winner: null | playerId,
    // ended only:
    allQuestions: null | [{ id, round, from, text, answers }],
    favs: [entryId]                 // yours
  }
}
```

`locked` on a board = your own character + every revealed (out) character.
Locked characters are also in `flipped`.

## Server modules

```
server/game.js   pure rules, no I/O, no timers, no Date.now()
server/view.js   view(room, playerId) -> snapshot (above, without t)
server/rooms.js  registry, code generation, sockets, timers, idle GC
server/index.js  http static (client/, data/) + ws on /ws, PORT env (default 8080)
                 /data/roles.json is served from the roles loaded at startup
                 (built-in fallback list if the file is missing); /healthz → ok
```

`game.js` API:

```js
createRoom({ code, hostId, hostName })          -> room
addPlayer(room, { id, name })                    // lobby only
apply(room, playerId, action, ctx)               -> events: string[]
  // action = the client message (t + fields) or {t:"timeout", round, step}
  //   from rooms.js (playerId null). Also {t:"disconnect"} / {t:"connect"}.
  // ctx = { now, roles, rng }  roles = data/roles.json array, rng() in [0,1)
  // validates first, throws GameError(msg) without mutating; then mutates room.
  // Sets room.game.deadline when a step starts and settings.timer > 0.
```

Round logic:
- `ask` ends when every alive player has asked, or on timeout. Then `answer`.
- Responders of a question: FFA all alive players except asker; Ring the
  asker's target. Fixed when `answer` starts.
- `answer` ends when every alive responder answered every question they owe,
  or on timeout (missing → `"—"`). Then round+1, `ask`.
- A round with no questions goes straight to the next `ask`.
- When a player goes out mid-step: their question is dropped, answers owed to
  them are dropped, answers they owed become `"out"`; re-check step completion.
- Game ends when one player is alive → `winner`. If it ever hits zero alive
  (shouldn't), `winner: null`.

Ring: on start, random cyclic order; target = next alive in the ring. When X
goes out (any reason), X's hunter H gets target = X's target and inherits X's
board on that target (union into H's board if any). On a hit, H is the guesser.

Membership:
- Host handover: host leaves (any phase) → next player in seat order,
  preferring connected ones. Host disconnects in `lobby`/`ended` → same. A player
  (re)connecting in `lobby`/`ended` while the host is disconnected becomes host.
  In `playing` a disconnected host stays host.
- Players who leave or are kicked during `playing`/`ended` stay listed (out)
  until `rematch`/`lobby`, which drop them.
- Rooms are dropped after 1 h with no connected sockets, or at once when the
  lobby empties.

Board draw: pool excludes travellers and fabled. Sample `boardSize`
characters keeping the pool's good/evil ratio (at least 1 evil, at least 1
good), shuffle, deal unique characters to players. Error if pool < size or
size < players.

## data/roles.json

```js
[{ id: "saint", name: "Saint", team: "townsfolk" | "outsider" | "minion" | "demon",
   edition: "tb" | "bmr" | "snv" | "exp", ability: "...", icon: "icons/saint.webp" }]
```

`icon` is relative to the site root; files live in `client/icons/`. Pool `exp`
= edition `exp`. Travellers and fabled are not in the file.

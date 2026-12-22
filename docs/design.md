# Unmasked — design

Multiplayer deduction game on Blood on the Clocktower characters. Inspired by
the 1v1 community game at beardytas.com/guess-who; this one scales to a table.

Everyone is dealt a secret character from a shared board. Ask yes/no questions,
flip down what it can't be, guess an opponent to knock them out. A wrong guess
knocks *you* out. Last one standing wins.

## Modes

### Free-for-all (FFA)

- One shared board; every player has a unique character from it.
- Each round, every alive player writes **one question at the same time**.
- Every other alive player answers it. Answers are **visible to the asker only**.
- You keep **one board per opponent** and flip it from their answers.
- **Guess any time**, any opponent. Resolves immediately, in server order:
  - hit → opponent is out, their character revealed;
  - miss → you are out, your character revealed.
- Guessing costs nothing but the risk.

### Ring

Same rounds, different targeting.

- Players are placed in a secret random ring. You know only **your target**,
  not who hunts you.
- You ask only your target; you answer only your hunter's question
  (shown as "Your hunter asks…").
- You may only guess your target.
- Whoever goes out, **their board passes to their hunter**:
  - hit → you inherit your target's target, with the target's board for them;
  - miss → you are out; your hunter now targets your target and inherits your
    board for them.
- With two left they target each other; it plays as the classic 1v1.

## Round flow

Global rounds keep everyone in step; flipping and guessing are free at any time.

1. **Ask** — every alive player submits a question. Ends when all submitted or
   timer runs out (no question = sit this round out as asker).
2. **Answer** — each player gets a stack of the questions they must answer
   (FFA: all opponents'; Ring: hunter's). Yes / No / short free text.
   Answers stream to the asker as they arrive. Ends when all answered or timer
   runs out (missing = "—").
3. Next round starts immediately with Ask. Writing the next question is also
   the time to flip.

The answering player sees their own character's ability above the question,
as in the original.

## Shared rules

- Characters are unique per player. Board size ≥ player count.
- On every board, these are flipped down automatically and locked:
  your own character, and every revealed (out) character.
- Out players stop asking and answering, can't guess, and become spectators
  who see all characters. Their pending questions are dropped; askers see
  "out" in place of their answer.
- Win: last alive player. FFA allows 2 players (classic 1v1).
- Your "pressure" indicator: for each opponent, how many candidates they have
  left on you (server knows flips). Original showed this as "They've flipped".

## Lobby & settings

Create room → 4-letter code + invite link → enter name → host configures:

| Setting | Default | Range |
|---|---|---|
| Mode | FFA | FFA, Ring |
| Board size | 20 (≤4 players), 24 (5–8), 30 (9+) | 12–40 |
| Character pool | All | All / TB / BMR / SnV / Experimental |
| Phase timer | off | off, 60s, 90s, 120s |

Start needs ≥2 players (FFA) or ≥3 (Ring). Host can kick (kicked = out,
character revealed). If host leaves, host passes to the next player.

Board draw: random characters from the pool, keeping a good/evil mix
(roughly the pool's ratio). Then deal each player a unique one.

## End screen

- Winner, everyone's characters, elimination order (who knocked whom, hit or
  miss).
- **Full Q&A log revealed to all**, private answers included — the fun recap.
- Stats per player: questions asked, rounds survived, correct guesses.
- Double-tap ❤️ favourites (from the original), "Copy results".
- Rematch (same room, same players, new deal) / Lobby.

## Screens (mobile-first)

- **Home** — create / join by code.
- **Lobby** — players list, settings (host), start.
- **Game**
  - top: opponent strip (FFA) or target card (Ring); each tab shows name,
    candidates left, out state. Tap to switch board.
  - middle: board grid for the selected opponent; tap to flip.
  - bottom bar by phase: question input · answer stack · waiting / answers
    received for your question. `Guess` button always there.
  - log drawer: your questions with each opponent's answers.
- **Guess picker** — opponent + one of their unflipped characters, confirm.
- **Results**.

## Architecture

One Node process (Node 22, ES modules, `ws`) serves the static client and the
WebSocket. Rooms live in memory; no database. Idle rooms are dropped after 1 h.

```
server/
  game.js      pure game logic: (state, action) -> state | error. No I/O.
  view.js      per-player filtered snapshot of a room
  rooms.js     room registry, timers, idle GC
  index.js     http static + ws wiring
client/
  index.html, app.js, style.css   vanilla JS, render from snapshot
data/
  roles.json   id, name, team, edition, ability, icon
test/
  game.test.js node:test on game.js
```

### Server is authoritative

All rules in `game.js`. After every action the server sends each connected
player a **full snapshot filtered for them** (`view.js`): no deltas, which also
makes reconnect trivial. Hidden from a player: other characters (until out or
game end), other people's questions' answers, Ring ring order beyond own target.

### Messages

Client → server (`{t, ...}`):

| t | payload |
|---|---|
| `create` | name |
| `join` | code, name, token? |
| `settings` | partial settings (host) |
| `start` / `rematch` | — (host) |
| `kick` | playerId (host) |
| `ask` | text |
| `answer` | questionId, value: `yes`/`no`/text |
| `flip` | opponentId, characterId, down: bool |
| `guess` | opponentId, characterId |
| `fav` | entryId |

Server → client: `state` (snapshot), `error` (msg), `event` (toast: "Ana
guessed Bob — Saint. Correct!").

### Reconnect

`join` returns a player token stored in `localStorage`. Rejoining with it
restores the seat. Disconnected players stay in; the timer (if on) covers
stalls, otherwise the host can kick.

## Hosting

Single container (`Dockerfile`, `PORT` env). Runs on any VPS behind a reverse
proxy with WebSocket upgrade, or on a PaaS with WebSocket support. Nothing else
needed. No sharing with other projects.

## Data & licensing

Character names, ability text and icons belong to The Pandemonium Institute.
Fetch them into `data/roles.json` with a script rather than hand-copying;
keep the deployment non-commercial / private.

## Milestones

1. **FFA core** — game logic + tests, lobby, rounds, flips, guesses, win.
2. **Robustness** — reconnect, timer, kick, host handover, idle GC.
3. **Ring mode**.
4. **Polish** — end screen recap, favourites, rematch, flip animations,
   Docker + deploy.
5. **Later twists** (lobby toggles):
   - *One lie*: each player may secretly lie once; revealed at the end.
   - *Ghost guess*: out players keep one last guess for a bonus.
   - *Points scoring* instead of last-standing, for big groups.

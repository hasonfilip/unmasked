# Unmasked

<img src="client/brand/ccc-sleeve.png" alt="Community Created Content" width="220">

A multiplayer deduction game played with [Blood on the Clocktower](https://bloodontheclocktower.com/) characters.

Everyone is secretly dealt a character from a shared board. Ask yes/no questions, flip down
the characters an opponent can't be, and unmask them by naming their character. Guess right and
they're out; guess wrong and you are. Last one standing wins.

## Credit

Unmasked is a multiplayer take on **[Guess Who? on the Clocktower](https://www.beardytas.com/guess-who/)**
by **BeardyTas**, a 1v1 community game. Its core loop and much of its look and flow (the token board,
the answer sheet, the one-shot guess, the questions log and favourites) come from there. Go play
the original.

## How it plays

- **Free-for-all**: every round, all players write one question at the same time and every
  opponent answers it. You keep a board per opponent and can unmask anyone at any time.
- **Ring**: you only know your target, not who hunts you. Unmask your target and you inherit
  their target, along with their notes.

Rules in detail: [docs/design.md](docs/design.md). Client–server messages: [docs/protocol.md](docs/protocol.md).

## Running it

```sh
npm install
npm start        # http://localhost:8080 (PORT to change)
npm test
```

Node 22+. One process serves the page and the WebSocket; rooms live in memory, no database.
Add `?mock` to the URL to browse the screens with sample data and no server.

Deploying with Docker: [docs/deploy.md](docs/deploy.md).

## Character data

`data/roles.json` and `client/icons/` come from the official
[BotC toolmaker resources](https://github.com/ThePandemoniumInstitute/botc-release/tree/main/resources),
used under The Pandemonium Institute's Community Created Content Policy. Refresh with
`node scripts/fetch-roles.mjs` (`--force` re-downloads existing icons).

## Disclaimer

Unofficial fan project, not affiliated with or endorsed by The Pandemonium Institute.
Blood on the Clocktower, its characters, names, ability text and artwork belong to
The Pandemonium Institute. Non-commercial; please keep it that way. The Community Created Content
logo is TPI's, shown as their [policy](https://bloodontheclocktower.com/pages/community-created-content-policy) asks.

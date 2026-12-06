# 4-Way Chess

A four-player chess implementation for the 14×14 board: rules engine, bots, and a web client, in a TypeScript monorepo.

The interesting part is not the game. It is the correctness problem underneath it.

## What it looks like

A bot-vs-bot free-for-all, twenty-one moves in. Green has been checkmated and is greyed out: dead pieces never move and never give check, but they still block movement and can be captured for zero points, so they become pure terrain. Scores on the left are the FFA points race, which is how the game is actually won. In the move list, `d3xc4e.p.` is an en passant capture across perpendicular pawn walls.

![Mid-game free-for-all with a checkmated player](docs/screenshots/02-midgame.png)

The opening position. Every army's back line reads `RNBQKBNR` from its own left, which makes the position 90° rotationally symmetric and is the divergence from chess.com described in `docs/RULES.md` §4.2.

![Opening position](docs/screenshots/01-start.png)

Three themes, switchable mid-game.

| Atelier | Storybook |
|---|---|
| ![Atelier theme](docs/screenshots/03-atelier.png) | ![Storybook theme](docs/screenshots/04-storybook.png) |

## The correctness problem

Standard chess engines prove their move generation is right by comparing `perft` node counts against published reference data. Everyone uses the same numbers, so a bug shows up immediately.

**No such reference data exists for four-way chess.** There is nothing to check against, and this ruleset deliberately diverges from chess.com's at four squares (see `docs/RULES.md` §4.2), so even borrowing their behaviour would not settle it.

So correctness rests on three legs instead:

1. **Differential testing.** `naive.ts` implements the entire ruleset a second time, sharing no logic with the fast path. It brute-forces every ordered square pair and re-derives paths from scratch, where `movegen.ts` uses reverse attack detection and precomputed tables. The two implementations must agree across millions of positions reached by random play, in both game modes, with random eliminations mixed in. Two independent implementations agreeing is real evidence. One implementation agreeing with itself is not.

2. **Frozen perft baselines.** Not externally verified, but any change that moves a number gets caught on the next run. Worth noting the opening is a *weak* target here: the four armies cannot reach each other in the first round, so perft to depth 4 contains zero captures. A tactical position is frozen alongside it for that reason.

3. **Named rule tests.** Every rule in `docs/RULES.md` has a test that cites its section number, so the spec and the suite cannot drift apart silently.

## The one architectural rule

> The rules engine is a pure, dependency-free TypeScript package with no I/O, no framework, and no knowledge of how it is transported or drawn.

Everything downstream is a consumer of that package: the web client, the eventual mobile client, the bots, the authoritative server, analysis, replay. That is what keeps every other decision reversible.

The purity constraints are enforced by `test/architecture.test.ts`, not by convention:

- no external imports, only relative paths and `node:` builtins
- no I/O, no network, no `console`, no browser globals, no `Buffer`
- no `Math.random`, no `Date.now`, so the engine is deterministic
- no imports from `apps/*`
- erasable syntax only, so Node's native type stripping runs it with no build step

The engine has **zero dependencies, including dev dependencies.** Tests run on Node 24's built-in test runner and native TypeScript type stripping. Nothing to install, nothing to bundle.

## The army-local frame

The single idea that makes four-way chess tractable.

Four armies facing four directions invites special-casing every rule four ways, which is where four-way engines usually go wrong. Instead each army gets a local frame where `ownFile` runs 1 to 8 from its own left and `ownRank` runs 1 to 14 forward from its own back line:

| Army | ownFile | ownRank |
|---|---|---|
| red | `x − 2` | `y + 1` |
| blue | `11 − y` | `x + 1` |
| yellow | `11 − x` | `14 − y` |
| green | `y − 2` | `14 − x` |

In that frame all four armies are identical. Every back line reads `RNBQKBNR`, every king starts on own(5,1), and castling and promotion become ordinary chess rules. Transform once, then write conventional logic.

One caveat found the hard way: pawns capture diagonally into the side arms, so **`ownFile` is not bounded to 1 through 8.** It legitimately reaches 0 and below. Code that assumes otherwise is wrong, and ours was, until the differential tester caught it.

## Rules worth reading about

`docs/RULES.md` is the full specification, 290 lines, every rule marked DECIDED, PROPOSED, or VERIFY. Nothing is left implicit, because undocumented behaviour becomes accidental canon the moment a player sees it.

Three that are more subtle than they look:

**Checkmate is assessed only when the mated player's turn arrives**, not when the mating move is played. A player who is "mated" but whose attacker gets eliminated first is not mated. This is load-bearing and has dedicated tests.

**A king can be captured by a third party.** It follows directly from the rule above: a checked player's king can be taken before they ever get to respond. Without this, a kingless army would be permanently immune to check and could never be eliminated at all.

**Check bonuses count only checks the move delivers.** Because two opponents move between your check and the victim's reply, a check you delivered earlier is still standing on your next turn. If standing checks scored, a player could park one permanent check and farm the bonus forever, which would poison the whole points race.

## Layout

```
packages/
  engine/        pure TS rules engine. zero deps.
  bots/          heuristic evaluation + shallow max-n search, by personality
  advisor/       standard-chess training advisor on Stockfish (MultiPV, grading, review)
  board-render/  Skia drawing layer, shared web and mobile
  ui-core/       framework-free view model
  pieces/  rating/  store/
apps/
  web/           web client
  api/           accounts API (Better Auth + D1), served at /api by functions/
  trainer/       live move trainer for standard chess, Stockfish in a Web Worker (/trainer on the deploy)
docs/
  RULES.md       the full ruleset specification
  ARCHITECTURE.md  decision register with status per decision
  ROADMAP.md  RISKS.md  COSTS.md  RATING.md
```

## Running it

Node 24 or newer (`.nvmrc` pins it — `nvm use` picks it up). The engine relies on
Node's native type stripping, so there is no build step to run first.

```bash
npm install
npm run dev            # web client
npm test               # all workspaces
npm run test:engine    # engine only, 142 tests
npm run perft          # frozen perft baselines
```

Deep correctness sweep:

```bash
node packages/engine/src/tools/differential-cli.ts 1000000
```

## Deploying

The site is a static build, the web client at `/` and the trainer at `/trainer`,
plus the accounts API at `/api` (Pages Functions in `functions/`, code in `apps/api`).
`npm run build:site` assembles the static part into `build/`, and CI runs that same
build and bundles the functions on every push, so a broken deploy shows up as a red
check before it ships.

It deploys to **Cloudflare Pages** (`docs/ARCHITECTURE.md` D14), configured by
`wrangler.toml`, and is live at https://4waychess.pages.dev. The project is already set
up; these were the one-time steps in the Cloudflare dashboard:

1. **Workers & Pages → Create → Pages → Connect to Git**, pick this repository.
2. Project name `4waychess` (must match `name` in `wrangler.toml`).
3. Production branch `main`. Framework preset **None**.
   Build command `npm run build:site`. Build output directory `build`.
4. No environment variables are needed. Node comes from `.nvmrc`.
5. Save and deploy. Every push to `main` then deploys, and every PR gets a preview URL.
6. Optional: **Custom domains → Set up a custom domain** to move the domain over.

### Accounts

Accounts live in the D1 database bound as `DB` in `wrangler.toml`. Nothing else needs
setting up: on its first request the API creates its tables (`migrations/`, recorded in
wrangler's own `d1_migrations` table) and a random session secret it keeps in the
database. Setting a `BETTER_AUTH_SECRET` of 32 or more characters in the Pages project
overrides that secret (it signs everyone out once). Without the binding, `/api` answers
503 and the account panel stays hidden, so the site still works as a static game.

To try it locally against a local database:

```bash
npm run build:site
npx wrangler pages dev build      # http://localhost:8788, D1 kept in .wrangler/
```

Password sign-in hashes with PBKDF2 (100,000 rounds). Sign-up works on Workers' free
plan (checked on the live site, December 2026), which allows 10 ms of CPU per request.
If sign-ins ever start failing with Cloudflare error 1102, move to Workers Paid or lower
`PBKDF2_ITERATIONS` in `apps/api/src/password.ts` (old hashes keep working). There is no
account deletion yet.

### Password reset

Off until the site can send email. "Forgot password?" emails a link that works once, for
one hour, and signs the account out everywhere when used. Emails go through
[Resend](https://resend.com) (free plan: 3,000 a month, 100 a day), because Pages
Functions can't use Cloudflare's `send_email` binding and Cloudflare's own Email Service
only emails people outside the account on Workers Paid. To turn it on:

1. Verify a domain you own in Resend (it gives you DNS records to add) and create an
   API key with sending access.
2. In the Pages project, under Settings > Variables and Secrets, add two secrets for
   Production: `RESEND_API_KEY` (the key) and `EMAIL_FROM` (for example
   `4-Way Chess <noreply@yourdomain.com>`, on the verified domain).
3. Redeploy. `/api/health` then reports `"passwordReset": true` and the link appears.

A failed send is logged in the Pages function logs; the page never says whether an
address has an account.

## License

Source-available for reading and evaluation. See `LICENSE`. Not open source.

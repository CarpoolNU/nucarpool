# NUCarpool

A web app that helps Northeastern University students find carpool partners while on co-op. Students sign in with their Northeastern account, enter their commute and work schedule, and pick a role — driver, rider, or viewer. The app ranks compatible students by how well their commute and schedule overlap, shows them on a map, and lets them connect, message each other, and form carpool groups.

## Tech stack

| Area      | Choice                                                                     |
| --------- | -------------------------------------------------------------------------- |
| Framework | Next.js (**Pages Router**), React, TypeScript                              |
| API       | tRPC + Zod + TanStack React Query — no REST layer                          |
| Data      | Prisma ORM on MySQL (PlanetScale in deployed environments)                 |
| Auth      | NextAuth with Azure AD (Northeastern SSO); Google added only on staging    |
| Map       | Mapbox GL JS — map, geocoding, routing                                     |
| Realtime  | Pusher — messaging and unread counts                                       |
| AWS       | SES for notification email, S3 for profile pictures                        |
| Styling   | Tailwind, plus Headless UI, MUI, Ant Design and styled-components          |
| Tooling   | Yarn Classic (1.x), Docker Compose for local MySQL, Jest, ESLint, Prettier |

Five UI systems coexist. Use whichever the file you are editing already uses; do not add a sixth.

## Running locally

Requires **Node 22** (see [`.nvmrc`](.nvmrc)), Yarn 1.x, and Docker.

```bash
git clone git@github.com:CarpoolNU/nucarpool.git
cd nucarpool
yarn install
cp .env.example .env      # then fill in real values
yarn db:start             # local MySQL 8.0 in Docker
yarn db:schema            # apply migrations, regenerate the Prisma client
yarn dev                  # http://localhost:3000
```

Ask a maintainer for development credentials. `yarn startup` runs `yarn db:start` and `yarn dev` together.

`yarn seed` loads about 70 generated users so the map and messaging have content. **It deletes every row first** — see [Dangerous commands](#dangerous-commands).

### Working in a worktree

Concurrent Claude Code sessions each get their own checkout under `.claude/worktrees/`, so one session's branch switch cannot move another's HEAD. **One ticket, one worktree, one fresh session, one PR, then stop the session.** [The development workflow doc](docs/AI_DEVELOPMENT_WORKFLOW.md#one-ticket-one-worktree-one-session) explains why.

**A task worktree per ticket is the default.** It is created for the ticket, named for it, and removed after the merge:

```bash
git fetch origin                       # it branches from origin/main as last fetched
claude --worktree <task-name>          # creates it, copies .env per .worktreeinclude
./scripts/wt-bootstrap.sh              # dependencies, Prisma client, husky hooks
# after the human merges, from the primary checkout:
git fetch origin && ./scripts/wt-cleanup.sh <task-name>
```

**A reusable slot is optional.** It is created once and recycled between tickets, so a new ticket inherits `node_modules` and the Prisma client rather than installing them. There are two, an allowlist in `wt-recycle.sh`: `.claude/worktrees/scrum` (feature and bugfix tickets) and `.claude/worktrees/infra` (tooling, CI and docs). Schema or migration work, a blocked or long-lived ticket, and a detached HEAD, `git bisect` or a non-`main` base always get a task worktree instead.

```bash
# once, from the primary checkout
git fetch origin
git worktree add --no-track -b <branch> .claude/worktrees/scrum origin/main
cp .env .claude/worktrees/scrum/.env       # never a symlink; never committed
cd .claude/worktrees/scrum && ./scripts/wt-bootstrap.sh

git worktree lock --reason "<branch>" .claude/worktrees/scrum   # hand it to a session

# between tickets, once the previous PR is merged
git fetch origin
git worktree unlock .claude/worktrees/scrum
./scripts/wt-recycle.sh scrum <next-branch-name>
```

#### The lock is the ownership gate

Nothing can detect that a session is using a directory, so `git worktree lock` is the explicit claim. `wt-recycle.sh` refuses a locked slot, which makes recycling two deliberate human commands. `claude --worktree` locks its worktree automatically; a slot made with `git worktree add` must be locked by hand. There is no override, and nothing recycles on a schedule. **A session never recycles its own slot**, deletes its own branch, or removes its own worktree.

The [`wt-*.sh`](scripts/) scripts use only non-force git commands, refuse rather than guess when a branch is not fully merged into `origin/main` (as after a squash merge), and never touch the remote or the stash. Each script's header documents its refusal rules.

#### What stays shared

- Run `yarn db:start` only from the primary checkout; the container name and port are fixed.
- Only one worktree at a time can hold port 3000.
- The stash stack is shared: use `git stash push -m <tag>` and `git stash apply`, never a bare `pop`.
- `yarn test:db` truncates every table and does not lock, so two worktrees must not run it against the same `TEST_DATABASE_URL` at once.

## Environment variables

[`.env.example`](.env.example) is the authoritative list, grouped by service with notes on which are optional. Validation runs at import time in [`src/utils/env/browser.ts`](src/utils/env/browser.ts) and [`src/utils/env/server.ts`](src/utils/env/server.ts), so a missing variable stops the app from starting rather than failing later.

Four things that reliably trip people up:

- **AWS keys use suffixed names** — `ACCESS_KEY_ID_AWS`, `SECRET_ACCESS_KEY_AWS`, `REGION_AWS`. The standard `AWS_*` names fail validation.
- **`MYSQL_*` is read only by Docker Compose** to provision the container. The app reads `DATABASE_URL`, so the credentials inside it must match the container's.
- **`GOOGLE_*` is required even locally**, though the Google button only appears when `NEXT_PUBLIC_ENV=staging`.
- **`NEXT_PUBLIC_ENV` must be `production`, `staging` or `development`.** It selects auth providers and is written into every S3 profile-picture key (`profile-pictures/{env}/{userId}`), so changing it orphans existing uploads. Unset locally it defaults to `development`; a production build has no default and fails without it.

`NEXT_PUBLIC_*` values are inlined into the client bundle and are therefore public. Everything else is server-only.

## Commands

| Command                          | Purpose                                             |
| -------------------------------- | --------------------------------------------------- |
| `yarn dev`                       | Development server on port 3000                     |
| `yarn startup`                   | Local database, then the dev server                 |
| `yarn build`                     | Production build                                    |
| `yarn lint`                      | ESLint (`--max-warnings=0`)                         |
| `yarn tsc`                       | Type check                                          |
| `yarn test`                      | Jest — mocks only, no database                      |
| `yarn test:db`                   | Integration suite against `TEST_DATABASE_URL`       |
| `yarn test:e2e`                  | Playwright — a built app in Chromium, two viewports |
| `yarn test:e2e:install`          | Fetch the browser `yarn test:e2e` needs             |
| `yarn check:format`              | Prettier, check only                                |
| `yarn check:env`                 | `.env.example` covers every required variable       |
| `yarn check:amplify`             | `amplify.yml` carries every variable to the runtime |
| `yarn check:routes`              | No test file compiles into a page route             |
| `yarn db:start` / `yarn db:stop` | Start / stop the local MySQL container              |
| `yarn db:schema`                 | Apply migrations, regenerate the Prisma client      |
| `yarn seed`                      | **Wipes** the database, then inserts sample users   |

CI runs eight checks on every pull request; `yarn lint` and `yarn tsc` are the two worth running before you push. **`e2e` does not gate pull requests**, so a PR can merge while breaking an end-to-end journey. If you touch authentication, a page guard or `e2e/`, run it on your branch with `gh workflow run e2e.yml --ref <branch>`. [The CI table](docs/AI_DEVELOPMENT_WORKFLOW.md#continuous-integration) lists every check and why the triggers differ.

Running `yarn test:e2e` locally needs `yarn test:e2e:install` once, and a `TEST_DATABASE_URL` naming a database you are willing to lose. It uses the same guard as `yarn test:db` and truncates everything it finds.

## Dangerous commands

These destroy data. Confirm `DATABASE_URL` points at your local container before running any of them.

| Command          | What it does                                                                      |
| ---------------- | --------------------------------------------------------------------------------- |
| `yarn seed`      | Deletes every row in the app tables, then inserts generated users                 |
| `yarn db:schema` | May prompt to reset the local database on drift — **and Prisma then seeds it**    |
| `yarn test:db`   | Truncates every table in the database `TEST_DATABASE_URL` names, before each test |

Two guards make these safe by default, and **neither has an override**:

- [`seedGuard.ts`](src/utils/seedGuard.ts) refuses to seed any non-local host and fails closed on a missing or unparseable `DATABASE_URL`.
- [`testDatabaseGuard.ts`](src/utils/testDatabaseGuard.ts) refuses a non-local host, a database whose name lacks a `test` word or contains `prod`/`stag`/`live`/`main`, and a `TEST_DATABASE_URL` pointing at the same database as `DATABASE_URL`.

`yarn db:schema` is the surprising one, because it is part of normal setup: if `prisma migrate dev` resets the database, Prisma runs the seed script automatically. Use `npx prisma migrate dev --skip-seed` to avoid that — appending the flag to `yarn db:schema` does not work, because yarn passes it to `prisma generate`.

Never run `prisma db push`, `prisma migrate reset`, or anything in [`scripts/`](scripts/) against a shared database without reading the docs below first.

## Formatting

`yarn check:format` runs `prettier --check .` and is a CI job. A husky pre-commit hook runs `pretty-quick --staged`, which only covers staged files — so a commit made with `--no-verify` can still fail the check.

[`.gitattributes`](.gitattributes) normalises line endings to LF on every platform, because Prettier's `endOfLine` default is `lf` and a CRLF checkout otherwise fails the check across the whole repository. If you cloned before it existed, run `git add --renormalize .` once.

## Where to look next

| Document                                                | Covers                                                               |
| ------------------------------------------------------- | -------------------------------------------------------------------- |
| [Database layer](src/server/db/README.md)               | Schema conventions, the PlanetScale workflow, data-model constraints |
| [tRPC routers](src/server/router/README.md)             | Context, auth middleware, how to write a procedure                   |
| [Testing](docs/testing.md)                              | The two Jest projects, what the suite does and does not prove        |
| [Deployment](docs/deployment.md)                        | Amplify, the environment contract, CSP, checking what is live        |
| [Operational scripts](scripts/README.md)                | Backfill, check and repair scripts — read before running any of them |
| [Development workflow](docs/AI_DEVELOPMENT_WORKFLOW.md) | The Jira-first ticket lifecycle, branch safety, the issue format     |

[`CLAUDE.md`](CLAUDE.md) holds the instructions Claude Code loads each session. It is agent configuration rather than project documentation; the docs above are the developer-facing versions.

# Deployment

The app runs on **AWS Amplify Hosting**. [`amplify.yml`](../amplify.yml) is the build specification, and a file at that path **takes precedence over the Amplify console's build settings** — so the repository is authoritative for how the app is built.

## The build

Amplify's build phase writes the container's environment into `.env.production` so `envsafe` can read it at runtime, then runs:

```
yarn run build:${BUILD_ENV}
```

`BUILD_ENV` is set **per branch in the Amplify console**, so the repository cannot tell you which script runs. **All three do the same thing**, and two of them exist only so that whatever the console has in that field still resolves:

| Script              | Command                         |
| ------------------- | ------------------------------- |
| `build:main`        | `prisma generate && next build` |
| `build:development` | `yarn build:main`               |
| `build:production`  | `yarn build:main`               |

The `&&` is load-bearing. With a single `&`, `prisma generate` is backgrounded and its exit code discarded, so the build can compile against a stale client.

### There is no development build

The two aliases used to read `NODE_ENV=development prisma generate && next build` and `NODE_ENV=production prisma generate && next build`, and this page used to say the three "differ only in `NODE_ENV`". Neither was true. A `VAR=value` prefix in a shell command list scopes the variable to **the first command only**, so `NODE_ENV` reached `prisma generate` and never `next build` — and `next build` sets `NODE_ENV=production` itself regardless. Every branch therefore got a production build, whichever script the console selected.

They are now explicit aliases, so the three cannot drift apart again without someone meaning it. **Do not "fix" this by setting `NODE_ENV=development` for `next build`** — that opts the deployed app out of production optimisation, which is not what a staging branch wants. If a deployed environment ever needs to differ, `NEXT_PUBLIC_ENV` is the variable that already expresses which deployment this is, and it is validated against an allow-list in [`src/utils/env/browser.ts`](../src/utils/env/browser.ts).

The names are kept rather than collapsed to one because **the console selects a script by name**. Deleting `build:development` breaks any branch whose `BUILD_ENV` is `development`, at deploy time, and the repository cannot see what that field holds.

> **A `package.json` script is part of the deploy surface.** Because the console selects one by variable name, adding a `build:*` script puts it one console field away from running against a deployed environment. A previous `build:preview` entry force-pushed the schema and re-seeded; it was deleted for that reason.

## Which Node version the deploy runs

**Unconfirmed, and not pinned by the repository.** [`.nvmrc`](../.nvmrc) and `engines.node` in [`package.json`](../package.json) both say Node 22, and CI reads `.nvmrc` — but [`amplify.yml`](../amplify.yml) has no Node step, so the deployed build uses whatever the **build image selected in the Amplify console** provides. Nothing in this repository records what that is.

It surfaces as a failure in the first `preBuild` command: `yarn install --frozen-lockfile` against a lockfile resolved under a different major is how a mismatch announces itself, at deploy time.

To settle it, read `node --version` from a deploy log, or the build-image setting in the console. To pin it, add `nvm use $(cat .nvmrc)` ahead of `yarn install` — Amplify's Amazon Linux images ship nvm — and verify on a real deploy. `amplify.yml` carries the same note where the command would go.

## The environment contract

Two separate things have to be true, and only the first used to be checked:

| Check                | Question                                                    |
| -------------------- | ----------------------------------------------------------- |
| `yarn check:env`     | Does `.env.example` document every variable the app needs?  |
| `yarn check:amplify` | Does `amplify.yml` carry every variable to the **runtime**? |

A variable set in the Amplify console reaches the build shell for free but **not** the runtime. That gap once left `S3_BUCKET_NAME` resolved from the console at build time while the running server silently fell back to a hardcoded default.

Both checks derive their variable list from the `envsafe` modules, so the list cannot drift. `amplify.yml` copies variables with `env | grep` lines, and the strictness of each line is enforced:

| The line covers         | It must be                          |
| ----------------------- | ----------------------------------- |
| a required variable     | strict — a no-match fails the build |
| only optional variables | tolerant (`\|\| true`)              |
| nothing in the contract | unconstrained                       |

`grep` exits 1 when nothing matches, and Amplify fails the build on any non-zero exit — so a pattern for a legitimately absent variable stops the deploy. Only the `S3_` line is tolerant, because both `S3_*` variables default in code.

> Every secret the app uses ends up in `.env.production`, which AWS documents as readable by anyone with access to the deployment artifacts. That is why the `AWS_COMMIT_ID` patterns match by exact name — a prefix match would sweep the build container's own IAM credentials into the same file.

### Amplify is not the only deployed runtime

The weekly report digest runs in a Lambda, deployed from [`infra/report-digest/`](../infra/report-digest/) by `sam deploy` rather than by Amplify. **It is a third place the environment has to be right, and neither check above looks at it** — `yarn check:env` reads `.env.example` and `yarn check:amplify` reads `amplify.yml`.

Both checks nonetheless stay correct for it, by construction rather than by luck: they derive their list from the two `envsafe` modules, and the Lambda **adds no variable to either**. It needs `DATABASE_URL` and `NEXT_PUBLIC_ENV`, plus an optional `REGION_AWS` — a subset of the app's contract, satisfied in a second runtime — and one variable of its own, `REPORT_DIGEST_RECIPIENT`, the single address the digest goes to (SCRUM-818). That one is validated by [`reportDigestRecipient.ts`](../src/server/reportDigestRecipient.ts) rather than by either `envsafe` module, and only the Lambda and `scripts/send-report-digest.ts` read it, so the app's contract — and therefore `.env.example` and `amplify.yml` — correctly does not carry it. `NEXT_PUBLIC_ENV` reaches it through [`deployEnv.ts`](../src/utils/env/deployEnv.ts), which validates that one variable exactly as `browserEnv` does, rather than through `browserEnv` and its four other required variables (SCRUM-739). **The case to watch is a new import, not a new variable**: anything that puts `browserEnv` or `serverEnv` on the handler's static import graph makes the Lambda require that module's whole group, and the stack does not supply it. The `lambda-bundle` check loads the built bundle with only the three required variables, so that fails CI rather than the first scheduled run.

|                     | Amplify                                                     | The digest Lambda                                                   |
| ------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------- |
| Gets variables from | the console, copied into `.env.production` by `amplify.yml` | CloudFormation parameters in the stack                              |
| AWS credentials     | `ACCESS_KEY_ID_AWS` and `SECRET_ACCESS_KEY_AWS`, as values  | **none** — an execution role scoped to `ses:SendTemplatedEmail`     |
| Checked by          | `yarn check:amplify`                                        | the `lambda-bundle` workflow, which loads the bundle with only them |

That the Lambda holds no AWS key is the reason SCRUM-626 chose it over a scheduled GitHub Actions workflow, which would have needed the production credential set as repository secrets.

## Checking what is live

`GET /api/version` reports the build identity of whatever is running, so "has this shipped?" is answerable without console access:

```bash
curl -s https://carpoolnu.com/api/version
{"commit":"0f1e2d3…","branch":"main","jobId":"42","environment":"production"}
```

`carpoolnu.com` is production, confirmed by whoever holds Amplify console access — not inferred from the `nucarpool.com` fixture in [`cspReport.test.ts`](../src/server/cspReport.test.ts), which is unrelated. There is currently no deployed staging environment to check.

`git branch --contains <sha>` resolves the commit locally; `jobId` finds the build in the console.

**Read this before completing an expand/contract migration.** Dropping a column or deleting a backfill script is irreversible, and the precondition is always "no running code touches it any more". Inferring that from row data does not work: zero rows is equally consistent with "not deployed" and with "deployed, and nobody has used the feature since". Check the commit instead.

The route is unauthenticated, which is safe because of what it returns rather than who asks — a commit SHA and branch from a public repository, a build number, and `NEXT_PUBLIC_ENV`, which ships in the client bundle anyway. A test pins the exact key set so it cannot grow a config field. It sends `Cache-Control: no-store`, because CloudFront sits in front of Amplify and a cached answer would report the previous build across exactly the boundary being checked.

Outside Amplify every field reads `unknown`.

## Turning Community on

The rollout order is §15.4 of the Community design spec, in the `nucarpool-community` repository. This page is authoritative for three things: what changing the flag takes, how step 5's soak is run, and a moderator step the spec does not have. [Turning Community off](#turning-community-off) is the rollback runbook for §15.5.

### The flag is compiled in

[`browser.ts`](../src/utils/env/browser.ts) reads `NEXT_PUBLIC_COMMUNITY_ENABLED` through a literal `process.env.NEXT_PUBLIC_COMMUNITY_ENABLED`, so `next build` replaces it with its value in the client bundle **and in the server bundle**. The running server never reads the variable. Both gates, the tRPC context in [`context.ts`](../src/server/router/context.ts) and the page guard in [`pageGuard.ts`](../src/utils/community/pageGuard.ts), test the compiled value.

So **changing the variable in the Amplify console does nothing by itself.** It takes effect when a build that read the new value is deployed, and Amplify does not start one because a variable changed. That holds in both directions: §15.4 step 7 and §15.5 tier 1 each mean _set the variable, then build and deploy_. No environment variable can make this faster on Amplify. A switch that acts within seconds would have to be read at request time, from the database for example.

**How long a build takes has not been measured.** It is estimated at 10–20 minutes. Measure it before launch with **Redeploy this version** on the live production job, which changes nothing, and record the time on SCRUM-781 and in place of this paragraph. The same run confirms the assumption the steps below rest on: that a redeploy runs the build phase again, under the console's current variables, rather than reusing the previous job's output. Its log should show `next build` running.

**Set the value in lowercase.** envsafe's `bool` accepts `true`, `t`, `1`, `false`, `f` and `0`, and fails the build on anything else, including `False`, `off` and `no`. Deleting the variable also turns Community off, because it defaults to `false`.

**The check is the page, not the console.** Fetch a Community URL signed out:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://<production host>/community
```

It answers `404` while the deployed build has the flag off, and `307` (to `/sign-in`) while it has it on. The page guard tests the flag before it reads a session, so no sign-in is needed. The host is the one in [Checking what is live](#checking-what-is-live). Pair it with `/api/version`, whose `jobId` should be the job you started.

### Turning it on (§15.4 step 7)

1. In the Amplify console, set `NEXT_PUBLIC_COMMUNITY_ENABLED` to `true` for the production branch.
2. Choose **Redeploy this version** on the live production job. Building the commit that is already deployed, rather than whatever `main` holds now, keeps the flag the only thing that changes.
3. When the job has deployed, run the check above and expect `307`. Then walk the feed, as [the soak](#the-pre-production-soak-154-step-5) says.

If the build fails, nothing changes for users: production keeps serving the flag-off build. Fix it as [If the build fails](#if-the-build-fails) describes.

### The pre-production soak (§15.4 step 5)

The spec says to deploy to staging with the flag on and soak. **No deployed staging environment exists** (see [Checking what is live](#checking-what-is-live)), so the soak is a flag-on production build of the release commit, **run locally against the PlanetScale staging branch**. SCRUM-782 decided this.

**What it adds to CI.** CI's `e2e-community` job builds and boots the flag-on app and drives the Community journeys, but against an empty, disposable MySQL. The soak is the only run against the schema as PlanetScale holds it after step 4's `db push`, the categories as provisioned there, and data at real volume.

**What it does not cover is Amplify.** The build is local, so Amplify's environment handling (`amplify.yml` copying variables into `.env.production`), its compute runtime and CloudFront first meet a flag-on build at step 7, in production. `yarn check:amplify` is the only check on the first of those. Check `/api/version` and walk the feed in production straight after step 7.

**It is a walk-through on real data, not a soak in time.** No traffic reaches a local build, so it cannot show how Community behaves under load or over days. It ends when the walk below finishes with no `[trpc-error]` line.

**Before you start:**

- Step 4 is done: the schema is pushed to the staging branch and its categories are provisioned.
- You have the staging branch's connection string. It is a credential, so keep it in your shell and never in a file the repository tracks.
- Staging holds production-derived personal data. The soak writes Community rows and admin audit rows into it. A moderator's Identify shows a real account's name and email, so **report only posts written by the accounts doing the soak.**
- Deploy Requests carry schema, not rows, so nothing the soak writes reaches production.

**Run it** from a checkout of the release commit:

```bash
export DATABASE_URL='<the staging branch connection string>'
export NEXT_PUBLIC_COMMUNITY_ENABLED=true
export NEXT_PUBLIC_ENV=staging
yarn build && yarn start
```

Exported variables win over `.env`, which still supplies everything else envsafe requires. `NEXT_PUBLIC_ENV=staging` is deliberate: it restricts email recipients, so no mail path the walk touches can reach a real student. Sign in as you do against `yarn dev`.

**Walk it** with at least two accounts, one of them `ADMIN` or `MANAGER` on staging:

1. Each account claims a handle. The moderator claims theirs from **Admin → Community**.
2. Post in every provisioned category. Reply, vote, save, and search for a word from a post.
3. Edit and delete a post and a reply. Check the feed, the saved list and the profile page after each.
4. Report the other soak account's post. As the moderator, identify the author and hide the post. Report a second post and dismiss that report.
5. Watch the terminal throughout. A `[trpc-error]` line whose `path` starts with `community.` is a failure. A `[community-rate-limit]` line is expected only where you hit a limit on purpose.

**Record it** as a comment on SCRUM-741 with the commit SHA, who walked it, and anything that failed. As with the ops scripts, a run is recorded in Jira and never in the repository.

### Every moderator claims a handle

**Every `ADMIN` and `MANAGER` claims a Community handle after the flag is on in production, and before Community is announced.** The moderator tier needs a handle as well as the permission. Until a staff member has claimed one, `community.moderation.*` refuses them with "Claim a community handle before moderating." No one has a handle at launch, because the tables are new. So if this step is skipped, the first report waits until a moderator finds the claim on their own. That includes a `SAFETY_CONCERN` report.

**It cannot be done any earlier.** While `NEXT_PUBLIC_COMMUNITY_ENABLED` is off, every Community procedure refuses, and the handle claim is one of them. Each moderator opens **Admin → Community**. The tab offers the claim where the queue would be and loads the queue once the claim succeeds (SCRUM-784).

To confirm that nobody was missed, run this read-only query. An empty result means every moderator can act on a report:

```sql
SELECT u.id, u.permission
FROM user u
LEFT JOIN community_profile p ON p.user_id = u.id
WHERE u.permission IN ('ADMIN', 'MANAGER') AND p.id IS NULL;
```

Anyone promoted to `ADMIN` or `MANAGER` later meets the same claim the first time they open that tab.

## Turning Community off

This is tier 1 of the spec's §15.5 rollback, and it is not instant. **Community stays live until a flag-off build is deployed**, which takes one full Amplify build ([The flag is compiled in](#the-flag-is-compiled-in)). Plan around that build time, not around how quickly the console accepts the change.

1. In the Amplify console, set `NEXT_PUBLIC_COMMUNITY_ENABLED` to `false` for the production branch, in lowercase.
2. Choose **Redeploy this version** on the live production job.
3. **While it builds, Community is still on.** The only thing that acts sooner is moderation. A moderator can hide reported content from **Admin → Community**. Content nobody has reported cannot be hidden until someone reports it.
4. When the job has deployed, run the check in [The flag is compiled in](#the-flag-is-compiled-in) and expect `404`.

Turning the flag off deletes nothing. Community tables, posts and reports stay as they are, and turning it back on is the same procedure with `true`.

### If the build fails

**The previous deployment stays live.** For a rollback, that means Community is still on. The failed job reaches no user.

Read the failed job's log before retrying. A rebuild of a commit that built before fails for a reason outside the code. Three are known:

- **The value.** A flag value envsafe does not accept, or a variable deleted or mistyped while editing the console, fails `next build` with a message that names the variable. Correct the console and redeploy.
- **The Node version.** A failure in `yarn install --frozen-lockfile`, the first `preBuild` command, is how a Node mismatch shows. See [Which Node version the deploy runs](#which-node-version-the-deploy-runs).
- **Memory.** An out-of-memory failure around the cache upload is a known risk. The header of [`amplify.yml`](../amplify.yml) gives AWS's remedy: drop `.next/cache/**/*` from `cache.paths` and set `NODE_OPTIONS` in the console. That edit to `amplify.yml` is a commit, so it reaches production in a build of `main`, not in a redeploy of the old commit.

**Pushing a revert of the release is not a way around a failed build.** Tier 2 ships through the same Amplify build, so an environmental failure fails it the same way. Revert when the problem is the code, and fix the build when the problem is the build.

## Watching Community after launch

The server writes two kinds of line that matter for Community. Neither one names a user.

- **`[trpc-error]`** is a server fault: one JSON line per INTERNAL_SERVER_ERROR, from [`errorLog.ts`](../src/server/router/errorLog.ts). Community faults are the ones whose `path` starts with `community.`.
- **`[community-rate-limit]`** is a refused budget claim: one JSON line per refused call, at warn level, from [`rateLimitLog.ts`](../src/server/router/community/rateLimitLog.ts). It carries `path`, `type`, `code` and `action`, and nothing else.

No other Community refusal writes a line. That includes `FORBIDDEN` and `NOT_FOUND`.

**Where to look.** Amplify Hosting sends server output to CloudWatch Logs, in the app's compute log group. Amplify's documentation names that group `/aws/amplify/<app-id>`, but nobody has confirmed it for this app. Nobody has confirmed its retention either, and no alarm exists on it. SCRUM-793 records the state of all three.

**Log lines are not anchored.** The runtime puts a timestamp and an invocation id in front of each line, so each query below matches on the prefix anywhere in the line.

Community server faults by procedure (CloudWatch Logs Insights):

```
filter @message like "[trpc-error]" and @message like '"path":"community.'
| parse @message /"path":"(?<path>[^"]+)"/
| stats count(*) as faults by path, bin(5m)
```

Rate-limit refusals by action:

```
filter @message like "[community-rate-limit]"
| parse @message /"path":"(?<path>[^"]+)".*"action":"(?<action>[A-Z_]+)"/
| stats count(*) as refusals by action, path, bin(15m)
```

For an alarm, a metric filter on the pattern `"[trpc-error]" "community."` counts Community faults. The pattern `"[community-rate-limit]"` counts refusals.

**A refusal count measures calls, not people.** The line carries no user id by design, so one client hammering a limit looks the same as many users who each reach it. The budget table can tell the two apart without naming anyone. Run the query read-only, on the reader role:

```sql
-- How many users drew on each budget in the last day, and the highest count
-- any one of them reached. Compare max_count with the limits in BUDGET_RULES
-- (src/server/community/budget/policy.ts).
SELECT action, COUNT(*) AS users, MAX(count) AS max_count
FROM community_action_budget
WHERE window_start >= NOW() - INTERVAL 1 DAY
GROUP BY action;
```

Suppose refusals for one action are high. If few users reached the limit, it is probably abuse. If many did, the limit may be set too tight, which is SCRUM-746.

Report volume, also read-only:

```sql
SELECT reason, status, COUNT(*) AS reports
FROM community_report
WHERE date_created >= NOW() - INTERVAL 1 DAY
GROUP BY reason, status;

-- Open safety reports waiting for a moderator. Nothing notifies anyone of these
-- yet (SCRUM-751). The admin tab's urgent count is the only other place they show.
SELECT COUNT(*) AS open_safety_reports
FROM community_report
WHERE reason = 'SAFETY_CONCERN' AND status = 'OPEN';
```

These queries return counts only. Do not widen them to select `message` or `content_snapshot`. Those columns hold text written by users, and a count is enough to answer the question.

## Two things that stay true

- **Nothing applies migration files to a shared database.** No step runs `prisma migrate deploy`; schema promotion is a PlanetScale Deploy Request. See [the database docs](../src/server/db/README.md#changing-the-schema).
- **Server-side tRPC calls resolve their origin from `NEXTAUTH_URL`**, falling back to `http://localhost:3000`. Nothing takes that path today because no tRPC query runs on the server, but **adding server-side prefetching makes it live** — confirm `NEXTAUTH_URL` is set in every deployed environment first. See [`getBaseUrl`](../src/utils/getBaseUrl.ts).

## Content Security Policy

[`next.config.js`](../next.config.js) sends security headers on every route, pinned by [`next.config.test.ts`](../next.config.test.ts). All enforce immediately except the CSP, which is deliberately **report-only** — it has never been exercised in a browser against the map, chat and picture upload, and enforcing it blind could break Mapbox's workers.

Violations post to `/api/csp-report`, which logs one line each, prefixed `[csp-report]`. `effectiveDirective` is the directive that would have blocked the load and `blockedUri` is what it would have blocked; together they say which line of the policy is too narrow.

**Enforcing it** means renaming the header from `Content-Security-Policy-Report-Only` to `Content-Security-Policy`. Exactly one test fails when you do, and updating it is part of the change. The bar is not zero reports — browser extensions generate violations the app cannot prevent. It is that, having exercised sign-in, the map, chat and a picture upload on a deployed environment:

- no violation whose `blockedUri` is a first-party path or an origin the app calls deliberately;
- no `worker-src` or `child-src` violation, which would mean the map is actually broken;
- everything remaining attributable to extensions (`chrome-extension:`, `moz-extension:`, `data:`).

Three caveats before relying on the reports:

- **`script-src` keeps `'unsafe-inline'` and `'unsafe-eval'`** — the Pages Router inlines its hydration payload and mapbox-gl evaluates style expressions. Enforcement therefore buys protection against unexpected _origins_, not against XSS. Closing that needs per-request nonces.
- The rate limit is 100 reports per minute **per server instance**, so a serverless deployment's real ceiling scales with concurrency. Drops are logged, so loss is never silent.
- Safari and Firefox only implement the deprecated `report-uri`, so `report-to` is effectively Chrome and Edge. The policy sends both.

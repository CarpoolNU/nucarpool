# `scripts/`

Operational scripts, run by hand against a real database.

Nothing in CI invokes the `.ts` scripts. One of them is scheduled, from outside this repository: see [Scheduling the report digest](#scheduling-the-report-digest).

> **Before running anything, confirm what `DATABASE_URL` points at.** None of these scripts print the connection string, so none of them will tell you that you are pointed at production. `provision-community-categories`, `reconcile-community-counters` and `purge-community-content` come closest: they print whether the host is local or PlanetScale, and even they cannot tell staging from production. Fourteen of them write, and one of those also **sends mail**.

```bash
npx ts-node scripts/<name>.ts            # every script: report only
npx ts-node scripts/<name>.ts --apply    # the ones that write
```

Node 22, per [`.nvmrc`](../.nvmrc). `ts-node` comes from `node_modules`, so run `yarn install` first.

**Why these are not `yarn` scripts.** Most are one-shot tools meant to be [retired](#retiring-a-script) once applied everywhere. A `package.json` entry each would recreate a mess this repository has had once — several entries pointing at long-deleted files — and the explicit `npx ts-node` keeps `--apply` visible at the call site rather than hidden behind an alias.

**Three scripts are exceptions to both opening sentences**, and they are worth reading before the tables below. `send-report-digest.ts` is **recurring rather than one-shot** — it is meant to run every Monday, for as long as the app exists — and it is the only script here that is in fact scheduled. `expire-carpool-pairings.ts` and `expire-message-contacts.ts` are recurring too, and enforce retention windows rather than repairing anything, but **nothing schedules either yet** — SCRUM-675 chose a Lambda and SCRUM-871 is blocked on AWS access, so dated tripwire tests hold the obligation in the meantime: see [Expiring retained records is not scheduled yet](#expiring-retained-records-is-not-scheduled-yet). `purge-community-content.ts` and `reconcile-community-counters.ts` are in the same position, with an earlier tripwire: see [Community retention is not scheduled yet](#community-retention-is-not-scheduled-yet). A Lambda defined in [`infra/report-digest/`](../infra/report-digest/) does the scheduling for the digest, and calls the same code rather than this file: see [Scheduling the report digest](#scheduling-the-report-digest).

## Scripts that write

All are **dry-run by default**. All but one update or delete one row at a time by primary key, so a partial run leaves a consistent database; the two `expire-*` sweeps are the exceptions and delete in a single statement, because their predicate selects on `ended_at` and no row can be rescued between the plan and the write — nothing updates a pairing's `ended_at` at all, and a contact's only ever moves forward — the re-check the others perform would have nothing to find. `purge-community-content` deletes one post or comment per transaction, a post's children with it, one report per guarded statement, and its budget rows by primary key in batches. Re-running any of them is a no-op. All but three refuse to proceed past a `--max` ceiling (default 500; 50 for `repair-wallclock-schedule-times` and 100 for `repair-dst-schedule-times`, each sized to its own population rather than to a shared number); `scrub-security-test-residue` has no ceiling because its population is a single hard-coded id rather than a predicate, `send-report-digest` has none because it writes one row for one week rather than a population of them, and `provision-community-categories` has none because its population is a hand-written list in the repository rather than a predicate over the database.

| Script                                                                       | What it changes                                                                                                  |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| [`backfill-request-status.ts`](./backfill-request-status.ts)                 | Sets `Request.status = ACCEPTED` for pairs who already share a `carpoolId`                                       |
| [`cleanup-orphan-locations.ts`](./cleanup-orphan-locations.ts)               | Deletes `Location` rows no `CarpoolSearch` points at                                                             |
| [`cleanup-orphan-conversations.ts`](./cleanup-orphan-conversations.ts)       | Deletes `conversation` rows whose request is gone, **and the `message` rows in them**                            |
| [`cleanup-self-requests.ts`](./cleanup-self-requests.ts)                     | Deletes `Request` rows whose two ends are the same user, and their thread                                        |
| [`expire-carpool-pairings.ts`](./expire-carpool-pairings.ts)                 | Deletes `carpool_pairing` rows more than 12 months past their `ended_at`                                         |
| [`expire-message-contacts.ts`](./expire-message-contacts.ts)                 | Deletes `message_contact` rows more than 12 months past their `ended_at`                                         |
| [`repair-seat-residue.ts`](./repair-seat-residue.ts)                         | Clamps out-of-range `seats_avail` into `[0, 6]`, deletes member-less `group` rows, and dissolves driverless ones |
| [`repair-wallclock-schedule-times.ts`](./repair-wallclock-schedule-times.ts) | Re-stores `start_time` / `end_time` held as a Boston wall clock, for co-ops that are running                     |
| [`repair-dst-schedule-times.ts`](./repair-dst-schedule-times.ts)             | Re-stores `start_time` / `end_time` provably converted under EDT, for co-ops that are running                    |
| [`scrub-security-test-residue.ts`](./scrub-security-test-residue.ts)         | Clears five user-authored text columns on **one hard-coded account**                                             |
| [`send-report-digest.ts`](./send-report-digest.ts)                           | **Sends the weekly admin report digest by email**, and records the delivery in `report_digest_delivery`          |
| [`provision-community-categories.ts`](./provision-community-categories.ts)   | Inserts or updates `community_category` rows to match `prisma/communityCategories.ts`. Never deletes             |
| [`reconcile-community-counters.ts`](./reconcile-community-counters.ts)       | Corrects drifted `community_post.vote_count` / `comment_count`. Reports orphaned Community rows, never deletes   |
| [`purge-community-content.ts`](./purge-community-content.ts)                 | **Hard-deletes** Community posts, comments and resolved reports past their windows, and expired budget rows      |

Things to know before using any of them:

- **Two of these destroy message content, and they are not the same decision.** `cleanup-orphan-conversations` deletes words two people typed to each other that nothing can read any more — irreversible, and the privacy-respecting answer rather than a tidy-up. `cleanup-self-requests` deletes a user's own opening message to themselves. **Both print the message count per candidate before deleting; read those numbers before `--apply`.**
- **`cleanup-orphan-conversations` also takes `--limit N` and `--older-than YYYY-MM-DD`**, so a population larger than the ceiling can be retired in tranches instead of by raising `--max`. It is the only script that logs every row it deletes before deleting it.
- **`repair-seat-residue` needs the read-path fix deployed first.** With `hasSeatAvailable` live, a negative row is already out of matching, which makes this data hygiene rather than the fix.
- **`repair-seat-residue` also dissolves driverless groups, and it never promotes anyone to `DRIVER`.** A dissolve clears `carpoolId` for every member and deletes the group row, touching nothing else — no seat, no role, no profile. Promotion is rejected rather than skipped: nothing enforced `Role.DRIVER` at group creation until relatively recently, so a group could be **born** driverless with no original driver to restore. The dry run prints every candidate group individually, plus the two numbers that matter — groups to delete, and `carpoolId` values to clear.
- **`repair-wallclock-schedule-times` repairs only one of two legacy schedule-time classes and must never be widened to the other.** It rewrites only schedules stored as an unconverted Boston wall clock — five hours from any sensible reading — and only for users whose co-op is running. The other class is rows converted under daylight saving, one hour early and, **by value, indistinguishable from correct winter rows** — `repair-dst-schedule-times` owns those and reaches them by a different route entirely, described below. Its `--max` defaults to **50**, not 500, so a run matching hundreds means the data or the classifier has changed. The repaired value comes from `toStoredScheduleTime` itself, so a repaired row is byte-identical to what its owner would store by retyping the same digits.
- **`repair-dst-schedule-times` selects on timestamps, not on the stored hour, and that is the whole idea.** A stored `13:00` is equally a correct 8:00 AM and an incorrect 9:00 AM, so no rule reading the value can justify a write. What it reads instead is `date_created` — `@default(now())` with **no `@updatedAt`**, so immutable — together with `date_modified`. The schedule must have been authored somewhere between the two, so when that **whole span** sits inside one daylight-saving window, every instant it could have been is EDT and the offset follows without guessing where in the span it fell. Rows whose span crosses a transition keep the original ambiguity and are left alone, as are bulk-loaded rows, rows from the wall-clock era, and anything last saved at or after SCRUM-373's merge (2026-09-08 14:20:43Z), the earliest the fixed path could have been live. **Only rows never edited since creation qualify** (`date_modified = date_created`, SCRUM-731): the pre-fix picker converted a fresh pick at that day's offset but an _edit_ at the existing value's epoch date, which is EST in every season, so an edited row may already be correct and its span cannot say which. The span proves the season, not the offset the browser applied, so both of a user's `location` rows must also sit in a US Eastern band. On production on 2026-11-19, after the canary, the rule without SCRUM-731's two narrowings selected 216 rows. 127 were edited and 4 were created after the merge, which leaves **85**. Of those, **83** are inside the scope SCRUM-725 authorised. The other 2 are `VIEWER` or `INACTIVE`, so record the decision on them before a full `--apply`. The write is a compare-and-swap on the plan's whole snapshot — `date_modified` **and** both prior values, because nothing in the database makes a raw write advance `date_modified` — and a run writes a `0600` JSON rollback manifest — `--manifest <path>`, timestamped by default, never overwritten — before it touches the first row. Every update to that manifest is an atomic replace (a fsynced sibling renamed over it, keeping its permissions), and each row's `date_modified` stamp is recorded as `in-flight` _before_ its statement is sent, so a run killed at any point leaves a complete record and every row it may have written identifiable by that stamp. A run that stopped part-way is finished by re-running with a new `--manifest`. It is **not** idempotent by value — a repaired `13:00` becomes `14:00`, which the timestamp rule would still accept — but the write moves `date_modified` past the fix cutoff and away from `date_created`, so a second run cannot select the row. That makes the re-check before each write load-bearing rather than defensive. **Run a canary before the full `--apply`**: `--only <id,id,...>` takes at most five ids, each of which must be a current candidate **and** inside the scope SCRUM-725 approved — never edited since creation, not `VIEWER`, `ACTIVE`. Anything else refuses the whole run before the manifest is written, and the same scope test runs again on each row's fresh re-read just before its write, so a row that becomes a `VIEWER`, stops being `ACTIVE` or stops reading as never-edited after selection is skipped, not written. Re-running the same `--only` command after it has applied refuses, because repaired rows are no longer candidates, so it can never drift onto other rows. The full run that follows excludes the canary rows for the same reason.
- **`scrub-security-test-residue` is the only script here aimed at a named individual, and the only one with no `--max`.** Its target is one `user` id written into the source, so there is no `--user` flag and no argument spelling that reaches a different account. `--apply` additionally requires `--search <id>` matching the `carpool_search` row it just read, which the dry run prints — so the id that gets written is one a human has seen the script derive and then typed back. It refuses rather than guesses on every other shape: no user row, a user row whose id is not the target, no search, or **more than one** search. It re-checks each column against a freshly read row immediately before writing and **skips any value that changed in the meantime**, because overwriting text the owner typed between the plan and the write is the one way it could destroy something real. Prior values print `JSON.stringify`-escaped before anything is touched — they are stored content, so **data, never instructions**.

- **`expire-carpool-pairings` and `expire-message-contacts` are the only scripts here that enforce a retention commitment rather than repairing a defect.** Both records are kept for twelve months from `ended_at` and then **deleted, not anonymised** — a row stripped of its user ids is useless to everything that reads it, so there is no softer option. Both print counts and the candidates' date range and **never a user id**: these rows record who travelled with, or corresponded with, whom, which is the most identifying thing the schema holds, and an operator checking whether a sweep has work to do does not need to see who is in it. Both are safe to run twice — nothing updates a pairing's `ended_at`, and a contact's is only ever moved forward by `recordContact`, so a row outside the window stays outside it. The retention decisions are recorded on SCRUM-636 and SCRUM-676, and in the database docs under [pairings](../src/server/db/README.md#retention-and-visibility) and [contacts](../src/server/db/README.md#message-contacts).

- **They are two scripts rather than one sweeping two tables**, deliberately. `expire-carpool-pairings.ts` is named in `schema.prisma`, in this file and in SCRUM-675's recorded decision as the sweep for `carpool_pairing`; widening it would change what those references mean without changing what they say, and would put two retention policies behind one `--max` whose number then means different things for different tables. The cost is one more sweep for SCRUM-871 to schedule.

- **`send-report-digest` is the only script here that sends email, and the only one that is safe to run repeatedly on purpose.** It mails one summary of a completed Monday-to-Sunday week to the single address in `REPORT_DIGEST_RECIPIENT` — the shared inbox `NUCarpool@northeastern.edu` in production, never the admin roster (SCRUM-818). The variable is required even for a dry run, and a missing or invalid value, or the production inbox from staging or development, stops the script before it connects. Re-running it is not merely a no-op by convention: the week is derived from the calendar rather than from when the script ran, and the delivery is claimed with a compare-and-swap on one row of `report_digest_delivery`, so running it twice, running two copies at once, or running it a day late all produce exactly one digest per week. A failed send leaves the week retryable rather than marked delivered. `--week YYYY-MM-DD` sends a week the job missed — any date inside the week wanted, which must be a real date in a week that has already ended — because each week is its own row and a skipped one is never folded into the next digest. A plain re-run after the following Monday covers a different week, so a failed week is resent only with `--week`; every failure message prints the exact flag and says whether resending is safe. **The dry run claims nothing and sends nothing**, so it is safe to point at production to see what would go out. It carries counts only: no reporter text, no conversation snapshot, and nothing identifying any user. `AdminReportDigestTemplate` must be published to SES first, with `python3 emailtemplate.py --apply`, or every send answers `TemplateDoesNotExist`.

- **`provision-community-categories` puts reference data where a Deploy Request cannot** (SCRUM-750, spec §15.3). Community categories are table rows, so the schema reaches staging and `main` without them and the composer has nothing to post into. The list lives in [`prisma/communityCategories.ts`](../prisma/communityCategories.ts), and [`prisma/seed.ts`](../prisma/seed.ts) inserts the same list locally, so the two cannot drift. Each listed entry is matched by `slug`: inserted if absent, and its `name`, `description`, `sortOrder` and `isActive` set to the list's values if they differ. A row the list does not name is **reported and never touched**, and nothing is ever deleted, because posts reference categories by id. **To retire a category, keep its entry and set `isActive: false`.** Deleting the entry does nothing to any database. Each update is a compare-and-swap on the whole row the plan read, so a row edited after the dry run printed is skipped rather than overwritten. After writing, the script re-reads the table and exits `1` if anything still differs.

- **It refuses any target it cannot identify**, and that is narrower than it sounds. `DATABASE_URL` must be a `mysql://` URL naming a database on a local host (the same allowlist `seedGuard.ts` uses) or on `*.psdb.cloud`. Anything else stops the run before the first query. **It cannot tell staging from `main`**, because every PlanetScale branch shares one regional host and the branch is a property of the credential. It also cannot tell the Docker MySQL from a `pscale connect` tunnel, which listens on 127.0.0.1 too. So read the `Target:` line of the dry run before `--apply`. **Running it against staging or `main` is a human-approved step** (spec §15.4: staging after the `db push`, `main` after the Deploy Request merges).

- **It is recurring rather than one-shot**, like `send-report-digest`, and is never retired: it is how the category list changes, for as long as the list is data. Who owns the list is recorded on [SCRUM-750](https://carpoolnu.atlassian.net/browse/SCRUM-750).

```bash
npx ts-node scripts/provision-community-categories.ts          # what would change
npx ts-node scripts/provision-community-categories.ts --apply  # make it so
```

- **`reconcile-community-counters` is how Community's advisory counters stay honest** (SCRUM-789, spec §9.3). `vote_count` and `comment_count` are denormalized for Top sorting and list rendering, and every write path moves them in the same transaction as the row that causes the move. But a manual edit, a floored decrement that refused, the retention purge, or a future path that forgets the rule can each leave one wrong, and **nothing else would notice**. The script recomputes both with `GROUP BY` and reports every post that disagrees. `vote_count` is every `community_post_vote` row. `comment_count` is every comment that is **neither deleted nor hidden** (SCRUM-806), because a moderator's hide lowers it. A recount that ignored `hidden_at` would call every post with a hidden comment drifted. `--apply` writes the true counts one post at a time. Each write is a compare-and-swap on both stored values **and** both true counts, recounted inside the statement, so a post that gains a vote or a comment after the dry run printed is skipped rather than overwritten. After writing, it recounts and exits `1` if any drift remains. More drifted posts than `--max` (default 500) refuses the run with exit `2`, because drift that wide is a bug to find before it is a column to overwrite.

- **It also sweeps for orphans, and only reports them.** Under `relationMode = "prisma"` MySQL enforces no foreign key, so a child row whose parent is gone is invisible to everything else. The sweep checks every relation the Community models declare. A unit test reads the generated client's datamodel and fails if a new relation is left out. It also checks an **OPEN** report whose post or comment is gone, which the retention rule forbids. A _resolved_ report on a purged target is not an orphan: a report outlives what it describes, which is what `content_snapshot` is for. It prints ids only, at most 20 per kind. **It never deletes an orphan**: whether one is debris or the evidence of a bug is a decision for a human, and a delete would destroy the evidence either way.

- **Run it after any retention purge, and on a schedule after that** (spec §9.3). Like `provision-community-categories`, it is recurring and never retired. **Nothing schedules it yet**: see [Community retention is not scheduled yet](#community-retention-is-not-scheduled-yet). It refuses a target it cannot identify by the same rule `provision-community-categories` uses, and prints a `Target:` line, so read that before `--apply`.

```bash
npx ts-node scripts/reconcile-community-counters.ts          # report drift and orphans
npx ts-node scripts/reconcile-community-counters.ts --apply  # correct the drift
```

- **`purge-community-content` is the only path that hard-deletes Community content** (SCRUM-790, SCRUM-869, spec §9.4 and §6.2.3). A post or comment removed more than the 90-day window ago is deleted for good, whether its author deleted it or a moderator or the auto-hide hid it. The window runs from whichever came first. Content a moderator's dismissal restored has no `hiddenAt`, so it is live content and never a candidate. A post goes **with every child row**, meaning all its comments (anyone's, live or not), votes and saves, in one transaction per post, children first. The child-table list is checked against the generated client's datamodel by a unit test, so a new relation to a post fails the suite until the purge deletes it. Nothing under an **open** report is deleted, and nothing under a report resolved within the window. For a post that includes reports on any of its comments, since they go with it. Eligibility is decided again inside each delete's transaction, after taking the report, comment and post locks in the order the write paths take them, so a report filed after the dry run printed holds the content back and the candidate is skipped.
- **It also enforces the 12-month report window.** A report resolved more than twelve months ago is deleted, `content_snapshot`, `message` and `review_note` with it, once its target is gone. While the target still exists, the row is kept with those three columns set to null, because `shouldAutoHide` reads a `DISMISSED` report as a moderator's veto and reads only its `status`. An **open** report is never touched, however old, and is listed as held. Content runs first, so a report whose target the same run purges is deleted rather than cleared. Each report is deleted or cleared by one statement whose `WHERE` repeats the rule, and clearing leaves `date_modified` at the resolution time.
- More posts, comments and reports than `--max` (default 500) refuses the whole run, budget rows included, with exit `2`. After deleting it plans again and exits `1` if anything eligible remains. It prints ids, dates and counts, never content.

- **The windows are decided**, on [SCRUM-748](https://carpoolnu.atlassian.net/browse/SCRUM-748). The owner and the reasoning are recorded in [the database README](../src/server/db/README.md#community-content-retention). The window is `RETENTION_DAYS` in the script, and the unit suite pins it with literal dates, so changing it is a reviewed edit that also updates the test. The same decision set 12 months for resolved reports, `REPORT_RETENTION_MONTHS`, pinned the same way.

- **It also clears `community_action_budget` rows whose window ended more than a day ago.** Without it the table gains a row per user, action and window for ever. Each action's window length comes from `BUDGET_RULES`, so a day-long bucket is kept a day longer than an hour-long one. It deletes by primary key in batches of 500, because a delete filtered on `action` and `window_start` alone cannot use the primary key and would lock every live bucket it scanned, stalling every rate-limited action until it finished.

- **Run `reconcile-community-counters` straight after it** (spec §9.3), for its orphan sweep. Like that script it is recurring and never retired, and **nothing schedules it yet**: see [Community retention is not scheduled yet](#community-retention-is-not-scheduled-yet). It refuses a target it cannot identify by the same rule, and prints a `Target:` line.

```bash
npx ts-node scripts/purge-community-content.ts          # list what would be deleted or cleared, and what is held and why
npx ts-node scripts/purge-community-content.ts --apply  # delete it
```

No backfill here exists as a Prisma migration on purpose: `prisma/migrations/` is never applied to PlanetScale, so a data migration would be dead text. See [the database docs](../src/server/db/README.md#changing-the-schema).

### Scheduling the report digest

**An EventBridge Scheduler schedule invokes a Lambda every Monday.** It is defined in [`infra/report-digest/`](../infra/report-digest/) — a SAM template plus a thin handler that calls the same `sendReportDigest` this script calls, so the window and the delivery claim exist in one place. SCRUM-626 chose a Lambda over a scheduled GitHub Actions workflow because the execution role needs no AWS credential at all and the only secret involved is the `DATABASE_URL` Amplify already holds; a workflow would have put the production credential set into repository secrets that every workflow could reach.

**Whether it is deployed is not a question this repository can answer.** The template is committed; a stack may or may not exist in AWS. [`infra/report-digest/README.md`](../infra/report-digest/README.md) has the deploy steps and the one-line check for whether the schedule is armed, and a run is recorded in the SCRUM-626 Jira comment — the same convention as every other script here.

Nothing about the Lambda replaces running it by hand, which stays the way to send a week that was missed and the only way to see what would go out:

```bash
npx ts-node scripts/send-report-digest.ts                   # what would go out
npx ts-node scripts/send-report-digest.ts --apply           # send last week
npx ts-node scripts/send-report-digest.ts --week 2026-09-28 # a week that was missed
```

`REPORT_DIGEST_SCHEDULE` in [`src/server/reportDigestWindow.ts`](../src/server/reportDigestWindow.ts) records the cadence in both spellings — `0 12 * * 1` as a crontab, and `cron(0 12 ? * MON *)` as the six-field expression Scheduler actually reads. Both are UTC, which is Monday 08:00 in Boston during daylight time and 07:00 during standard time. A UTC cron cannot hold a fixed Boston hour; both of those are Monday morning, which is what the requirement asks for. The template carries the second string and a test reads it back out of the file, so the two cannot drift.

**The trigger does not have to fire reliably**, because the window is derived and the delivery is claimed: a missed Monday is sent by naming the week, and a doubled one sends nothing twice. That property is what made the choice of trigger replaceable rather than load-bearing — and what lets the stack be deleted without touching a row.

### Expiring retained records is not scheduled yet

**Nothing invokes either `expire-*` sweep.** Unlike the digest above they have no Lambda, no schedule and no workflow — they are hand-run chores. There are **two** of them: `expire-carpool-pairings` for `carpool_pairing` (SCRUM-636) and `expire-message-contacts` for `message_contact` (SCRUM-676). Everything below applies to both.

**SCRUM-675 decided where they are going: the same place the digest went.** A scheduled Lambda beside [`infra/report-digest/`](../infra/report-digest/), reusing its packaging and its alarm shape, with the dry run behind a stack parameter so an armed schedule reports before it is ever trusted to delete. [SCRUM-871](https://carpoolnu.atlassian.net/browse/SCRUM-871) carries that work and is **blocked on AWS account access** — nobody working in this repository can deploy a CloudFormation stack, and the digest's own stack has never been applied to an account either. Committing a never-deployed template would have bought no enforcement and added an artifact nothing here can verify. **That ticket covers four sweeps, not one**: these two and the Community pair in [Community retention is not scheduled yet](#community-retention-is-not-scheduled-yet).

**A scheduled GitHub Actions workflow was rejected outright**, on the same grounds the digest rejected it: a production `DATABASE_URL` in repository secrets, reachable by every workflow in the repository, is a materially larger exposure than these sweeps' value justifies. See [why a Lambda rather than a GitHub Actions cron](../infra/report-digest/README.md#why-a-lambda-rather-than-a-github-actions-cron).

That leaves hand-run chores, and the reason it is tolerable is arithmetic: each record began accumulating the day its ticket shipped, and the window is twelve months, so **neither sweep has anything to find until late 2027**. A dry run before then reports zero, which is also the answer to "has this been run" — unlike the repair scripts, a zero here does not distinguish "already run" from "never run", because nothing has yet aged out either way.

```bash
npx ts-node scripts/expire-carpool-pairings.ts            # what would be deleted
npx ts-node scripts/expire-carpool-pairings.ts --apply    # delete it

npx ts-node scripts/expire-message-contacts.ts            # what would be deleted
npx ts-node scripts/expire-message-contacts.ts --apply    # delete it
```

**A hand-run chore is a process control, so one thing here is not.** [`expire-carpool-pairings.test.ts`](./expire-carpool-pairings.test.ts) and [`expire-message-contacts.test.ts`](./expire-message-contacts.test.ts) each carry a dated tripwire: from **2027-07-01** they fail, and the failure message is the handover — what is overdue, the three ways to resolve it, and the fact that moving the date is legitimate only if the reason is recorded on SCRUM-871. The date is **the same for both**, three months before the pairing record's first row can age out on 2027-10-14: the two sweeps wait on one piece of missing work, so splitting the deadlines would be two landmines for one job, and the earlier is the one that matters. They are deliberate landmines, chosen over a warning nobody reads and a calendar reminder that lives where a reader of this directory cannot find it. **Deleting them without scheduling the sweeps removes the only thing in this repository that enforces the retention windows.**

**A filter on read would not substitute for either sweep.** The decisions on SCRUM-636 and SCRUM-676 are that expired rows are gone, not hidden, so no reader may be written that treats old rows as absent and leaves them in the table.

### Community retention is not scheduled yet

**Nothing invokes `purge-community-content` or `reconcile-community-counters`.** Spec §9.4 says removed Community content is hard-deleted after its window, and §9.3 says the reconciliation runs after every purge and on a schedule. The windows are decided on SCRUM-748: 90 days for removed content, 12 months for resolved reports. The trigger is not built (SCRUM-849).

**They go where the `expire-*` sweeps go**: the scheduled Lambda SCRUM-675 chose, with the reconciliation run straight after the purge. [SCRUM-871](https://carpoolnu.atlassian.net/browse/SCRUM-871) carries that work for all four sweeps, and is blocked on the same AWS access. A scheduled GitHub Actions workflow is rejected for the same reason as above.

**Until then, run both by hand, in this order, and record each run on SCRUM-871:**

```bash
npx ts-node scripts/purge-community-content.ts                # what would be deleted or cleared
npx ts-node scripts/purge-community-content.ts --apply        # delete it
npx ts-node scripts/reconcile-community-counters.ts           # drift and orphans
npx ts-node scripts/reconcile-community-counters.ts --apply   # correct drift
```

Before launch a dry run of the purge finds nothing, because the flag is off and no Community row exists. After launch `community_action_budget` rows are the first work it finds: they accumulate from the first rate-limited action, and expire a day after their window, long before any content is 90 days old.

**[`purge-community-content.test.ts`](./purge-community-content.test.ts) carries a dated tripwire for both scripts**: from **2027-03-01** it fails, and the failure message is the handover. That is earlier than the `expire-*` date because the window is shorter, and no launch date is recorded. It is set against the earliest launch possible: the flag was off in production on 2026-12-18, when the date was chosen, and content removed that day passes the 90-day window on 2027-03-18. A unit test ties the deadline to `RETENTION_DAYS`, so shortening the window fails until the date moves with it. **If Community has not launched by then, moving the date is the right answer.** The new date is the launch date plus 90 days, minus two weeks, and the reason is recorded on SCRUM-871. Deleting the tripwire without scheduling the purge removes the only thing in this repository that enforces the Community retention window.

## Read-only scripts

These write nothing to any database. Pointing them at production is safe, and several are only meaningful there — a local database holds too little data to say anything.

| Script                                                             | What it reports                                                                                   |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| [`check-self-requests.ts`](./check-self-requests.ts)               | `Request` rows whose two ends are the same user                                                   |
| [`check-driverless-groups.ts`](./check-driverless-groups.ts)       | `CarpoolGroup` rows with no `DRIVER` member                                                       |
| [`check-profile-coordinates.ts`](./check-profile-coordinates.ts)   | Searches unmatchable via `(0, 0)` coordinates, or reversed co-op dates or implausible co-op years |
| [`check-seat-counts.ts`](./check-seat-counts.ts)                   | `CarpoolSearch` rows with `seats_avail` outside `[0, 6]`                                          |
| [`measure-candidate-rows.ts`](./measure-candidate-rows.ts)         | Rows read by the explore page's candidate query                                                   |
| [`measure-requests-payload.ts`](./measure-requests-payload.ts)     | Rows and payload bytes for `user.requests.me`                                                     |
| [`measure-unread-count.ts`](./measure-unread-count.ts)             | Query plan, generated SQL and timings for the unread badge                                        |
| [`capture-analytics-baseline.ts`](./capture-analytics-baseline.ts) | One day's aggregate analytics baseline, written to a local file outside the repository            |

The `check-*` scripts exit `0` when clean and `1` when not, so they can gate a follow-up.

`check-profile-coordinates` draws one distinction inside "clean": it reports every finding but exits on the **actionable** ones only, so a database whose only findings are `(0, 0)` rows belonging to users who never finished onboarding exits `0` — those rows are unfinished sign-ups that were never in matching. A reversed co-op range or an implausible co-op year is actionable regardless of onboarding state — except on a VIEWER's search, which is not a finding at all.

**Against production it exits `1` by design, and its actionable count is a baseline rather than a backlog.** Measured 2026-10-27, unchanged since 2026-09-09: **645 reported, 66 actionable** — 47 reversed co-op ranges, 20 implausible co-op years, 1 row in both. Those 66 are retained under "ask, do not guess": only the affected user knows which of their two dates is the wrong one, so `planCoopRangeNotice` asks on profile load and nothing rewrites the row. **Read a run against 66, not against 0.** Above it means the boundary validation in `user.edit` has regressed and new rows are arriving; below it means affected users are re-saving. The other 579 reported rows are abandoned sign-ups and never actionable.

Retaining them costs the match pool almost nothing, which is the part worth knowing before reopening the question. `coopHasNotEnded` keeps an ended co-op out of the candidate query, and 64 of the 66 have an `end_date` already past — including **every one of the 47 reversed ranges** and all three ACTIVE drivers. The 2 still in the pool hold implausible _future_ years, which the liveness rule admits precisely because the date is absurd. So this is a hygiene figure to watch, not live supply being lost, and a bulk date swap would rewrite 47 rows of inferred intent while changing what anyone can match by nothing at all. SCRUM-644 records the decision and the measurement behind it.

**None of them has an `--apply`, and that is a decision.** For `check-profile-coordinates` there is no single correct repair, and only the affected user knows which they want. For the other three the repair exists in a sibling — `repair-seat-residue.ts` for both `check-seat-counts` and `check-driverless-groups`, and `cleanup-self-requests.ts` for `check-self-requests`. Keeping `check-*` uniformly read-only is what makes every one of them safe to point at production.

`measure-unread-count.ts` is the odd one out: its useful output is the `EXPLAIN` plan, not its timings. Access types describe the shape of the work rather than its current size, so the plan is worth reading against a local database while the timings are not. For production numbers, PlanetScale Insights is the authority and needs no script.

### Capturing the analytics baseline

[`capture-analytics-baseline.ts`](./capture-analytics-baseline.ts) records the pre-campaign "before" (SCRUM-824): the state metrics that exist only as "now" — searches switched on and live by role, users in a carpool by role, two-way conversations, last-seen buckets, onboarded users — plus daily and Monday-week series of signups, surviving requests and surviving mixed-role groups. A day nobody captured is lost, because the rows behind those numbers change or vanish, so it is meant to run **every day** from now until launch and at least 14 days before it.

```bash
npx ts-node scripts/capture-analytics-baseline.ts --out-dir <private-dir>            # 28-day lookback
npx ts-node scripts/capture-analytics-baseline.ts --out-dir <private-dir> --days 14
```

- **It writes nothing to any database.** It reads `user`, `session`, `carpool_search`, `group`, `request`, `conversation` and `message` through `count`, `findMany`, `groupBy` and parameterised `SELECT`s, in one read transaction so the numbers in a file agree with each other. It never reads the past-pairing or message-contact tables, not even to count them (SCRUM-636). [`capture-analytics-baseline.static.test.ts`](./capture-analytics-baseline.static.test.ts) fails the suite on any write method, raw execute, write statement or mention of either table in the script or in [`src/server/analytics/`](../src/server/analytics/).
- **Its only write is one local file**, `<out-dir>/analytics-baseline-<YYYY-MM-DD>.json`, named for the Boston date, mode 0600, in a directory created 0700. **`--out-dir` must be outside every git working tree** — the script refuses one inside a repository, so a capture cannot be committed by accident. Keep the files in the team's private location for campaign data. They hold production aggregates, never in this repository and never attached to a ticket.
- **Aggregates only.** Counts, Boston dates, version numbers and fixed labels, and the file is validated before it is written: a stray id, email or free-text string anywhere fails the run instead of reaching disk. The metadata names the target as `local`, `planetscale` or `other`, never the URL or host. As with `provision-community-categories`, `local` includes a `pscale connect` tunnel and `planetscale` cannot tell staging from production — say which you ran against when recording the run.
- **Idempotent.** A second run on the same Boston date queries nothing, leaves the file byte-identical and prints `already captured at <capturedAt>`, exit 0. An existing file that does not parse or validate is reported and **never overwritten** (exit 1) — move it aside by hand after looking at it. The file is created with an atomic no-clobber link, so two racing runs cannot both write.
- **Gaps are reported every run.** Every Boston date between the first capture in `--out-dir` and today with no valid file is printed and recorded in the new file's `missingCollectionDates`. A missed day cannot be recovered afterwards; the gap list is how a missed run gets noticed.
- **What the numbers mean** is defined once in [`definitions.ts`](../src/server/analytics/definitions.ts), versioned by `DEFINITIONS_VERSION`, and days and weeks come from [`easternCalendar.ts`](../src/server/analytics/easternCalendar.ts), which the report digest shares. The queries themselves live in [`aggregates.ts`](../src/server/analytics/aggregates.ts) (SCRUM-829), shared with the admin dashboard's campaign series and export, so the dashboard and the daily file run the same reads; the file's shape and `SCHEMA_VERSION` are unchanged, so earlier captures still validate. Staff (ADMIN, MANAGER) are excluded everywhere and `staffExcludedCount` says how many. The request and group series are **lower bounds**: a decline, withdrawal or dissolution deletes the row, so a past day can read lower in a later file. Today is partial and is in no series.

**Run it at a fixed Boston hour.** The file is named for the Boston date of the run, so a run just after midnight and one just before it are a day apart. Pick an hour well clear of midnight — morning, say — and keep it, so consecutive files are about 24 hours apart. A UTC cron cannot hold a fixed Boston hour across DST (see [Scheduling the report digest](#scheduling-the-report-digest)); schedule it in `America/New_York` (for example `CRON_TZ=America/New_York` in a crontab that supports it), or run it by hand at the same local time. Nothing in this repository schedules it.

**Record every run as a Jira comment on SCRUM-825**, the campaign-ops ticket: the date, the target (`staging` or `production`, which the file cannot tell you), the printed summary line counts, any missing dates, and who ran it. Never paste the file itself.

## Not operational scripts

| File                                                         | What it is                                                                                         |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| [`check-env-contract.js`](./check-env-contract.js)           | CI: `yarn check:env` and `yarn check:amplify`, and the source of the placeholder build environment |
| [`check-page-routes.js`](./check-page-routes.js)             | CI: `yarn check:routes` and the `build` job's manifest assertion                                   |
| [`check-dependabot-alerts.js`](./check-dependabot-alerts.js) | CI: the weekly `dependabot-alerts.yml` run. Reads the Security tab. **No database.**               |
| [`measure-layout.ts`](./measure-layout.ts)                   | Serves a layout fixture for measuring in a real browser. **No database.**                          |
| [`lib/parseArgs.ts`](./lib/parseArgs.ts)                     | The `--apply` / `--dry-run` / `--max` parser seven of the writing scripts share. **No database.**  |
| [`emailtemplate.py`](./emailtemplate.py)                     | **Mutates AWS.** Creates and updates the SES templates the app sends. Dry-run by default           |

`check-dependabot-alerts.js` reports open Dependabot alerts that have been open long enough that no automated fix is coming. Dependabot raises a pull request for an advisory it can fix by editing `package.json`; it raises nothing for one whose only fix is a `yarn.lock` refresh of a transitive package, because npm security updates only ever propose direct dependencies. No `.github/dependabot.yml` option changes that, and nothing else here refreshes transitive lockfile entries — so three `brace-expansion` alerts sat open for 25 days and were found by an unrelated audit rather than by any process (SCRUM-696, SCRUM-698).

```bash
node scripts/check-dependabot-alerts.js                    # the live alert list
node scripts/check-dependabot-alerts.js --max-age-days 30  # a different threshold
node scripts/check-dependabot-alerts.js --alerts list.json # a list fetched elsewhere
```

It reads the alert list through `gh api`, so a local run needs a `gh auth login` carrying the `security_events` scope. Like the other `check-*` scripts it exits `0` clean and `1` on findings; `2` means it could not run at all, which is reported separately because **"could not look" must never read as "nothing to see"**.

Three decisions are worth knowing about. The fourteen-day threshold is derived rather than chosen: Dependabot's npm schedule is weekly and `cooldown.default-days` is 7, so an alert that will be fixed automatically is fixed inside about ten days. `RETAINED` in the script is how an alert stays open on purpose — SCRUM-671's `postcss` advisory, reachable only through `next`'s own nested copy, is the precedent — and each entry carries a `reviewBy` date past which the alert goes back to being a finding, so a decision made once cannot quietly become permanent. And the script does not fix anything, because the three repairs a stuck alert can need (a lockfile refresh, a scoped `resolutions` entry, a deliberate retention) are not distinguishable without reading the advisory.

**[`dependabot-alerts.yml`](../.github/workflows/dependabot-alerts.yml) is the only workflow here that runs on a schedule and gates nothing, and the two rejections recorded above do not apply to it.** ([`codeql.yml`](../.github/workflows/codeql.yml) carries a weekly `cron` as well, but it gates pull requests too; the schedule there is a re-scan with updated query packs.) Both the digest and the `expire-*` sweeps rejected a workflow because running them needs a production `DATABASE_URL` in repository secrets, reachable by every workflow in the repository. This one touches no database and needs no secret at all: the automatic `GITHUB_TOKEN` with `security-events: read` and `issues: write` is the whole credential, it is scoped in the file, and it cannot write to the repository. The objection was to the credential, not to the cron.

The workflow runs Mondays after Dependabot's own run, is dispatchable by hand with a threshold override, and keeps **one** tracking issue — found by its `stuck-dependabot-alert` label, body replaced on each run, closed again when the list clears — so a weekly schedule does not leave a year of duplicates behind. The job also goes red, because a single reused issue carries no history and the Actions tab does.

`measure-layout.ts` is the exception to this directory's opening sentence: it touches no database, connects to no environment, and has no `--apply` because it writes nothing anywhere. It compiles `src/styles/globals.css` and serves it with a fixture over HTTP on an OS-assigned loopback port, so a browser can measure boxes that jsdom reports as zero. [`docs/testing.md`](../docs/testing.md#measuring-layout-in-a-real-browser) covers what it proves and does not. It is not in CI and nothing schedules it.

```bash
npx ts-node scripts/measure-layout.ts                            # list fixtures
npx ts-node scripts/measure-layout.ts group-member-card-trigger  # serve one
```

`emailtemplate.py` is the only Python script here and the only one that writes to something other than a database. Its dependencies are in [`requirements.txt`](./requirements.txt) — declared nowhere before, so it failed with an `ImportError` on a machine that happened not to have `boto3`.

```bash
python3 -m pip install -r scripts/requirements.txt
python3 scripts/emailtemplate.py                 # dry run: diffs live vs local
python3 scripts/emailtemplate.py --apply         # publish
```

It follows the same shape as the database scripts: **dry-run by default, `--apply` to write, no `--force`.** It used to publish immediately on invocation, overwriting every live template with no confirmation and printing neither the account nor the region — so nothing distinguished a staging run from a production one. It now prints the account, the identity and the region before anything is written, and the dry run shows a per-part diff against what SES currently holds.

Its links default to `https://www.carpoolnu.com`. Publishing into a non-production account wants `--base-url` (or `EMAIL_TEMPLATE_BASE_URL`), or the templates will send that account's recipients to production.

There is still no Python test setup in this repository, so nothing covers its AWS calls, its diffing or its argument parsing. [`emailtemplate.test.ts`](./emailtemplate.test.ts) covers the part that is checkable without one: it reads the file as **text** and asserts that each staff template renders exactly the `TemplateData` keys the app sends it. That mismatch is otherwise silent — SES substitutes an empty string for a placeholder nobody supplied, so the mail arrives looking plausible with a number missing from the middle of it, and no two files in the repository disagree.

`*.test.ts` files next to each script cover argument parsing and the pure planning half, and run in `yarn test`. **A passing suite says nothing about what a script would do to a real database.**

## Worktree scripts

These three touch git and the filesystem, never a database, and none of them is dry-run — they are shell rather than `ts-node` because they run before `node_modules` necessarily exists. The [README](../README.md#working-in-a-worktree) has the workflow they belong to.

| Script                                 | What it does                                                                      |
| -------------------------------------- | --------------------------------------------------------------------------------- |
| [`wt-bootstrap.sh`](./wt-bootstrap.sh) | Prepares a worktree: dependencies, the generated Prisma client, husky hooks       |
| [`wt-recycle.sh`](./wt-recycle.sh)     | Points a reusable slot (`scrum`, `infra`) at a new branch, keeping its warm state |
| [`wt-cleanup.sh`](./wt-cleanup.sh)     | Retires a task-specific worktree and deletes its local branch                     |
| [`wt-state.sh`](./wt-state.sh)         | Sourced, not run. The generated-state fingerprints the other two share            |

```bash
./scripts/wt-bootstrap.sh                          # from inside the new worktree
./scripts/wt-recycle.sh scrum <next-branch-name>   # from the primary checkout
./scripts/wt-cleanup.sh <task-name>                # from the primary checkout
```

**All three refuse rather than guess, and none of them can be overridden.** There is no `--yes`, no `--force`, and no environment variable that skips a check — an escape hatch of that kind gets set once, in a wrapper, by someone in a hurry, and is then permanent and invisible. `seedGuard.ts` lost its `SEED_ALLOW_REMOTE` for the same reason. Every git mutation is the plain non-force command, so git's own refusals are the last line of defence: none of them runs `git branch -D`, `git worktree remove --force`, `git reset --hard`, `git clean` or a force push, and none touches a remote branch or the shared stash.

`wt-recycle.sh` is the one that deletes a branch, so its ordering is the thing to preserve on any edit: it validates, fetches, re-validates against the fresh refs, and then **switches to the new branch before deleting the old one**. If the switch fails nothing has changed; if the delete fails the slot is recycled and the old branch is still there. Neither outcome can make a reachable commit unreachable. The human gate is `git worktree lock` — a locked slot is refused, so recycling takes a deliberate `git worktree unlock` first.

`wt-state.sh` exists because `node_modules` and `node_modules/.prisma/client` are generated from sources that change under them and neither records what it was built from. It stamps each with a `git hash-object --no-filters` fingerprint of its source, inside the ignored directory itself, so freshness is a fact about the artefact rather than a guess from the primary checkout.

`wt-recycle.test.ts` and `wt-state.test.ts` run in `yarn test` and drive the real scripts against disposable git repositories under `os.tmpdir()`, with `yarn` shadowed by a fake that records its arguments. **No test here runs against this repository or any remote.**

`wt-pipelines.test.ts` runs nothing at all. It reads every `wt-*.sh` and asserts one property of the source: **no pipeline consumer leaves before its input is exhausted** — no `| head`, no `grep -q`/`-m`, no `awk` program containing `exit`. A consumer that leaves early makes its producer take SIGPIPE, and under the `set -euo pipefail` these scripts run with, that is the pipeline's exit status: 141, aborting the script at that line with a number that says nothing about worktrees. It is static because the defect is a race that needs the producer still writing at the instant the consumer goes — it can pass every local run and still fail on CI. Being a builtin does not exempt `printf`, and the file list is globbed, so a fifth worktree script is covered the day it lands.

## Has a script been applied to staging or production?

There are two different questions, and only one is answerable from a database:

- **"Has it been run?"** — not reliably knowable in retrospect unless someone recorded it.
- **"Does it still have work to do?"** — checkable right now, and the question that actually matters before dropping a column or closing a ticket.

**A zero outstanding count means "nothing left to do," not "it was run."** A script that never had candidates and a script applied successfully look identical from the outside. Don't infer "already applied" from a clean result — check with the script itself.

To check the current state of any script in the table above:

1. Run it read-only — that is the default, so just omit `--apply` — against the target environment. That gives you the live count, not a stale figure. There is no `--force` on any of them: each rejects an unrecognised flag, and every `.ts` writer has a test asserting that `--force` in particular throws.
2. For the four `check-*` scripts, the sibling repair script's dry run reports the same population from the other side — cross-checking is free.
3. A few scripts have counts that are **retained by decision, not pending**: `cleanup-orphan-conversations`'s orphan backlog on production is intentionally kept (see [Conversation ownership](../src/server/db/README.md#conversation-ownership)) — a rising count there means the fix that stops new orphans regressed, not that a backlog needs clearing. `check-profile-coordinates`'s 66 actionable rows are the same category and have a published baseline; compare a run against it rather than against zero.
4. `repair-wallclock-schedule-times` and `repair-dst-schedule-times` both have candidate counts that depend on the day they run, because their scope is "co-op running now" — a stale count from last month tells you nothing about today's population. `repair-dst-schedule-times` falls additionally and permanently over time: its selection window closed when the fix merged, so every co-op that ends removes rows from it and none are ever added. A run reporting fewer candidates than the last one is the expected direction, not evidence that something went missing.
5. `provision-community-categories` has work to do exactly when its dry run prints anything other than `Nothing to do: every listed category matches the database.` The summary line counts what is `to create` and `to update`. An `unmanaged` row is never work: it is a category the list does not name, left alone by design. An **active** unmanaged row is still offered to the composer, though, so it deserves a decision. Unlike the repair scripts, this count does not fall to zero and stay there. Any edit to `prisma/communityCategories.ts` creates work in every environment again, until each is re-run.
6. `reconcile-community-counters` has counter work to do exactly when its summary line reports a non-zero `with counter drift`. A dry run with no drift and no orphan prints `Nothing to do: every counter matches and no orphan was found.` Orphans are never work for `--apply`, which only reports them. A non-zero orphan count is a finding to investigate, and it stays non-zero on every run until someone resolves it by hand. Like `provision-community-categories`, a zero here does not stay zero: any later drift creates work again, which is why the spec asks for it to run on a schedule.
7. `purge-community-content` has work to do exactly when its summary line reports a non-zero count of posts or comments `to delete`, of reports `to delete` or `to clear`, or of `expired budget row(s)`. A dry run with none prints `Nothing to do: no content or report is past its window and no budget row has expired.` A `held` item is never work. Held content is kept because of a report, and becomes work by itself once the report is resolved and the window has passed. A held report is open, and becomes work twelve months after a moderator resolves it. A cleared report on live content is not listed at all: it is kept by design, and becomes work only once its target is purged. The count grows back every day, because content and reports keep ageing past their windows, which is why it needs a schedule.

**When you apply one of these against a shared environment, record it** — a line in the PR description or a Jira comment naming the environment, the date, what happened (`applied, N rows` / `dry run, 0 candidates`), and who ran it. That is enough to answer "has this run" later without a maintained table here that goes stale the moment nobody updates it.

## Retiring a script

A one-shot script should not live here forever. Retire it when **all** of these hold:

1. Its dry run reports zero candidates in every shared environment.
2. The code path that made the bad data possible is fixed and deployed, so the population cannot grow again.
3. Any fallback existing only to tolerate un-migrated rows is removed, or is being removed in the same change.

Then delete the script, its test, and any table row referencing it, and say in the commit message which environments were verified and when.

**Verify point 1 for real before deleting** — a script whose dry run has reported candidates in every environment the whole time is not ready, however long it has been sitting there. `backfill-group-preferences.ts` held up its own retirement for weeks this way: its stored values turned out to be plain text rather than the encoded format anyone expected, so an early attempt to drop the column would have destroyed real user notes. Trust what the dry run says today, never how long it's been since the backfill presumably ran.

Read-only `check-*` and `measure-*` scripts are cheaper to keep than to re-derive. Retire those only when the thing they measure is gone.

## See also

- [Database layer](../src/server/db/README.md) — schema, migrations, and why backfills are scripts rather than migrations
- [README](../README.md) — setup, environment variables, dangerous commands

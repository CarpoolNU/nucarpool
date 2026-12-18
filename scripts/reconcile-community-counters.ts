/**
 * Detect and correct drift in Community's denormalized counters, and sweep
 * for orphaned rows (SCRUM-789, spec §9.3 and §6).
 *
 * `community_post.vote_count` and `comment_count` are **advisory** (spec
 * §9.1): the true value is always a `COUNT(*)`. Every write path moves them in
 * the same transaction as the row that justifies the move, so they should
 * never drift — but a manual edit, a floored decrement that refused, the
 * retention purge, or a future code path that forgets the rule can all leave
 * one wrong, and nothing else would notice. This script is what notices.
 *
 * What it does:
 *
 *   - **Recomputes both counters with `GROUP BY`** and reports every post whose
 *     stored value differs. The definitions are the ones the write paths keep:
 *       - `vote_count` is every `community_post_vote` row for the post;
 *       - `comment_count` is every `community_comment` row for the post that is
 *         **neither deleted nor hidden** (SCRUM-806). A hide lowers it and a
 *         restore raises it, so a count of `deleted_at IS NULL` alone would
 *         call every post with a hidden comment drifted, and `--apply` would
 *         put the hidden comments back into the count.
 *   - **Sweeps for orphans**: a child row whose parent is gone. Under
 *     `relationMode = "prisma"` MySQL enforces no foreign key at all (spec
 *     §6.1), so this is the only thing that can find one. Every relation the
 *     Community models declare is checked — see {@link ORPHAN_CHECKS} — plus an
 *     OPEN report whose target is gone, which §9.4's retention rule says
 *     cannot happen. A report on a target purged *after* the report was
 *     resolved is not an orphan: the report outlives what it describes by
 *     design, and that is what `content_snapshot` is for.
 *
 * Orphans are **reported, never deleted**. Whether one is debris to clear or
 * evidence of a bug to find first is a human's call, and a delete here would
 * destroy the evidence either way.
 *
 * Safety, because this writes to shared databases:
 *
 *   - **Dry run by default.** Nothing is written without `--apply`.
 *   - **It refuses a target it cannot identify**, by the same rule
 *     `provision-community-categories.ts` uses, and prints the identified
 *     target before anything else. The connection string never prints.
 *   - **`--max` ceiling** (default 500) on the number of posts it would
 *     correct. Above it, the run refuses rather than writing. A drift that wide
 *     means something is systematically wrong, which deserves a look before a
 *     bulk overwrite.
 *   - **Each correction is a compare-and-swap** on one post: the stored values
 *     the plan read **and** the true counts the plan computed must both still
 *     hold when the row is written. A vote or comment that lands between the
 *     plan and the write moves one of them, and that post is skipped rather
 *     than overwritten. The next run picks it up.
 *   - **Re-running it is a no-op.** After writing, the script recomputes and
 *     exits non-zero if any drift remains.
 *
 * Usage:
 *   npx ts-node scripts/reconcile-community-counters.ts                # report only
 *   npx ts-node scripts/reconcile-community-counters.ts --apply        # correct drift
 *   npx ts-node scripts/reconcile-community-counters.ts --apply --max 2000
 *
 * Run it after any retention purge, and on a schedule thereafter (spec §9.3).
 * Nothing schedules it yet: SCRUM-871 carries the Lambda, and the purge's
 * dated tripwire in `purge-community-content.test.ts` holds both scripts'
 * obligation until then.
 */

import { Prisma, PrismaClient } from "@prisma/client";
import { createParseArgs, type Options } from "./lib/parseArgs";
import {
  describeUnidentifiedTarget,
  identifyTarget,
} from "./provision-community-categories";

export type { Options };

/** The `--max` default: the most posts one `--apply` will correct. */
export const DEFAULT_MAX = 500;

export const parseArgs = createParseArgs(DEFAULT_MAX);

/** One post's stored counters beside the true counts. */
export type PostCounters = {
  id: string;
  storedVotes: number;
  storedComments: number;
  actualVotes: number;
  actualComments: number;
};

/** A post whose stored counters disagree with the true counts. */
export type CounterDrift = PostCounters & {
  changed: ("voteCount" | "commentCount")[];
};

/**
 * The posts `--apply` would correct.
 *
 * Pure, so every branch is testable without a database. A post whose two
 * counters both match is not drift and does not appear.
 */
export const planCounters = (
  posts: readonly PostCounters[],
): CounterDrift[] => {
  const drift: CounterDrift[] = [];
  for (const post of posts) {
    const changed: CounterDrift["changed"] = [];
    if (post.storedVotes !== post.actualVotes) {
      changed.push("voteCount");
    }
    if (post.storedComments !== post.actualComments) {
      changed.push("commentCount");
    }
    if (changed.length > 0) {
      drift.push({ ...post, changed });
    }
  }
  return drift;
};

/**
 * One relation to check for a missing parent.
 *
 * Every identifier is a constant written here, never input, which is what
 * makes it safe to splice them into the SQL with `Prisma.raw`.
 */
export type OrphanCheck = {
  /** How the finding is named in the report. */
  name: string;
  childTable: string;
  childColumn: string;
  parentTable: string;
  /** Extra raw `WHERE` predicate on the child row, if the check is narrower. */
  childFilter?: string;
};

/**
 * Every Community relation whose parent can go missing, plus the one
 * non-relation reference a retention rule protects.
 *
 * The declared relations are those in `prisma/schema.prisma`'s Community
 * models. `community_report.target_id` is deliberately a plain id, so a report
 * can outlive a purged target; only an OPEN report's target is required to
 * exist, because §9.4 retains content under an open report until resolution.
 */
export const ORPHAN_CHECKS: readonly OrphanCheck[] = [
  {
    name: "comment without its post",
    childTable: "community_comment",
    childColumn: "post_id",
    parentTable: "community_post",
  },
  {
    name: "vote without its post",
    childTable: "community_post_vote",
    childColumn: "post_id",
    parentTable: "community_post",
  },
  {
    name: "save without its post",
    childTable: "community_saved_post",
    childColumn: "post_id",
    parentTable: "community_post",
  },
  {
    name: "open report without its post",
    childTable: "community_report",
    childColumn: "target_id",
    parentTable: "community_post",
    childFilter: "c.`status` = 'OPEN' AND c.`target_type` = 'POST'",
  },
  {
    name: "open report without its comment",
    childTable: "community_report",
    childColumn: "target_id",
    parentTable: "community_comment",
    childFilter: "c.`status` = 'OPEN' AND c.`target_type` = 'COMMENT'",
  },
  {
    name: "post without its category",
    childTable: "community_post",
    childColumn: "category_id",
    parentTable: "community_category",
  },
  {
    name: "post without its author",
    childTable: "community_post",
    childColumn: "author_id",
    parentTable: "user",
  },
  {
    name: "comment without its author",
    childTable: "community_comment",
    childColumn: "author_id",
    parentTable: "user",
  },
  {
    name: "vote without its user",
    childTable: "community_post_vote",
    childColumn: "user_id",
    parentTable: "user",
  },
  {
    name: "save without its user",
    childTable: "community_saved_post",
    childColumn: "user_id",
    parentTable: "user",
  },
  {
    name: "report without its reporter",
    childTable: "community_report",
    childColumn: "reporter_id",
    parentTable: "user",
  },
  {
    name: "report without its reported user",
    childTable: "community_report",
    childColumn: "reported_user_id",
    parentTable: "user",
  },
  {
    name: "profile without its user",
    childTable: "community_profile",
    childColumn: "user_id",
    parentTable: "user",
  },
];

/** A child row whose parent is missing. Ids only: rows are never printed. */
export type Orphan = { childId: string; missingParentId: string };

export type OrphanFinding = { check: OrphanCheck; orphans: Orphan[] };

/**
 * The operations the script needs from a database, and no more.
 *
 * A port rather than a `PrismaClient`, so the unit suite can drive the whole
 * run against an in-memory store.
 */
export interface CounterStore {
  /** Every post, its stored counters, and its true counts. */
  readCounters(): Promise<PostCounters[]>;
  /** The rows matching `check` whose parent is missing. */
  findOrphans(check: OrphanCheck): Promise<Orphan[]>;
  /**
   * Writes the true counts over `drift`'s stored values. `false` if either
   * stored value or either true count has moved since the plan read them.
   */
  correct(drift: CounterDrift): Promise<boolean>;
}

const toNumber = (value: bigint | number): number => Number(value);

export const prismaCounterStore = (prisma: PrismaClient): CounterStore => ({
  // One statement, so the stored values and the counts beside them come from
  // one consistent read. The comment predicate is the one SCRUM-806 set, and
  // the one `liveCommentRows` in `content.db.test.ts` states for the tests.
  readCounters: async () => {
    const rows = await prisma.$queryRaw<
      {
        id: string;
        vote_count: number;
        comment_count: number;
        votes: bigint | number;
        comments: bigint | number;
      }[]
    >`
      SELECT p.\`id\`,
             p.\`vote_count\`,
             p.\`comment_count\`,
             COALESCE(v.\`n\`, 0) AS votes,
             COALESCE(c.\`n\`, 0) AS comments
        FROM \`community_post\` AS p
        LEFT JOIN (
          SELECT \`post_id\`, COUNT(*) AS n
            FROM \`community_post_vote\`
           GROUP BY \`post_id\`
        ) AS v ON v.\`post_id\` = p.\`id\`
        LEFT JOIN (
          SELECT \`post_id\`, COUNT(*) AS n
            FROM \`community_comment\`
           WHERE \`deleted_at\` IS NULL
             AND \`hidden_at\` IS NULL
           GROUP BY \`post_id\`
        ) AS c ON c.\`post_id\` = p.\`id\`
       ORDER BY p.\`id\``;
    return rows.map((row) => ({
      id: row.id,
      storedVotes: row.vote_count,
      storedComments: row.comment_count,
      actualVotes: toNumber(row.votes),
      actualComments: toNumber(row.comments),
    }));
  },

  findOrphans: async (check) => {
    const filter = check.childFilter
      ? Prisma.sql`AND ${Prisma.raw(check.childFilter)}`
      : Prisma.empty;
    const rows = await prisma.$queryRaw<
      { child_id: string; parent_id: string }[]
    >`
      SELECT c.\`id\` AS child_id,
             c.${Prisma.raw(`\`${check.childColumn}\``)} AS parent_id
        FROM ${Prisma.raw(`\`${check.childTable}\``)} AS c
        LEFT JOIN ${Prisma.raw(`\`${check.parentTable}\``)} AS p
          ON p.\`id\` = c.${Prisma.raw(`\`${check.childColumn}\``)}
       WHERE p.\`id\` IS NULL
         ${filter}
       ORDER BY c.\`id\``;
    return rows.map((row) => ({
      childId: row.child_id,
      missingParentId: row.parent_id,
    }));
  },

  // Raw SQL rather than `updateMany`. Under `relationMode = "prisma"`,
  // `updateMany` reads the matching ids and then updates by id alone
  // (SCRUM-559), which would drop the comparison this write exists to make.
  //
  // The guard is entirely in the `WHERE`, because Prisma's `$executeRaw`
  // reports rows *matched*, not rows changed: a guard anywhere else would be
  // invisible to the caller. It holds the plan's stored values **and** its
  // true counts, recounted by the statement itself, so the row is written only
  // if nothing about it has moved since the operator saw the plan. Every
  // correct write path moves the stored value and the true count together, so
  // in practice the stored values alone would catch a concurrent vote; the
  // recount also catches a path that does not, which is the kind of path this
  // script exists to find.
  correct: async (drift) => {
    const matched = await prisma.$executeRaw`
      UPDATE \`community_post\`
         SET \`vote_count\` = ${drift.actualVotes},
             \`comment_count\` = ${drift.actualComments}
       WHERE \`id\` = ${drift.id}
         AND \`vote_count\` = ${drift.storedVotes}
         AND \`comment_count\` = ${drift.storedComments}
         AND (SELECT COUNT(*)
                FROM \`community_post_vote\`
               WHERE \`post_id\` = ${drift.id}) = ${drift.actualVotes}
         AND (SELECT COUNT(*)
                FROM \`community_comment\`
               WHERE \`post_id\` = ${drift.id}
                 AND \`deleted_at\` IS NULL
                 AND \`hidden_at\` IS NULL) = ${drift.actualComments}`;
    return matched === 1;
  },
});

/** How many ids of each orphan kind the report prints before summarising. */
export const ORPHAN_SAMPLE = 20;

/** The drift as the operator reads it, one line per post. */
export const formatDrift = (drift: readonly CounterDrift[]): string[] =>
  drift.map((post) => {
    const parts: string[] = [];
    if (post.changed.includes("voteCount")) {
      parts.push(`vote_count ${post.storedVotes} -> ${post.actualVotes}`);
    }
    if (post.changed.includes("commentCount")) {
      parts.push(
        `comment_count ${post.storedComments} -> ${post.actualComments}`,
      );
    }
    return `  drift      ${post.id}: ${parts.join(", ")}`;
  });

/** The orphans as the operator reads them, capped per kind. */
export const formatOrphans = (findings: readonly OrphanFinding[]): string[] => {
  const lines: string[] = [];
  for (const { check, orphans } of findings) {
    if (orphans.length === 0) {
      continue;
    }
    lines.push(
      `  orphan     ${check.name}: ${orphans.length} ` +
        `(${check.childTable}.${check.childColumn} -> ${check.parentTable})`,
    );
    for (const orphan of orphans.slice(0, ORPHAN_SAMPLE)) {
      lines.push(
        `               ${orphan.childId} -> missing ${orphan.missingParentId}`,
      );
    }
    if (orphans.length > ORPHAN_SAMPLE) {
      lines.push(
        `               ... and ${orphans.length - ORPHAN_SAMPLE} more`,
      );
    }
  }
  return lines;
};

export type ReconcileResult = {
  drift: CounterDrift[];
  orphans: OrphanFinding[];
  corrected: string[];
  /** Posts the plan named whose row moved before it could be written. */
  skipped: string[];
  /** `true` when the run stopped at the `--max` ceiling without writing. */
  refused: boolean;
  /**
   * The drift recomputed after writing. `null` on a dry run, a refusal, or
   * when there was nothing to write. Empty after a clean `--apply`.
   */
  afterwards: CounterDrift[] | null;
};

/** The total number of orphans across every check. */
export const countOrphans = (findings: readonly OrphanFinding[]): number =>
  findings.reduce((total, finding) => total + finding.orphans.length, 0);

/**
 * One run: recompute, sweep, report, and on `--apply` correct the drift and
 * recompute again.
 *
 * Corrections go one post at a time, so a run that stops part-way leaves every
 * post either as it was or correct. Re-running finishes the job.
 */
export const reconcileCounters = async (
  store: CounterStore,
  options: Options,
  log: (line: string) => void = console.log,
): Promise<ReconcileResult> => {
  const posts = await store.readCounters();
  const drift = planCounters(posts);
  const orphans: OrphanFinding[] = [];
  for (const check of ORPHAN_CHECKS) {
    orphans.push({ check, orphans: await store.findOrphans(check) });
  }
  const orphanCount = countOrphans(orphans);

  const result: ReconcileResult = {
    drift,
    orphans,
    corrected: [],
    skipped: [],
    refused: false,
    afterwards: null,
  };

  log(
    `${posts.length} posts checked: ${drift.length} with counter drift. ` +
      `${orphanCount} orphan(s) across ${ORPHAN_CHECKS.length} checks.`,
  );
  for (const line of [...formatDrift(drift), ...formatOrphans(orphans)]) {
    log(line);
  }
  if (orphanCount > 0) {
    log(
      "\nOrphans are reported, never deleted. Find out how each formed " +
        "before removing anything by hand.",
    );
  }

  if (drift.length === 0) {
    log(
      orphanCount === 0
        ? "\nNothing to do: every counter matches and no orphan was found."
        : "\nNo counter drift: nothing for --apply to write.",
    );
    return result;
  }

  if (drift.length > options.max) {
    log(
      `\nRefusing to run: ${drift.length} posts have drifted, more than ` +
        `--max ${options.max}. Find out why before correcting them, then ` +
        `re-run with a higher --max.`,
    );
    result.refused = true;
    return result;
  }

  if (!options.apply) {
    log(
      "\nDry run: nothing written. Re-run with --apply to correct the drift.",
    );
    return result;
  }

  for (const post of drift) {
    if (await store.correct(post)) {
      result.corrected.push(post.id);
    } else {
      result.skipped.push(post.id);
    }
  }

  log(
    `\n${result.corrected.length} corrected, ${result.skipped.length} skipped ` +
      `because the post changed after it was read.`,
  );

  result.afterwards = planCounters(await store.readCounters());
  return result;
};

const main = async (): Promise<number> => {
  const options = parseArgs(process.argv.slice(2));

  // Constructed before the URL is read, because the constructor is what loads
  // `.env` into `process.env`, so the URL checked is the one used. Nothing
  // connects until the first query.
  const prisma = new PrismaClient();
  try {
    const target = identifyTarget(process.env.DATABASE_URL);
    if (!target.identified) {
      console.error(describeUnidentifiedTarget(target));
      return 1;
    }

    console.log(
      `Target:  ${target.kind} (${target.hostname}), database ${JSON.stringify(target.database)}` +
        (target.kind === "planetscale"
          ? "\n         The URL cannot say which branch. Confirm it is the one you intend."
          : ""),
    );
    console.log(
      `Mode:    ${options.apply ? "APPLY, writing" : "dry run"} (--max ${options.max})\n`,
    );

    const result = await reconcileCounters(prismaCounterStore(prisma), options);

    if (result.refused) {
      return 2;
    }
    if (result.afterwards && result.afterwards.length > 0) {
      console.error(
        "\nCounter drift remains after writing:\n" +
          formatDrift(result.afterwards).join("\n") +
          "\nRe-run the dry run to see why before running --apply again.",
      );
      return 1;
    }
    if (result.afterwards) {
      console.log("Verified: every counter now matches its true count.");
    }
    return 0;
  } finally {
    await prisma.$disconnect();
  }
};

// Only runs as a script. Importing it for the tests touches no database.
if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}

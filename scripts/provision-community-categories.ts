/**
 * Put the Community categories into a deployed database (SCRUM-750, spec §15.3).
 *
 * `CommunityCategory` is reference data that a Deploy Request cannot carry,
 * because Deploy Requests are schema-only. Without its rows the composer has
 * nothing to post into, even with the schema deployed and the flag on. This
 * script reconciles one database against the list in
 * `prisma/communityCategories.ts`, the list `prisma/seed.ts` inserts locally.
 * It runs against staging after the schema is pushed there, and against
 * `main` after the Deploy Request merges. **Both runs are human-approved
 * steps.**
 *
 * What it does, per entry in the list, matched by `slug`:
 *
 *   - **absent** → inserted;
 *   - **present, differing** in `name`, `description`, `sortOrder` or
 *     `isActive` → those four columns are set to the list's values;
 *   - **present, identical** → nothing.
 *
 * A row whose slug the list does not name is **reported and left alone**.
 * Nothing here deletes, and nothing touches a post, a comment or any other
 * user content. `id` is never written, so every post keeps the category it
 * was filed under.
 *
 * Safety, because this writes to shared databases:
 *
 *   - **Dry run by default.** Nothing is written without `--apply`, and the
 *     dry run prints every row it would insert and every column it would
 *     change, before and after.
 *   - **It refuses a target it cannot identify.** `DATABASE_URL` must be a
 *     `mysql://` URL naming a database on a local host or a PlanetScale host
 *     (`*.psdb.cloud`). A missing, unparseable or unrecognised URL stops the
 *     run before the first query. The identified target prints before
 *     anything else; the connection string never does.
 *   - **It refuses a list that is wrong.** {@link checkCategoryList} runs
 *     before any database is read, so an over-long name or a duplicated slug
 *     is caught by the dry run instead of failing an `--apply` halfway.
 *   - **Each update is a compare-and-swap** on the whole row the plan read, so
 *     a row that changed after the plan was printed is skipped rather than
 *     overwritten. The operator approved a plan, not whatever the row has
 *     become since.
 *   - **Re-running it is a no-op.** A second `--apply` finds every row
 *     identical. After writing, the script reads the table again and exits
 *     non-zero if anything still differs from the list.
 *
 * There is no `--max`. The population is the list itself, five entries
 * written by hand, so a predicate cannot match more rows than intended.
 *
 * Usage:
 *   npx ts-node scripts/provision-community-categories.ts          # report only
 *   npx ts-node scripts/provision-community-categories.ts --apply  # write
 *
 * **"Local" includes a `pscale connect` tunnel.** That proxy listens on
 * 127.0.0.1, so from the URL it is indistinguishable from the Docker MySQL.
 * The script says what it can see and no more. Read the target line of the
 * dry run before `--apply`.
 */

import { Prisma, PrismaClient } from "@prisma/client";
import {
  checkCategoryList,
  COMMUNITY_CATEGORIES,
  type CommunityCategoryEntry,
} from "../prisma/communityCategories";
import { LOCAL_HOSTNAMES, normalizeHostname } from "../src/utils/seedGuard";

export type Options = { apply: boolean };

/**
 * `--apply` writes. `--dry-run` turns it back off, and the later of the two
 * wins, as in `scripts/lib/parseArgs.ts`. Anything else throws, so a misspelt
 * `--apply` cannot silently become a dry run that reads as "nothing to do".
 *
 * Not `createParseArgs`, because that also accepts `--max`. Accepting a
 * ceiling that guards nothing would tell the operator a guard is in force
 * when none is.
 */
export const parseArgs = (argv: readonly string[]): Options => {
  const options: Options = { apply: false };
  for (const arg of argv) {
    if (arg === "--apply") {
      options.apply = true;
    } else if (arg === "--dry-run") {
      options.apply = false;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
};

/** The suffix every PlanetScale connection host ends in. */
const PLANETSCALE_HOST_SUFFIX = ".psdb.cloud";

export type IdentifiedTarget = {
  identified: true;
  kind: "local" | "planetscale";
  hostname: string;
  database: string;
};

export type UnidentifiedTarget = {
  identified: false;
  reason:
    | "missing-url"
    | "unparseable-url"
    | "not-mysql"
    | "no-database"
    | "unrecognised-host";
  hostname: string | null;
};

export type Target = IdentifiedTarget | UnidentifiedTarget;

/**
 * Says what `databaseUrl` points at, or why it cannot.
 *
 * Fails closed: there are exactly two ways to be identified, and anything
 * else, including a host that is merely unfamiliar, is refused. Only the
 * parsed hostname and database name are kept. Credentials never leave this
 * function, so nothing downstream can print them.
 *
 * **It cannot tell staging from `main`.** Every PlanetScale branch is reached
 * through the same regional host, and the branch is a property of the
 * credential rather than of anything in the URL. "planetscale" is as far as a
 * connection string can be read. The operator's knowledge of which password
 * they are holding is the rest, and that is why `--apply` is a human step.
 */
export const identifyTarget = (databaseUrl: string | undefined): Target => {
  if (databaseUrl === undefined || databaseUrl.trim() === "") {
    return { identified: false, reason: "missing-url", hostname: null };
  }

  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    return { identified: false, reason: "unparseable-url", hostname: null };
  }

  const hostname = normalizeHostname(parsed.hostname);
  if (parsed.protocol !== "mysql:") {
    return {
      identified: false,
      reason: "not-mysql",
      hostname: hostname || null,
    };
  }

  let database: string;
  try {
    database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  } catch {
    return { identified: false, reason: "unparseable-url", hostname };
  }
  if (database === "" || database.includes("/")) {
    return {
      identified: false,
      reason: "no-database",
      hostname: hostname || null,
    };
  }

  if (LOCAL_HOSTNAMES.has(hostname)) {
    return { identified: true, kind: "local", hostname, database };
  }
  if (hostname.endsWith(PLANETSCALE_HOST_SUFFIX)) {
    return { identified: true, kind: "planetscale", hostname, database };
  }
  return {
    identified: false,
    reason: "unrecognised-host",
    hostname: hostname || null,
  };
};

/** The refusal message. Names the hostname at most, never the URL. */
export const describeUnidentifiedTarget = (
  target: UnidentifiedTarget,
): string => {
  const why: Record<UnidentifiedTarget["reason"], string> = {
    "missing-url": "DATABASE_URL is not set",
    "unparseable-url": "DATABASE_URL is not a URL this script can parse",
    "not-mysql": "DATABASE_URL is not a mysql:// URL",
    "no-database": "DATABASE_URL names no database",
    "unrecognised-host": `${JSON.stringify(target.hostname)} is neither a local host nor a PlanetScale host`,
  };
  return [
    `Refusing to run: ${why[target.reason]}.`,
    `This script runs only against a local host (${[...LOCAL_HOSTNAMES].join(", ")})`,
    `or a PlanetScale host (*${PLANETSCALE_HOST_SUFFIX}), and it will not guess.`,
  ].join("\n");
};

/** A `community_category` row as the script reads it. */
export type StoredCategory = {
  id: string;
  slug: string;
  name: string;
  description: string;
  sortOrder: number;
  isActive: boolean;
};

/** The columns the list is the authority for. `slug` matches; `id` is never written. */
export const MANAGED_COLUMNS = [
  "name",
  "description",
  "sortOrder",
  "isActive",
] as const;
export type ManagedColumn = (typeof MANAGED_COLUMNS)[number];

export type PlannedUpdate = {
  before: StoredCategory;
  after: CommunityCategoryEntry;
  changed: ManagedColumn[];
};

export type CategoryPlan = {
  create: CommunityCategoryEntry[];
  update: PlannedUpdate[];
  unchanged: string[];
  /** Rows whose slug the list does not name. Reported, never written. */
  unmanaged: StoredCategory[];
  /**
   * A stored slug equal to a listed one except for case. MySQL's collation
   * treats the two as one value, so inserting the listed slug would hit the
   * unique index, and updating the stored row would leave a slug the API
   * cannot be relied on to match. Either way the plan cannot be carried out
   * as printed, so any conflict refuses the run.
   */
  conflicts: { listed: string; stored: StoredCategory }[];
};

/**
 * What `--apply` would do, from the list and the rows currently stored.
 *
 * Pure, so every branch is testable without a database. Slugs match exactly.
 * Values compare exactly too, so a change of case in a name is a change, and
 * the column ends up holding exactly what the list says.
 */
export const planCategories = (
  list: readonly CommunityCategoryEntry[],
  stored: readonly StoredCategory[],
): CategoryPlan => {
  const bySlug = new Map(stored.map((row) => [row.slug, row]));
  const listed = new Set(list.map((entry) => entry.slug));
  const plan: CategoryPlan = {
    create: [],
    update: [],
    unchanged: [],
    unmanaged: [],
    conflicts: [],
  };

  for (const entry of list) {
    const row = bySlug.get(entry.slug);
    if (!row) {
      const clash = stored.find(
        (candidate) =>
          candidate.slug !== entry.slug &&
          candidate.slug.toLowerCase() === entry.slug.toLowerCase(),
      );
      if (clash) {
        plan.conflicts.push({ listed: entry.slug, stored: clash });
      } else {
        plan.create.push(entry);
      }
      continue;
    }

    const changed = MANAGED_COLUMNS.filter(
      (column) => row[column] !== entry[column],
    );
    if (changed.length === 0) {
      plan.unchanged.push(entry.slug);
    } else {
      plan.update.push({ before: row, after: entry, changed });
    }
  }

  const conflicting = new Set(plan.conflicts.map((c) => c.stored.id));
  plan.unmanaged = stored.filter(
    (row) => !listed.has(row.slug) && !conflicting.has(row.id),
  );

  return plan;
};

/** Whether `--apply` would write anything. Unmanaged rows are never work. */
export const hasWork = (plan: CategoryPlan): boolean =>
  plan.create.length > 0 || plan.update.length > 0;

/**
 * The three operations the script needs from a database, and no more.
 *
 * A port rather than a `PrismaClient`, so the unit suite can drive the whole
 * run against an in-memory table, and so this script holds no Prisma call
 * that is not here.
 */
export interface CategoryStore {
  list(): Promise<StoredCategory[]>;
  /** Inserts `entry`. `false` if its slug exists by the time it is written. */
  insert(entry: CommunityCategoryEntry): Promise<boolean>;
  /** Writes `after` over `before`. `false` if the row no longer equals `before`. */
  replace(
    before: StoredCategory,
    after: CommunityCategoryEntry,
  ): Promise<boolean>;
}

export const prismaCategoryStore = (prisma: PrismaClient): CategoryStore => ({
  list: () =>
    prisma.communityCategory.findMany({
      select: {
        id: true,
        slug: true,
        name: true,
        description: true,
        sortOrder: true,
        isActive: true,
      },
      orderBy: [{ sortOrder: "asc" }, { slug: "asc" }],
    }),

  insert: async (entry) => {
    try {
      await prisma.communityCategory.create({
        data: {
          slug: entry.slug,
          name: entry.name,
          description: entry.description,
          sortOrder: entry.sortOrder,
          isActive: entry.isActive,
        },
      });
      return true;
    } catch (error) {
      // P2002 is the unique index on `slug`: someone inserted it after the
      // plan was read. Anything else is a real failure and propagates.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        return false;
      }
      throw error;
    }
  },

  // Raw SQL rather than `updateMany`. Under `relationMode = "prisma"`,
  // `updateMany` on a model other rows reference is a read of the matching
  // ids followed by an update by id alone (SCRUM-559, SCRUM-565). That would
  // drop the comparison this write exists to make. One statement keeps it
  // atomic. Its affected-row count is 1 exactly when the row still held
  // `before`, since `after` differs from `before` in at least one column.
  //
  // MySQL's default collation compares case-insensitively, so a concurrent
  // edit that changed only the case of a name or description would still
  // match and be overwritten. That edit would have been undone by the next
  // run anyway, because the list is the authority for those columns.
  replace: async (before, after) => {
    const affected = await prisma.$executeRaw`
      UPDATE community_category
         SET name = ${after.name},
             description = ${after.description},
             sort_order = ${after.sortOrder},
             is_active = ${after.isActive}
       WHERE id = ${before.id}
         AND slug = ${before.slug}
         AND name = ${before.name}
         AND description = ${before.description}
         AND sort_order = ${before.sortOrder}
         AND is_active = ${before.isActive}`;
    return affected === 1;
  },
});

/** Thrown for every refusal: an unusable list, a conflicting slug. */
export class ProvisioningRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProvisioningRefusal";
  }
}

/** Stored values print `JSON.stringify`-escaped: they are data, never instructions. */
const show = (value: unknown): string => JSON.stringify(value);

const describeEntry = (entry: CommunityCategoryEntry): string =>
  `name ${show(entry.name)}, sortOrder ${entry.sortOrder}, ${
    entry.isActive ? "active" : "retired"
  }`;

/** The plan as the operator reads it, one line per category. */
export const formatPlan = (plan: CategoryPlan): string[] => {
  const lines: string[] = [];
  for (const entry of plan.create) {
    lines.push(`  create     ${entry.slug}: ${describeEntry(entry)}`);
  }
  for (const { before, after, changed } of plan.update) {
    lines.push(`  update     ${after.slug}:`);
    for (const column of changed) {
      lines.push(
        `               ${column} ${show(before[column])} -> ${show(after[column])}`,
      );
    }
  }
  for (const slug of plan.unchanged) {
    lines.push(`  unchanged  ${slug}`);
  }
  for (const { listed, stored } of plan.conflicts) {
    lines.push(
      `  CONFLICT   ${listed}: stored slug ${show(stored.slug)} differs only in case`,
    );
  }
  for (const row of plan.unmanaged) {
    // An active row the list does not name is still offered to the composer,
    // which is worth saying. A retired one is only history.
    lines.push(
      `  unmanaged  ${show(row.slug)}: not in the list, left alone (${
        row.isActive ? "ACTIVE, so still offered to the composer" : "retired"
      })`,
    );
  }
  return lines;
};

export type ProvisioningResult = {
  plan: CategoryPlan;
  created: string[];
  updated: string[];
  /** Rows the plan named that had changed by the time they were written. */
  skipped: string[];
  /**
   * The table re-read after writing, planned again. `null` on a dry run or
   * when there was nothing to write. After a clean `--apply` it has no work.
   */
  afterwards: CategoryPlan | null;
};

/**
 * One run: check the list, read the table, plan, and on `--apply` write the
 * plan and read the table back.
 *
 * Writes go one row at a time, so a run that stops part-way leaves every
 * row either as it was or as the list says. Re-running finishes the job.
 */
export const provisionCategories = async (
  store: CategoryStore,
  list: readonly CommunityCategoryEntry[],
  options: Options,
  log: (line: string) => void = console.log,
): Promise<ProvisioningResult> => {
  const problems = checkCategoryList(list);
  if (problems.length > 0) {
    throw new ProvisioningRefusal(
      [
        "Refusing to run: prisma/communityCategories.ts is not a usable list.",
        ...problems.map((problem) => `  - ${problem}`),
      ].join("\n"),
    );
  }

  const plan = planCategories(list, await store.list());
  const result: ProvisioningResult = {
    plan,
    created: [],
    updated: [],
    skipped: [],
    afterwards: null,
  };

  log(
    `${list.length} categories listed: ${plan.create.length} to create, ` +
      `${plan.update.length} to update, ${plan.unchanged.length} unchanged, ` +
      `${plan.unmanaged.length} unmanaged.`,
  );
  for (const line of formatPlan(plan)) {
    log(line);
  }

  if (plan.conflicts.length > 0) {
    throw new ProvisioningRefusal(
      "\nRefusing to run: a stored slug differs from a listed one only in case. " +
        "Resolve it by hand. This script will not rename a slug.",
    );
  }

  if (!hasWork(plan)) {
    log("\nNothing to do: every listed category matches the database.");
    return result;
  }

  if (!options.apply) {
    log("\nDry run: nothing written. Re-run with --apply to write.");
    return result;
  }

  for (const entry of plan.create) {
    if (await store.insert(entry)) {
      result.created.push(entry.slug);
    } else {
      result.skipped.push(entry.slug);
    }
  }
  for (const { before, after } of plan.update) {
    if (await store.replace(before, after)) {
      result.updated.push(after.slug);
    } else {
      result.skipped.push(after.slug);
    }
  }

  log(
    `\n${result.created.length} created, ${result.updated.length} updated, ` +
      `${result.skipped.length} skipped because the row changed after it was read.`,
  );

  result.afterwards = planCategories(list, await store.list());
  return result;
};

const main = async (): Promise<number> => {
  const options = parseArgs(process.argv.slice(2));

  // Constructed before the URL is read, because the constructor is what loads
  // `.env` into `process.env` (without overriding a variable already set).
  // So the URL checked below is the one this client connects with. Nothing
  // connects until the first query.
  const prisma = new PrismaClient();
  try {
    const target = identifyTarget(process.env.DATABASE_URL);
    if (!target.identified) {
      console.error(describeUnidentifiedTarget(target));
      return 1;
    }

    console.log(
      `Target:  ${target.kind} (${target.hostname}), database ${show(target.database)}` +
        (target.kind === "planetscale"
          ? "\n         The URL cannot say which branch. Confirm it is the one you intend."
          : ""),
    );
    console.log(`Mode:    ${options.apply ? "APPLY, writing" : "dry run"}\n`);

    const result = await provisionCategories(
      prismaCategoryStore(prisma),
      COMMUNITY_CATEGORIES,
      options,
    );

    if (result.afterwards && hasWork(result.afterwards)) {
      console.error(
        "\nThe table still differs from the list after writing:\n" +
          formatPlan(result.afterwards).join("\n") +
          "\nRe-run the dry run to see why before running --apply again.",
      );
      return 1;
    }
    if (result.afterwards) {
      console.log("Verified: every listed category now matches the database.");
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
      // A refusal explains itself; a stack trace would bury the reason.
      console.error(
        error instanceof ProvisioningRefusal ? error.message : error,
      );
      process.exitCode = 1;
    });
}

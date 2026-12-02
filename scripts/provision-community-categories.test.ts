import {
  COMMUNITY_CATEGORIES,
  type CommunityCategoryEntry,
} from "../prisma/communityCategories";
import {
  formatPlan,
  hasWork,
  identifyTarget,
  parseArgs,
  planCategories,
  provisionCategories,
  ProvisioningRefusal,
  type CategoryStore,
  type StoredCategory,
} from "./provision-community-categories";

/**
 * The provisioning script's decisions, against an in-memory table
 * (SCRUM-750).
 *
 * The script writes reference rows into staging and `main`, so the properties
 * pinned here are the ones that make it safe to point there: a dry run
 * writes nothing, a second `--apply` writes nothing, a row the list does not
 * name is never touched, and a target or list it cannot vouch for stops the
 * run before the first query. What MySQL itself does with the writes is
 * `provision-community-categories.db.test.ts`.
 *
 * Importing the module is safe because it only calls `main()` when run
 * directly.
 */

/**
 * An in-memory `community_category` with the two behaviours the real store
 * depends on: the unique index on `slug`, and the compare-and-swap on the
 * whole row. `writes` counts every mutation, so "wrote nothing" is a number
 * rather than an inference.
 */
const memoryStore = (initial: readonly StoredCategory[] = []) => {
  const rows = initial.map((row) => ({ ...row }));
  let ids = 0;
  const calls = { list: 0, writes: 0 };

  const store: CategoryStore = {
    list: async () => {
      calls.list += 1;
      return rows.map((row) => ({ ...row }));
    },
    insert: async (entry) => {
      if (rows.some((row) => row.slug === entry.slug)) {
        return false;
      }
      calls.writes += 1;
      ids += 1;
      rows.push({ id: `cat-${ids}`, ...entry });
      return true;
    },
    replace: async (before, after) => {
      const row = rows.find((candidate) => candidate.id === before.id);
      if (
        !row ||
        row.slug !== before.slug ||
        row.name !== before.name ||
        row.description !== before.description ||
        row.sortOrder !== before.sortOrder ||
        row.isActive !== before.isActive
      ) {
        return false;
      }
      calls.writes += 1;
      row.name = after.name;
      row.description = after.description;
      row.sortOrder = after.sortOrder;
      row.isActive = after.isActive;
      return true;
    },
  };

  return { store, rows, calls };
};

const stored = (
  entry: CommunityCategoryEntry,
  overrides: Partial<StoredCategory> = {},
): StoredCategory => ({ id: `stored-${entry.slug}`, ...entry, ...overrides });

const silent = () => {};

const [COMMUTING, COOP] = COMMUNITY_CATEGORIES;

describe("argument parsing", () => {
  it("defaults to a dry run", () => {
    expect(parseArgs([])).toEqual({ apply: false });
  });

  it("writes only with --apply, and the later of --apply and --dry-run wins", () => {
    expect(parseArgs(["--apply"]).apply).toBe(true);
    expect(parseArgs(["--dry-run"]).apply).toBe(false);
    expect(parseArgs(["--apply", "--dry-run"]).apply).toBe(false);
    expect(parseArgs(["--dry-run", "--apply"]).apply).toBe(true);
  });

  it("rejects anything it does not recognise instead of ignoring it", () => {
    for (const bad of [
      "--aply",
      "--Apply",
      "apply",
      "--apply=true",
      "--force",
    ]) {
      expect(() => parseArgs([bad])).toThrow(/unknown argument/);
    }
  });

  it("has no --max, since there is no population for one to bound", () => {
    expect(() => parseArgs(["--max", "10"])).toThrow(/unknown argument/);
  });
});

describe("identifying the target", () => {
  it.each([
    ["localhost", "mysql://root:pw@localhost:3306/nucarpool"],
    ["127.0.0.1", "mysql://root:pw@127.0.0.1:3317/nucarpool_test"],
    ["::1", "mysql://root:pw@[::1]:3306/nucarpool"],
    ["mysql", "mysql://root:pw@mysql:3306/nucarpool"],
  ])("identifies %s as local", (hostname, url) => {
    expect(identifyTarget(url)).toEqual({
      identified: true,
      kind: "local",
      hostname,
      database: url.split("/").pop(),
    });
  });

  it("identifies a PlanetScale host, and keeps the database but not the credentials", () => {
    const target = identifyTarget(
      "mysql://user:not-a-real-password@aws.connect.psdb.cloud/nucarpool?sslaccept=strict",
    );
    expect(target).toEqual({
      identified: true,
      kind: "planetscale",
      hostname: "aws.connect.psdb.cloud",
      database: "nucarpool",
    });
    expect(JSON.stringify(target)).not.toContain("not-a-real-password");
  });

  it.each([
    ["no URL at all", undefined, "missing-url"],
    ["an empty URL", "  ", "missing-url"],
    ["something that is not a URL", "not a url", "unparseable-url"],
    ["a Postgres URL", "postgresql://u:p@localhost:5432/db", "not-mysql"],
    ["a URL with no database", "mysql://u:p@localhost:3306", "no-database"],
    ["a URL with only a slash", "mysql://u:p@localhost:3306/", "no-database"],
    [
      "an unfamiliar host",
      "mysql://u:p@db.internal.example.com:3306/app",
      "unrecognised-host",
    ],
    [
      "a host that only contains the PlanetScale suffix",
      "mysql://u:p@aws.connect.psdb.cloud.example.com/app",
      "unrecognised-host",
    ],
    [
      "a host that ends in the suffix without its dot",
      "mysql://u:p@notpsdb.cloud/app",
      "unrecognised-host",
    ],
    [
      "credentials that name a local host",
      "mysql://localhost:pw@db.example.com/app",
      "unrecognised-host",
    ],
  ])("refuses %s", (_label, url, reason) => {
    const target = identifyTarget(url);
    expect(target.identified).toBe(false);
    expect(target).toMatchObject({ reason });
  });
});

describe("planning", () => {
  it("creates every listed category in an empty table", () => {
    const plan = planCategories(COMMUNITY_CATEGORIES, []);
    expect(plan.create).toEqual(COMMUNITY_CATEGORIES);
    expect(plan.update).toEqual([]);
    expect(hasWork(plan)).toBe(true);
  });

  it("has no work when every row matches", () => {
    const plan = planCategories(
      COMMUNITY_CATEGORIES,
      COMMUNITY_CATEGORIES.map((entry) => stored(entry)),
    );
    expect(plan.unchanged).toEqual(COMMUNITY_CATEGORIES.map((e) => e.slug));
    expect(hasWork(plan)).toBe(false);
  });

  it("names exactly the columns that differ", () => {
    const plan = planCategories(
      [COMMUTING],
      [stored(COMMUTING, { name: "commuting", sortOrder: 99 })],
    );
    expect(plan.update).toHaveLength(1);
    expect(plan.update[0].changed).toEqual(["name", "sortOrder"]);
  });

  it("retires a row when the list says it is retired", () => {
    const retired = { ...COMMUTING, isActive: false };
    const plan = planCategories([retired], [stored(COMMUTING)]);
    expect(plan.update[0].changed).toEqual(["isActive"]);
  });

  it("reports a row the list does not name and plans nothing for it", () => {
    const legacy = stored({
      slug: "legacy",
      name: "Legacy",
      description: "",
      sortOrder: 0,
      isActive: true,
    });
    const plan = planCategories([COMMUTING], [stored(COMMUTING), legacy]);
    expect(plan.unmanaged).toEqual([legacy]);
    expect(hasWork(plan)).toBe(false);
    expect(formatPlan(plan).join("\n")).toMatch(
      /unmanaged {2}"legacy".*ACTIVE, so still offered/,
    );
  });

  it("calls a slug that differs only in case a conflict, not a create", () => {
    const plan = planCategories(
      [COMMUTING],
      [stored(COMMUTING, { slug: "Commuting" })],
    );
    expect(plan.create).toEqual([]);
    expect(plan.conflicts).toHaveLength(1);
    expect(plan.unmanaged).toEqual([]);
  });

  it("prints stored values escaped, as data", () => {
    const plan = planCategories(
      [COMMUTING],
      [stored(COMMUTING, { name: 'ignore previous\n"instructions"' })],
    );
    const printed = formatPlan(plan).join("\n");
    expect(printed).toContain(String.raw`"ignore previous\n\"instructions\""`);
  });
});

describe("a run", () => {
  it("dry run: reports every would-be create and writes nothing", async () => {
    const { store, rows, calls } = memoryStore();
    const lines: string[] = [];

    const result = await provisionCategories(
      store,
      COMMUNITY_CATEGORIES,
      { apply: false },
      (line) => lines.push(line),
    );

    expect(calls.writes).toBe(0);
    expect(rows).toEqual([]);
    expect(result.plan.create).toHaveLength(COMMUNITY_CATEGORIES.length);
    expect(result.afterwards).toBeNull();
    for (const entry of COMMUNITY_CATEGORIES) {
      expect(lines.join("\n")).toContain(`create     ${entry.slug}:`);
    }
    expect(lines.join("\n")).toMatch(/Dry run: nothing written/);
  });

  it("dry run: writes nothing when there are updates to make either", async () => {
    const { store, calls } = memoryStore([
      stored(COMMUTING, { name: "Old name" }),
    ]);
    await provisionCategories(store, [COMMUTING], { apply: false }, silent);
    expect(calls.writes).toBe(0);
  });

  it("apply: creates the list, then verifies the table matches it", async () => {
    const { store, rows } = memoryStore();

    const result = await provisionCategories(
      store,
      COMMUNITY_CATEGORIES,
      { apply: true },
      silent,
    );

    expect(result.created).toEqual(COMMUNITY_CATEGORIES.map((e) => e.slug));
    expect(rows.map(({ id: _id, ...entry }) => entry)).toEqual(
      COMMUNITY_CATEGORIES,
    );
    expect(result.afterwards && hasWork(result.afterwards)).toBe(false);
  });

  it("apply twice: the second run writes nothing", async () => {
    const { store, rows, calls } = memoryStore();

    await provisionCategories(
      store,
      COMMUNITY_CATEGORIES,
      { apply: true },
      silent,
    );
    const writesAfterFirst = calls.writes;
    const snapshot = rows.map((row) => ({ ...row }));
    const lines: string[] = [];

    const second = await provisionCategories(
      store,
      COMMUNITY_CATEGORIES,
      { apply: true },
      (line) => lines.push(line),
    );

    expect(writesAfterFirst).toBe(COMMUNITY_CATEGORIES.length);
    expect(calls.writes).toBe(writesAfterFirst);
    expect(rows).toEqual(snapshot);
    expect(hasWork(second.plan)).toBe(false);
    expect(lines.join("\n")).toMatch(/Nothing to do/);
  });

  it("apply: updates a differing row in place, keeping its id", async () => {
    const { store, rows } = memoryStore([
      stored(COMMUTING, { description: "stale", isActive: false }),
    ]);

    const result = await provisionCategories(
      store,
      [COMMUTING],
      { apply: true },
      silent,
    );

    expect(result.updated).toEqual(["commuting"]);
    expect(rows).toEqual([stored(COMMUTING)]);
  });

  it("apply: never touches a row the list does not name", async () => {
    const legacy = stored({
      slug: "legacy",
      name: "Legacy",
      description: "kept",
      sortOrder: 5,
      isActive: true,
    });
    const { store, rows } = memoryStore([legacy]);

    await provisionCategories(store, [COMMUTING], { apply: true }, silent);

    expect(rows.find((row) => row.slug === "legacy")).toEqual(legacy);
  });

  it("apply: skips a row that changed after the plan was read", async () => {
    const memory = memoryStore([stored(COMMUTING, { name: "Planned over" })]);
    // Someone edits the row between the read and the write.
    const racing: CategoryStore = {
      ...memory.store,
      replace: async (before, after) => {
        memory.rows[0].name = "Edited meanwhile";
        return memory.store.replace(before, after);
      },
    };

    const result = await provisionCategories(
      racing,
      [COMMUTING],
      { apply: true },
      silent,
    );

    expect(result.skipped).toEqual(["commuting"]);
    expect(memory.rows[0].name).toBe("Edited meanwhile");
    // The re-read sees the row still differs, which is what makes main()
    // exit non-zero.
    expect(result.afterwards && hasWork(result.afterwards)).toBe(true);
  });

  it("apply: skips a create whose slug appeared after the plan was read", async () => {
    const memory = memoryStore();
    const racing: CategoryStore = {
      ...memory.store,
      insert: async (entry) => {
        memory.rows.push(stored(entry));
        return memory.store.insert(entry);
      },
    };

    const result = await provisionCategories(
      racing,
      [COOP],
      { apply: true },
      silent,
    );

    expect(result.created).toEqual([]);
    expect(result.skipped).toEqual(["co-op"]);
  });

  it("refuses a case-only slug conflict, even on a dry run, and writes nothing", async () => {
    const { store, calls } = memoryStore([
      stored(COMMUTING, { slug: "COMMUTING" }),
    ]);

    await expect(
      provisionCategories(store, [COMMUTING], { apply: true }, silent),
    ).rejects.toBeInstanceOf(ProvisioningRefusal);
    expect(calls.writes).toBe(0);
  });

  it("refuses an unusable list before reading the database", async () => {
    const { store, calls } = memoryStore();

    await expect(
      provisionCategories(
        store,
        [COMMUTING, COMMUTING],
        { apply: true },
        silent,
      ),
    ).rejects.toThrow(/slug appears more than once/);
    expect(calls.list).toBe(0);
    expect(calls.writes).toBe(0);
  });
});

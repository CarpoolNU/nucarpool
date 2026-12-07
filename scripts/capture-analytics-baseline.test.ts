import fs from "fs";
import os from "os";
import path from "path";
import {
  type Baseline,
  bucketSeries,
  captureFileName,
  classifyTarget,
  DEFAULT_LOOKBACK_DAYS,
  findMissingDates,
  findNonAggregateLeaves,
  lookbackPeriods,
  MAX_LOOKBACK_DAYS,
  NOTES,
  parseArgs,
  runCapture,
  SCHEMA_VERSION,
  validateBaseline,
  writeNoClobber,
} from "./capture-analytics-baseline";
import { DEFINITIONS_VERSION } from "../src/server/analytics/definitions";

/**
 * The file-handling and validation halves of the baseline capture, against
 * temp directories under `os.tmpdir()` and with `collect` faked, so nothing
 * here opens a database. What the queries count against real rows is
 * `capture-analytics-baseline.db.test.ts`.
 *
 * Importing the module is safe because it only calls `main()` when run
 * directly.
 */

/** Tuesday 2026-12-08 12:00 EST, so the collection date is 2026-12-08. */
const NOW = new Date("2026-12-08T17:00:00.000Z");
const TODAY = "2026-12-08";

const REPO_ROOT = path.resolve(__dirname, "..");

/** A complete, valid capture, as `collectBaseline` would assemble one. */
const sampleBaseline = (
  now: Date,
  missingCollectionDates: readonly string[] = [],
): Baseline => ({
  metadata: {
    schemaVersion: SCHEMA_VERSION,
    definitionsVersion: DEFINITIONS_VERSION,
    capturedAt: now.toISOString(),
    collectionDate: TODAY,
    timezone: "America/New_York",
    weekStartsOn: "monday",
    lookbackDays: 7,
    target: "local",
    staffExcludedCount: 2,
    missingCollectionDates: [...missingCollectionDates],
  },
  series: {
    daily: [
      {
        date: "2026-12-07",
        signups: 3,
        requestsCreated: 1,
        mixedRoleGroupsCreated: 0,
      },
    ],
    weekly: [
      {
        weekStart: "2026-11-30",
        signups: 10,
        requestsCreated: 4,
        mixedRoleGroupsCreated: 1,
      },
    ],
  },
  current: {
    countedUsers: 40,
    onboardedUsers: 30,
    searchOn: { DRIVER: 5, RIDER: 9, VIEWER: 2 },
    liveSearch: { DRIVER: 3, RIDER: 6, VIEWER: 1 },
    inCarpool: { DRIVER: 1, RIDER: 2, VIEWER: 0 },
    conversations: { withMessages: 7, twoWay: 4 },
    lastSeen: {
      under1Day: 4,
      days1To7: 5,
      days7To14: 2,
      days14To30: 1,
      lapsed: 8,
      beyondMaxAge: 0,
      noSession: 20,
    },
  },
  notes: {
    population: NOTES.population,
    series: NOTES.series,
    requestsCreated: NOTES.requestsCreated,
    mixedRoleGroupsCreated: NOTES.mixedRoleGroupsCreated,
    lastSeen: NOTES.lastSeen,
  },
});

let tempRoot: string;
beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "analytics-baseline-"));
});
afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

type Run = Awaited<ReturnType<typeof runCapture>>;

/** Runs a capture into `outDir` and records what it printed and collected. */
const run = async (
  outDir: string,
  options: {
    now?: Date;
    collect?: (now: Date, missing: readonly string[]) => Promise<Baseline>;
  } = {},
): Promise<Run & { lines: string[]; collectCalls: number }> => {
  const lines: string[] = [];
  let collectCalls = 0;
  const result = await runCapture({
    outDir,
    days: 7,
    now: options.now ?? NOW,
    cwd: tempRoot,
    log: (line) => lines.push(line),
    collect: async (now, missing) => {
      collectCalls += 1;
      return (options.collect ?? (async (n, m) => sampleBaseline(n, m)))(
        now,
        missing,
      );
    },
  });
  return { ...result, lines, collectCalls };
};

const writeCapture = (dir: string, date: string, baseline: unknown) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, captureFileName(date)),
    JSON.stringify(baseline),
  );
};

const forDate = (date: string): Baseline => {
  const baseline = sampleBaseline(new Date(`${date}T17:00:00.000Z`));
  baseline.metadata.collectionDate = date;
  return baseline;
};

describe("parseArgs", () => {
  it("requires --out-dir and defaults the lookback", () => {
    expect(parseArgs(["--out-dir", "/tmp/x"])).toEqual({
      outDir: "/tmp/x",
      days: DEFAULT_LOOKBACK_DAYS,
    });
    expect(() => parseArgs([])).toThrow("--out-dir is required");
    expect(() => parseArgs(["--out-dir"])).toThrow("expects a directory");
    expect(() => parseArgs(["--out-dir", "--days"])).toThrow(
      "expects a directory",
    );
  });

  it("bounds --days", () => {
    expect(parseArgs(["--out-dir", "d", "--days", "14"]).days).toBe(14);
    for (const bad of ["0", "-1", "1.5", "x", String(MAX_LOOKBACK_DAYS + 1)]) {
      expect(() => parseArgs(["--out-dir", "d", "--days", bad])).toThrow(
        "--days expects",
      );
    }
  });

  it("refuses anything else, --apply included", () => {
    // There is nothing to apply; accepting the flag would imply there was.
    expect(() => parseArgs(["--out-dir", "d", "--apply"])).toThrow(
      "unknown argument: --apply",
    );
  });
});

describe("classifyTarget", () => {
  it("returns a class and never any part of the URL", () => {
    expect(classifyTarget("mysql://u:secret@127.0.0.1:3306/db")).toBe("local");
    expect(classifyTarget("mysql://u:secret@localhost/db")).toBe("local");
    expect(
      classifyTarget("mysql://u:secret@aws.connect.psdb.cloud/db?sslaccept=1"),
    ).toBe("planetscale");
    expect(classifyTarget("mysql://u:secret@db.example.com/db")).toBe("other");
    expect(classifyTarget(undefined)).toBe("other");
    expect(classifyTarget("not a url")).toBe("other");
  });
});

describe("the aggregate-only validator", () => {
  it("accepts a capture made of counts and allow-listed metadata", () => {
    expect(validateBaseline(sampleBaseline(NOW))).toEqual([]);
  });

  it.each([
    [
      "an email in a metadata field",
      (b: Baseline) => {
        (b.metadata as Record<string, unknown>).target = "someone@example.com";
      },
    ],
    [
      "an id in place of a count",
      (b: Baseline) => {
        (b.current as Record<string, unknown>).countedUsers =
          "clx0abc123def456ghi789jkl";
      },
    ],
    [
      "an id as an extra field",
      (b: Baseline) => {
        (b.current as Record<string, unknown>).userId = 1;
      },
    ],
    [
      "an id as a map key",
      (b: Baseline) => {
        (b.current.searchOn as Record<string, number>)[
          "clx0abc123def456ghi789jkl"
        ] = 1;
      },
    ],
    [
      "an email in a date list",
      (b: Baseline) => {
        b.metadata.missingCollectionDates.push("someone@example.com");
      },
    ],
    [
      "free text in a note",
      (b: Baseline) => {
        b.notes.series = "a message body";
      },
    ],
    [
      "a boolean",
      (b: Baseline) => {
        (b.current as Record<string, unknown>).onboardedUsers = true;
      },
    ],
    [
      "a null",
      (b: Baseline) => {
        (b.current as Record<string, unknown>).onboardedUsers = null;
      },
    ],
    [
      "a negative count",
      (b: Baseline) => {
        b.current.onboardedUsers = -1;
      },
    ],
    [
      "a date that is not a date",
      (b: Baseline) => {
        b.series.daily[0].date = "2026-02-30";
      },
    ],
    [
      "a timestamp that is not UTC ISO",
      (b: Baseline) => {
        b.metadata.capturedAt = "Mon Dec 07 2026";
      },
    ],
  ])("rejects %s", (_label, corrupt) => {
    const baseline = sampleBaseline(NOW);
    corrupt(baseline);
    expect(findNonAggregateLeaves(baseline)).not.toEqual([]);
    expect(validateBaseline(baseline)).not.toEqual([]);
  });

  it("never echoes the offending value in a finding", () => {
    const baseline = sampleBaseline(NOW);
    (baseline.current as Record<string, unknown>)["someone@example.com"] = 1;
    (baseline.metadata as Record<string, unknown>).target = "other@example.com";
    const findings = findNonAggregateLeaves(baseline).join("\n");
    expect(findings).not.toContain("example.com");
  });

  it("rejects a file from another schema version", () => {
    const baseline = sampleBaseline(NOW);
    baseline.metadata.schemaVersion = SCHEMA_VERSION + 1;
    expect(validateBaseline(baseline)).toContain(
      `schemaVersion is not ${SCHEMA_VERSION}`,
    );
  });

  it("rejects a file missing a required part", () => {
    const baseline = sampleBaseline(NOW) as Partial<Baseline>;
    delete baseline.current;
    expect(validateBaseline(baseline)).toContain("current is missing");
    expect(validateBaseline([])).toEqual(["not a JSON object"]);
  });
});

describe("lookbackPeriods", () => {
  it("covers complete days and complete Monday weeks before today", () => {
    // Monday 2026-03-09, the day after the spring transition.
    const periods = lookbackPeriods("2026-03-09", 7);
    expect(periods.dailyDates).toEqual([
      "2026-03-02",
      "2026-03-03",
      "2026-03-04",
      "2026-03-05",
      "2026-03-06",
      "2026-03-07",
      "2026-03-08",
    ]);
    expect(periods.weekStarts).toEqual(["2026-03-02"]);
    expect(periods.range.gte.toISOString()).toBe("2026-03-02T05:00:00.000Z");
    expect(periods.range.lt.toISOString()).toBe("2026-03-09T04:00:00.000Z");
  });

  it("reaches back to the earlier of the first day and the first week", () => {
    // Wednesday: the oldest complete week starts before the oldest day.
    const periods = lookbackPeriods("2026-12-09", 8);
    expect(periods.dailyDates[0]).toBe("2026-12-01");
    expect(periods.weekStarts).toEqual(["2026-11-23", "2026-11-30"]);
    expect(periods.earliest).toBe("2026-11-23");
    expect(periods.range.gte.toISOString()).toBe("2026-11-23T05:00:00.000Z");
  });
});

describe("bucketSeries", () => {
  it("buckets by Boston day and Monday week, not by UTC", () => {
    const series = bucketSeries(
      ["2026-11-01", "2026-11-02"],
      ["2026-10-26", "2026-11-02"],
      {
        signups: [
          // Sunday 23:30 EST: the 1st, and the week of 26 October.
          new Date("2026-11-02T04:30:00.000Z"),
          // Monday 00:00 EST: the 2nd, and a new week.
          new Date("2026-11-02T05:00:00.000Z"),
        ],
        requestsCreated: [new Date("2026-11-02T06:00:00.000Z")],
        // Outside both series: counted nowhere.
        mixedRoleGroupsCreated: [new Date("2026-10-01T12:00:00.000Z")],
      },
    );
    expect(series.daily).toEqual([
      {
        date: "2026-11-01",
        signups: 1,
        requestsCreated: 0,
        mixedRoleGroupsCreated: 0,
      },
      {
        date: "2026-11-02",
        signups: 1,
        requestsCreated: 1,
        mixedRoleGroupsCreated: 0,
      },
    ]);
    expect(series.weekly).toEqual([
      {
        weekStart: "2026-10-26",
        signups: 1,
        requestsCreated: 0,
        mixedRoleGroupsCreated: 0,
      },
      {
        weekStart: "2026-11-02",
        signups: 1,
        requestsCreated: 1,
        mixedRoleGroupsCreated: 0,
      },
    ]);
  });
});

describe("findMissingDates", () => {
  it("lists every date between the first capture and yesterday with no file", () => {
    expect(
      findMissingDates(["2026-12-01", "2026-12-04", "2026-12-07"], TODAY),
    ).toEqual(["2026-12-02", "2026-12-03", "2026-12-05", "2026-12-06"]);
  });

  it("reports nothing before the first capture, or for today", () => {
    expect(findMissingDates([], TODAY)).toEqual([]);
    expect(findMissingDates(["2026-12-07"], TODAY)).toEqual([]);
    expect(findMissingDates(["2026-12-06"], TODAY)).toEqual(["2026-12-07"]);
  });

  it("crosses a DST transition without skipping or repeating a date", () => {
    expect(findMissingDates(["2026-10-31"], "2026-11-03")).toEqual([
      "2026-11-01",
      "2026-11-02",
    ]);
  });
});

describe("runCapture", () => {
  it("writes one capture with mode 0600 in a directory created 0700", async () => {
    const outDir = path.join(tempRoot, "new", "captures");
    const result = await run(outDir);

    expect(result.exitCode).toBe(0);
    expect(result.outcome).toBe("captured");
    const file = path.join(fs.realpathSync(outDir), captureFileName(TODAY));
    expect(result.file).toBe(file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(outDir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(
      sampleBaseline(NOW),
    );
    // The path is printed; no temp file is left beside it.
    expect(result.lines).toContain(file);
    expect(fs.readdirSync(outDir)).toEqual([captureFileName(TODAY)]);
  });

  it("is idempotent: a second run the same day changes nothing and queries nothing", async () => {
    const outDir = path.join(tempRoot, "captures");
    await run(outDir);
    const file = path.join(fs.realpathSync(outDir), captureFileName(TODAY));
    const before = fs.readFileSync(file);
    const mtime = fs.statSync(file).mtimeMs;

    // Later the same Boston day, with different numbers on offer.
    const second = await run(outDir, {
      now: new Date("2026-12-09T03:00:00.000Z"),
      collect: async (now, missing) => {
        const baseline = sampleBaseline(now, missing);
        baseline.current.countedUsers = 999;
        return baseline;
      },
    });

    expect(second.exitCode).toBe(0);
    expect(second.outcome).toBe("already-captured");
    expect(second.collectCalls).toBe(0);
    expect(second.lines).toContain(`already captured at ${NOW.toISOString()}`);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
  });

  it("refuses to overwrite a corrupt capture, and leaves it untouched", async () => {
    const outDir = path.join(tempRoot, "captures");
    fs.mkdirSync(outDir);
    const file = path.join(outDir, captureFileName(TODAY));
    fs.writeFileSync(file, "{ not json");

    const result = await run(outDir);

    expect(result.exitCode).toBe(1);
    expect(result.outcome).toBe("invalid-existing");
    expect(result.collectCalls).toBe(0);
    expect(result.lines.join("\n")).toMatch(
      /not valid JSON[\s\S]*not been overwritten/,
    );
    expect(fs.readFileSync(file, "utf8")).toBe("{ not json");
  });

  it("refuses to overwrite a capture that parses but does not validate", async () => {
    const outDir = path.join(tempRoot, "captures");
    const stray = sampleBaseline(NOW);
    (stray.metadata as Record<string, unknown>).target = "someone@example.com";
    writeCapture(outDir, TODAY, stray);
    const before = fs.readFileSync(path.join(outDir, captureFileName(TODAY)));

    const result = await run(outDir);

    expect(result.exitCode).toBe(1);
    expect(result.outcome).toBe("invalid-existing");
    expect(
      fs.readFileSync(path.join(outDir, captureFileName(TODAY))).equals(before),
    ).toBe(true);
  });

  it("reports and records the dates missing since the first capture", async () => {
    const outDir = path.join(tempRoot, "captures");
    writeCapture(outDir, "2026-12-01", forDate("2026-12-01"));
    writeCapture(outDir, "2026-12-04", forDate("2026-12-04"));
    // Present but corrupt: the day was not recorded, so it is a gap.
    fs.writeFileSync(path.join(outDir, captureFileName("2026-12-06")), "oops");

    const result = await run(outDir);

    const expected = [
      "2026-12-02",
      "2026-12-03",
      "2026-12-05",
      "2026-12-06",
      "2026-12-07",
    ];
    expect(result.lines).toContain(
      `missing collection dates (5): ${expected.join(", ")}`,
    );
    expect(result.lines).toContain(
      `warning: ${captureFileName("2026-12-06")} exists but is not a valid capture`,
    );
    const written = JSON.parse(
      fs.readFileSync(path.join(outDir, captureFileName(TODAY)), "utf8"),
    ) as Baseline;
    expect(written.metadata.missingCollectionDates).toEqual(expected);
  });

  it("still reports gaps on a run that finds today already captured", async () => {
    const outDir = path.join(tempRoot, "captures");
    writeCapture(outDir, "2026-12-05", forDate("2026-12-05"));
    writeCapture(outDir, TODAY, sampleBaseline(NOW));

    const result = await run(outDir);

    expect(result.outcome).toBe("already-captured");
    expect(result.lines).toContain(
      "missing collection dates (2): 2026-12-06, 2026-12-07",
    );
  });

  it("refuses an out-dir inside a git working tree, before creating it", async () => {
    const fakeRepo = path.join(tempRoot, "repo");
    fs.mkdirSync(path.join(fakeRepo, ".git"), { recursive: true });
    const outDir = path.join(fakeRepo, "nested", "captures");

    const result = await run(outDir);

    expect(result.exitCode).toBe(1);
    expect(result.outcome).toBe("refused");
    expect(result.collectCalls).toBe(0);
    expect(fs.existsSync(path.join(fakeRepo, "nested"))).toBe(false);
  });

  it("refuses this repository itself", async () => {
    const outDir = path.join(REPO_ROOT, "analytics-baseline-should-not-exist");

    const result = await run(outDir);

    expect(result.outcome).toBe("refused");
    expect(fs.existsSync(outDir)).toBe(false);
  });

  it("refuses a symlink that leads into a repository", async () => {
    const fakeRepo = path.join(tempRoot, "repo");
    fs.mkdirSync(path.join(fakeRepo, ".git"), { recursive: true });
    const link = path.join(tempRoot, "innocent");
    fs.symlinkSync(fakeRepo, link);

    const result = await run(path.join(link, "captures"));

    expect(result.outcome).toBe("refused");
    expect(fs.existsSync(path.join(fakeRepo, "captures"))).toBe(false);
  });

  it("refuses to write a capture that fails its own validation", async () => {
    const outDir = path.join(tempRoot, "captures");
    await expect(
      run(outDir, {
        collect: async (now) => {
          const baseline = sampleBaseline(now);
          (baseline.current as Record<string, unknown>).countedUsers =
            "someone@example.com";
          return baseline;
        },
      }),
    ).rejects.toThrow("failed its own validation");
    expect(fs.readdirSync(outDir)).toEqual([]);
  });
});

describe("writeNoClobber", () => {
  it("never replaces an existing file, and cleans up after itself", () => {
    const file = path.join(tempRoot, captureFileName(TODAY));
    expect(writeNoClobber(file, "first\n")).toBe("written");
    expect(writeNoClobber(file, "second\n")).toBe("exists");
    expect(fs.readFileSync(file, "utf8")).toBe("first\n");
    expect(fs.readdirSync(tempRoot)).toEqual([captureFileName(TODAY)]);
  });

  it("writes 0600 whatever the umask", () => {
    const previous = process.umask(0o000);
    try {
      const file = path.join(tempRoot, captureFileName(TODAY));
      writeNoClobber(file, "{}\n");
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previous);
    }
  });
});

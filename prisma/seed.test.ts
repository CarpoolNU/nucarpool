import { readFileSync } from "fs";
import { join } from "path";
import {
  checkSeedIntegrity,
  deleteAllData,
  seedCommunityCategories,
  SEED_DELETE_ORDER,
  SeedExpectation,
  SeedSnapshot,
  type SeedDeleteClient,
} from "./seed";
import { SeedGuardError } from "../src/utils/seedGuard";
import { COMMUNITY_CATEGORIES } from "./communityCategories";

/**
 * Safety regressions for the destructive half of the seed.
 *
 * `prisma/seed.ts` empties every table in `SEED_DELETE_ORDER`, plus the
 * `_Favorites` join table. The guard in `main()` is not the thing
 * under test here — `src/utils/seedGuard.test.ts` covers which targets are
 * refused — this file covers the property that matters after that decision is
 * made: **a refusal must reach zero deletes**, including when `deleteAllData`
 * is called directly rather than through `main()`.
 *
 * That is testable only because `deleteAllData` takes an injectable client. A
 * recording fake proves the delegates were never touched, which no assertion
 * against a real `PrismaClient` could do without a database to point it at —
 * and pointing one at a remote database to prove it stays untouched is exactly
 * the thing this guard exists to prevent.
 *
 * Importing this module runs no seed: `seed.ts` only calls `main()` under
 * `require.main === module`.
 */

const REMOTE_URLS = {
  "PlanetScale main":
    "mysql://main-user:not-a-real-password@aws.connect.psdb.cloud/nucarpool?sslaccept=strict",
  "PlanetScale staging":
    "mysql://staging-user:not-a-real-password@aws.connect.psdb.cloud/nucarpool-staging?sslaccept=strict",
  "an arbitrary remote host": "mysql://u:p@db.internal.example.com:3306/app",
  "a malformed URL": "not a url",
} as const;

const LOCAL_URLS = {
  localhost: "mysql://root:password@localhost:3306/nucoop",
  "127.0.0.1": "mysql://root:password@127.0.0.1:3306/nucoop",
  "::1": "mysql://root:password@[::1]:3306/nucoop",
  "the Compose service name": "mysql://root:password@mysql:3306/nucoop",
  "the Compose container name":
    "mysql://root:password@mysql-on-docker:3306/nucoop",
} as const;

/** A client that records every destructive call instead of making one. */
const recordingClient = () => {
  const deletes: string[] = [];
  const raw: string[] = [];

  const client = {
    $executeRawUnsafe: async (query: string) => {
      raw.push(query);
      return 0;
    },
  } as unknown as SeedDeleteClient & {
    $executeRawUnsafe: (query: string) => Promise<number>;
  };

  for (const model of SEED_DELETE_ORDER) {
    (client as unknown as Record<string, unknown>)[model] = {
      deleteMany: async () => {
        deletes.push(model);
        return { count: 0 };
      },
    };
  }

  return { client, deletes, raw };
};

describe("deleteAllData — the guard is on the primitive, not just the caller", () => {
  it.each(Object.entries(REMOTE_URLS))(
    "refuses %s and issues no delete at all",
    async (_name, url) => {
      const { client, deletes, raw } = recordingClient();

      await expect(
        deleteAllData(client, { DATABASE_URL: url }),
      ).rejects.toBeInstanceOf(SeedGuardError);

      // The assertion this file exists for. Not "the rows survived" — nothing
      // was even asked to delete them.
      expect(deletes).toEqual([]);
      expect(raw).toEqual([]);
    },
  );

  it("refuses a missing DATABASE_URL and issues no delete", async () => {
    const { client, deletes, raw } = recordingClient();

    await expect(deleteAllData(client, {})).rejects.toBeInstanceOf(
      SeedGuardError,
    );

    expect(deletes).toEqual([]);
    expect(raw).toEqual([]);
  });

  it("ignores the removed SEED_ALLOW_REMOTE override", async () => {
    // A stale value in a shell or a .env must not reopen the path the removal
    // closed.
    const { client, deletes } = recordingClient();

    await expect(
      deleteAllData(client, {
        DATABASE_URL: REMOTE_URLS["PlanetScale main"],
        SEED_ALLOW_REMOTE: "1",
      }),
    ).rejects.toBeInstanceOf(SeedGuardError);

    expect(deletes).toEqual([]);
  });

  it.each(Object.entries(LOCAL_URLS))("allows %s", async (_name, url) => {
    const { client, deletes } = recordingClient();

    await deleteAllData(client, { DATABASE_URL: url });

    expect(deletes).toEqual([...SEED_DELETE_ORDER]);
  });

  it("deletes in exactly the documented order", async () => {
    // SEED_DELETE_ORDER is the only source of truth, and this proves the loop
    // follows it rather than a second hand-written sequence beside it.
    const { client, deletes } = recordingClient();

    await deleteAllData(client, { DATABASE_URL: LOCAL_URLS.localhost });

    expect(deletes).toEqual([
      "communityReport",
      "communitySavedPost",
      "communityPostVote",
      "communityComment",
      "communityPost",
      "communityProfile",
      "communityCategory",
      "communityActionBudget",
      "report",
      "block",
      "request",
      "message",
      "conversation",
      "carpoolSearch",
      "location",
      "carpoolGroup",
      "carpoolPairing",
      "messageContact",
      "adminAuditLog",
      "emailSendBudget",
      "reportDigestDelivery",
      "account",
      "session",
      "user",
    ]);
  });

  // `admin_audit_log`, `carpool_pairing` and `email_send_budget` declare no
  // relation to `User`, so no cascade — emulated or otherwise — reaches them,
  // and a re-seed would leave their rows behind pointing at deleted users.
  // Nothing but this list deletes them, which is why the assertion is on the
  // list. `carpool_pairing` holds denormalised ids by design, precisely so it
  // outlives the rows it names, which is what puts it in this group.
  it.each([
    "adminAuditLog",
    "carpoolPairing",
    "messageContact",
    "emailSendBudget",
  ])(
    "deletes %s, which has no relation to User to cascade from",
    async (model) => {
      const { client, deletes } = recordingClient();

      await deleteAllData(client, { DATABASE_URL: LOCAL_URLS.localhost });

      expect(deletes).toContain(model);
      expect(deletes.indexOf(model)).toBeLessThan(deletes.indexOf("user"));
    },
  );

  it("deletes account and session explicitly rather than via the cascade", async () => {
    // Both declare `onDelete: Cascade`, so `user.deleteMany` would remove them
    // anyway. Listed for the reason `block` is: what this list says and what
    // gets deleted stay the same. It also reaches a row whose user is already
    // gone, which the cascade cannot.
    const { client, deletes } = recordingClient();

    await deleteAllData(client, { DATABASE_URL: LOCAL_URLS.localhost });

    expect(deletes.indexOf("account")).toBeLessThan(deletes.indexOf("user"));
    expect(deletes.indexOf("session")).toBeLessThan(deletes.indexOf("user"));
  });

  it("clears the favorites join table before deleting users", async () => {
    // Prisma generates no model for an implicit m2m join table, so it cannot
    // appear in SEED_DELETE_ORDER and is cleared with one statement. It has to
    // happen while the users on either end still exist to be unambiguous.
    const { client, raw } = recordingClient();

    await deleteAllData(client, { DATABASE_URL: LOCAL_URLS.localhost });

    expect(raw).toEqual(["DELETE FROM `_Favorites`"]);
  });
});

/**
 * The failure this guards against is not a wrong delete but a **missing**
 * one, and no assertion about the tables in `SEED_DELETE_ORDER` can catch the
 * table that is not in it. A model added to the schema after this list, and
 * declaring no relation to `User`, is reached by nothing: not the list, not an
 * emulated cascade, not a test.
 *
 * This compares the list against `schema.prisma` itself, so the next model
 * added without a decision about the wipe fails here rather than quietly
 * surviving a re-seed. `VerificationToken` is the sole allowed exclusion and
 * is named here deliberately: adding a model to this set is the decision, and
 * it has to be made in a diff someone reads.
 */
describe("SEED_DELETE_ORDER covers the schema", () => {
  /** Prisma names a delegate after its model with the first letter lowered. */
  const delegateName = (model: string) =>
    model.charAt(0).toLowerCase() + model.slice(1);

  /**
   * Models the seed deliberately leaves alone.
   *
   * `VerificationToken` has no `userId` and no relation to anything — it is
   * keyed by `identifier`/`token` and holds short-lived tokens for NextAuth's
   * email provider, which this app does not configure. There is nothing for a
   * re-seed to orphan.
   */
  const DELIBERATELY_NOT_CLEARED = ["verificationToken"];

  const schemaModels = () => {
    const schema = readFileSync(join(__dirname, "schema.prisma"), "utf8");
    const names = [...schema.matchAll(/^model\s+(\w+)\s*\{/gm)].map((m) =>
      delegateName(m[1]),
    );
    // A regex that matched nothing — or that stopped matching after a
    // reformat of `schema.prisma` — would make every assertion below vacuously
    // true, so the fixture asserts itself first. Named models rather than a
    // count: a count passes whatever the regex actually found, and these two
    // are the ends of the question this block decides.
    expect(names).toContain("user");
    expect(names).toContain("verificationToken");
    return names;
  };

  it("clears every model except the documented exclusions", () => {
    const missing = schemaModels().filter(
      (model) =>
        !SEED_DELETE_ORDER.includes(model as never) &&
        !DELIBERATELY_NOT_CLEARED.includes(model),
    );

    expect(missing).toEqual([]);
  });

  it("lists no model the schema does not declare", () => {
    // The other direction: a rename in `schema.prisma` that left this tuple
    // behind would be a `deleteMany` on `undefined` at seed time.
    const models = schemaModels();

    expect(
      SEED_DELETE_ORDER.filter((model) => !models.includes(model)),
    ).toEqual([]);
  });

  it("names only exclusions the schema still declares", () => {
    // Keeps the allow-list from outliving the model it excuses.
    const models = schemaModels();

    expect(
      DELIBERATELY_NOT_CLEARED.filter((model) => !models.includes(model)),
    ).toEqual([]);
  });

  it("does not excuse a model it also clears", () => {
    // The two lists are answers to the same question, so an entry in both is a
    // contradiction — and the cheap way to silence the coverage test above is
    // to add the model to the allow-list rather than to the wipe. This makes
    // that visible when the model is in fact already cleared; when it is not,
    // nothing but review can catch it, which is why the exclusion is one
    // named entry with a reason rather than a pattern.
    expect(
      DELIBERATELY_NOT_CLEARED.filter((model) =>
        SEED_DELETE_ORDER.includes(model as never),
      ),
    ).toEqual([]);
  });
});

/**
 * The seeded graph is built by hand across four `prisma.create` calls per
 * request, on a schema where `relationMode = "prisma"` means the database
 * enforces none of it. These exercise the checker on deliberately broken
 * fixtures, because a validation that has never failed is not known to work.
 */
describe("checkSeedIntegrity", () => {
  const expectation: SeedExpectation = {
    users: 2,
    groups: 1,
    messagesPerRequest: 2,
    locationsPerUser: 2,
  };

  /**
   * The same shape as {@link SeedSnapshot} with the arrays mutable, so a case
   * can break one field of an otherwise valid fixture in place.
   */
  type MutableSnapshot = {
    -readonly [K in keyof SeedSnapshot]: SeedSnapshot[K][number][];
  };

  /** A minimal fixture with the shape the real seed produces. */
  const consistent = (): MutableSnapshot => ({
    users: [{ id: "0" }, { id: "1" }],
    requests: [
      { id: "r0", fromUserId: "0", toUserId: "1", conversationId: "c0" },
      { id: "r1", fromUserId: "1", toUserId: "0", conversationId: "c1" },
    ],
    conversations: [
      { id: "c0", requestId: "r0" },
      { id: "c1", requestId: "r1" },
    ],
    messages: [
      { id: "m0", conversationId: "c0", userId: "0" },
      { id: "m1", conversationId: "c0", userId: "1" },
      { id: "m2", conversationId: "c1", userId: "1" },
      { id: "m3", conversationId: "c1", userId: "0" },
    ],
    searches: [
      {
        id: "s0",
        userId: "0",
        homeLocationId: "l0",
        companyLocationId: "l1",
        carpoolId: "g0",
      },
      {
        id: "s1",
        userId: "1",
        homeLocationId: "l2",
        companyLocationId: "l3",
        carpoolId: null,
      },
    ],
    locations: [{ id: "l0" }, { id: "l1" }, { id: "l2" }, { id: "l3" }],
    groups: [{ id: "g0" }],
  });

  it("reports nothing for a consistent fixture", () => {
    expect(checkSeedIntegrity(consistent(), expectation)).toEqual([]);
  });

  it("catches a self-request", () => {
    const snapshot = consistent();
    snapshot.requests[0].toUserId = snapshot.requests[0].fromUserId;

    expect(checkSeedIntegrity(snapshot, expectation)).toContain(
      "request r0 has the same user on both ends",
    );
  });

  it("catches a request that was never back-linked to its conversation", () => {
    // The failure `requests.me` and the unread badge would hit: both read the
    // thread through `Request.conversationId`.
    const snapshot = consistent();
    snapshot.requests[0].conversationId = null;

    expect(checkSeedIntegrity(snapshot, expectation)).toContain(
      "request r0 was not back-linked to its conversation",
    );
  });

  it("catches the two links disagreeing", () => {
    const snapshot = consistent();
    snapshot.requests[0].conversationId = "c1";

    expect(checkSeedIntegrity(snapshot, expectation)).toContain(
      "request r0 and conversation c0 disagree about their link",
    );
  });

  it("catches an orphan conversation", () => {
    // The exact defect class behind production's 620.
    const snapshot = consistent();
    snapshot.conversations.push({ id: "ghost", requestId: "gone" });

    expect(checkSeedIntegrity(snapshot, expectation)).toContain(
      "conversation ghost is orphaned — its request does not exist",
    );
  });

  it("catches an orphan message", () => {
    const snapshot = consistent();
    snapshot.messages.push({
      id: "stray",
      conversationId: "gone",
      userId: "0",
    });

    expect(checkSeedIntegrity(snapshot, expectation)).toContain(
      "message stray is orphaned — its conversation does not exist",
    );
  });

  it("catches a carpool search whose user was not seeded", () => {
    const snapshot = consistent();
    snapshot.searches[0].userId = "99";

    expect(checkSeedIntegrity(snapshot, expectation)).toContain(
      "carpool_search s0 is orphaned — its user does not exist",
    );
  });

  it("catches a carpool search pointing at a missing location", () => {
    const snapshot = consistent();
    snapshot.searches[0].homeLocationId = "gone";

    expect(checkSeedIntegrity(snapshot, expectation)).toContain(
      "carpool_search s0 points at a missing home location",
    );
  });

  it("catches a carpool search pointing at a missing group", () => {
    const snapshot = consistent();
    snapshot.searches[0].carpoolId = "gone";

    expect(checkSeedIntegrity(snapshot, expectation)).toContain(
      "carpool_search s0 points at a group that does not exist",
    );
  });

  it("accepts a carpool search in no group at all", () => {
    // Null is the ordinary case — only 40 of the seeded users get a group.
    const snapshot = consistent();
    snapshot.searches[0].carpoolId = null;

    expect(checkSeedIntegrity(snapshot, expectation)).toEqual([]);
  });

  it("catches a location nothing points at", () => {
    const snapshot = consistent();
    snapshot.locations.push({ id: "spare" });

    const problems = checkSeedIntegrity(snapshot, expectation);
    expect(problems).toContain(
      "location spare is orphaned — no carpool_search points at it",
    );
  });

  // A seed that silently produced fewer rows than the fixture describes is the
  // failure these counts exist for — a partial run that looked successful.
  it.each([
    ["user rows", (s: MutableSnapshot) => s.users.pop()],
    ["request rows", (s: MutableSnapshot) => s.requests.pop()],
    ["conversation rows", (s: MutableSnapshot) => s.conversations.pop()],
    ["message rows", (s: MutableSnapshot) => s.messages.pop()],
    ["carpool_search rows", (s: MutableSnapshot) => s.searches.pop()],
    ["location rows", (s: MutableSnapshot) => s.locations.pop()],
    ["group rows", (s: MutableSnapshot) => s.groups.pop()],
  ])("catches a short count of %s", (label, drop) => {
    const snapshot = consistent();
    drop(snapshot);

    expect(
      checkSeedIntegrity(snapshot, expectation).some((problem) =>
        problem.includes(label),
      ),
    ).toBe(true);
  });
});

describe("seedCommunityCategories", () => {
  /**
   * A local database should hold the categories a deployed one does, and it
   * does only if the seed reads the same list the provisioning script does
   * (SCRUM-750). This pins that it inserts that list exactly, with nothing
   * added and nothing dropped.
   */
  it("inserts the provisioning script's list, exactly", async () => {
    const createMany = jest.fn(async () => ({ count: 0 }));

    await seedCommunityCategories({
      communityCategory: { createMany },
    } as unknown as Parameters<typeof seedCommunityCategories>[0]);

    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany).toHaveBeenCalledWith({ data: COMMUNITY_CATEGORIES });
  });
});

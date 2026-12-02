import { CommunityBudgetAction } from "@prisma/client";
import { integrationPrisma } from "../../../testing/integrationDatabase";
import { seedUser } from "../testing/dbFixtures";
import { budgetWindowStart, HOUR_MS } from "./policy";
import { PrismaBudgetRepository } from "./prismaBudgetRepository";

/**
 * The Community action budget's claim and refund, against a real MySQL.
 *
 * `PrismaBudgetRepository` is a port of `emailBudget.ts`, whose
 * compare-and-swap `emailBudget.db.test.ts` proved against MySQL. This copy
 * had never run against MySQL. It differs in two ways a fake cannot check:
 *
 *   - a three-column primary key, `(user_id, action, window_start)`, so
 *     `action` has to appear in every statement. Leave it out of a `WHERE`
 *     and one action's usage spends another action's budget;
 *   - raw column names, which `@map` does not cover. A wrong name is a
 *     runtime SQL error and nothing earlier.
 *
 * The cases follow the doc comment's four rules. Exactly `limit` concurrent
 * claims succeed because the cap is in the `WHERE` and InnoDB serialises the
 * `UPDATE`s on the row lock. The first-claim race does not double-insert,
 * because the `INSERT … ON DUPLICATE KEY UPDATE` is a no-op for the loser.
 * And refunds are floored at zero.
 *
 * As in `engagement.db.test.ts`, no barrier forces the interleaving: one
 * `Promise.all` starts every racer before any can finish. If the pool
 * serialised them anyway, the invariants asserted here would still have to
 * hold. That is the property under test.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`. The harness
 * truncates every table before each test, so every fixture is built in the
 * test body.
 */

const prisma = integrationPrisma();

const repository = () => new PrismaBudgetRepository(prisma);

/** Small enough to reach quickly, and large enough that an off-by-one shows. */
const LIMIT = 5;

/** Well past the cap, so overshoot cannot hide inside it. */
const RACERS = LIMIT * 4;

const ACTION = CommunityBudgetAction.POST_CREATE;
const OTHER_ACTION = CommunityBudgetAction.COMMENT_CREATE;

/** A fixed, already-floored window, so a run near an hour boundary cannot split. */
const WINDOW = budgetWindowStart(new Date("2026-11-30T14:37:12.000Z"), HOUR_MS);

/** The stored count for one bucket, or `null` when no row exists. */
const storedCount = async (
  userId: string,
  action: CommunityBudgetAction = ACTION,
  windowStart: Date = WINDOW,
): Promise<number | null> => {
  const row = await prisma.communityActionBudget.findUnique({
    where: { userId_action_windowStart: { userId, action, windowStart } },
  });
  return row?.count ?? null;
};

/** A bucket written directly, so a test can start from a chosen count. */
const seedBucket = (
  userId: string,
  count: number,
  action: CommunityBudgetAction = ACTION,
) =>
  prisma.communityActionBudget.create({
    data: { userId, action, windowStart: WINDOW, count },
  });

const race = <T>(n: number, run: (i: number) => Promise<T>): Promise<T[]> =>
  Promise.all(Array.from({ length: n }, (_, i) => run(i)));

const claimedCount = (claims: { claimed: boolean }[]) =>
  claims.filter((c) => c.claimed).length;

describe("claim is a compare-and-swap at the cap", () => {
  /**
   * The first-claim race. No row exists, so every racer runs the `INSERT`
   * against the same missing key. One inserts, the rest no-op on the primary
   * key, and then the `UPDATE`s serialise on the new row's lock.
   *
   * With the cap moved into an `IF()` on the assignment, the `UPDATE` matches
   * the row on every call. Prisma's MySQL driver reports matched rows, so
   * every racer would read as claimed.
   */
  it("admits exactly the limit when many callers race on a fresh window", async () => {
    const user = await seedUser(prisma);
    expect(await storedCount(user.id)).toBeNull();

    const claims = await race(RACERS, () =>
      repository().claim(user.id, ACTION, WINDOW, LIMIT),
    );

    expect(claimedCount(claims)).toBe(LIMIT);

    // One bucket, holding exactly the limit. Not limit plus overshoot, and not
    // a second row from a racing insert.
    const rows = await prisma.communityActionBudget.findMany({
      where: { userId: user.id },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.count).toBe(LIMIT);
  });

  it("admits exactly one when the bucket is one short of the limit", async () => {
    const user = await seedUser(prisma);
    await seedBucket(user.id, LIMIT - 1);

    const claims = await race(RACERS, () =>
      repository().claim(user.id, ACTION, WINDOW, LIMIT),
    );

    expect(claimedCount(claims)).toBe(1);
    expect(await storedCount(user.id)).toBe(LIMIT);
  });

  it("refuses every claim on a spent bucket and leaves it unchanged", async () => {
    const user = await seedUser(prisma);
    await seedBucket(user.id, LIMIT);

    const claims = await race(RACERS, () =>
      repository().claim(user.id, ACTION, WINDOW, LIMIT),
    );

    expect(claimedCount(claims)).toBe(0);
    expect(await storedCount(user.id)).toBe(LIMIT);
  });

  it("admits the limit and then refuses, sequentially", async () => {
    const user = await seedUser(prisma);

    const outcomes: boolean[] = [];
    for (let i = 0; i < LIMIT + 3; i++) {
      outcomes.push(
        (await repository().claim(user.id, ACTION, WINDOW, LIMIT)).claimed,
      );
    }

    // The refusals are the tail, not scattered through.
    expect(outcomes).toEqual([
      ...Array<boolean>(LIMIT).fill(true),
      false,
      false,
      false,
    ]);
  });
});

describe("each action and each window has its own bucket", () => {
  /**
   * The test that would fail if `action` were missing from the claim's
   * `WHERE`. Without it, the `UPDATE` matches every bucket the user has in the
   * window, so the second action's claim would also increment the first.
   *
   * Claiming the first action to its cap first would not catch that. A bucket
   * at the cap no longer matches `count < limit`, so the extra increment has
   * nothing to land on. Both buckets have to sit below the cap.
   */
  it("does not move one action's count when another action is claimed", async () => {
    const user = await seedUser(prisma);

    await repository().claim(user.id, ACTION, WINDOW, LIMIT);
    await repository().claim(user.id, OTHER_ACTION, WINDOW, LIMIT);

    expect(await storedCount(user.id, ACTION)).toBe(1);
    expect(await storedCount(user.id, OTHER_ACTION)).toBe(1);
  });

  it("still admits another action when one action's budget is spent", async () => {
    const user = await seedUser(prisma);
    await seedBucket(user.id, LIMIT, ACTION);

    const claim = await repository().claim(
      user.id,
      OTHER_ACTION,
      WINDOW,
      LIMIT,
    );

    expect(claim.claimed).toBe(true);
    expect(await storedCount(user.id, ACTION)).toBe(LIMIT);
    expect(await storedCount(user.id, OTHER_ACTION)).toBe(1);
  });

  /**
   * Both actions racing at once. Each must get exactly its own limit. A
   * statement that ignored `action` would let the two share increments, so
   * neither total would come out at the limit.
   */
  it("admits exactly the limit per action when two actions race in one window", async () => {
    const user = await seedUser(prisma);

    const claims = await race(RACERS * 2, (i) => {
      const action = i % 2 === 0 ? ACTION : OTHER_ACTION;
      return repository()
        .claim(user.id, action, WINDOW, LIMIT)
        .then((claim) => ({ action, claimed: claim.claimed }));
    });

    expect(claimedCount(claims.filter((c) => c.action === ACTION))).toBe(LIMIT);
    expect(claimedCount(claims.filter((c) => c.action === OTHER_ACTION))).toBe(
      LIMIT,
    );
    expect(await storedCount(user.id, ACTION)).toBe(LIMIT);
    expect(await storedCount(user.id, OTHER_ACTION)).toBe(LIMIT);
  });

  it("does not move one action's count when another action is refunded", async () => {
    const user = await seedUser(prisma);
    await repository().claim(user.id, ACTION, WINDOW, LIMIT);
    const other = await repository().claim(
      user.id,
      OTHER_ACTION,
      WINDOW,
      LIMIT,
    );

    await other.refund();

    expect(await storedCount(user.id, ACTION)).toBe(1);
    expect(await storedCount(user.id, OTHER_ACTION)).toBe(0);
  });

  it("counts each window separately", async () => {
    const user = await seedUser(prisma);
    await seedBucket(user.id, LIMIT);
    const nextWindow = new Date(WINDOW.getTime() + HOUR_MS);

    const claim = await repository().claim(user.id, ACTION, nextWindow, LIMIT);

    expect(claim.claimed).toBe(true);
    expect(await storedCount(user.id, ACTION, WINDOW)).toBe(LIMIT);
    expect(await storedCount(user.id, ACTION, nextWindow)).toBe(1);
  });

  it("keeps one user's bucket apart from another's", async () => {
    const spender = await seedUser(prisma);
    const bystander = await seedUser(prisma);
    await seedBucket(spender.id, LIMIT);

    const claim = await repository().claim(bystander.id, ACTION, WINDOW, LIMIT);

    expect(claim.claimed).toBe(true);
    expect(await storedCount(spender.id)).toBe(LIMIT);
    expect(await storedCount(bystander.id)).toBe(1);
  });
});

describe("refund is floored at zero", () => {
  it("gives an action back", async () => {
    const user = await seedUser(prisma);
    const claim = await repository().claim(user.id, ACTION, WINDOW, LIMIT);
    expect(await storedCount(user.id)).toBe(1);

    await claim.refund();

    expect(await storedCount(user.id)).toBe(0);
  });

  /**
   * More refunds than claims, all at once. `refund` is documented as safe to
   * call once, but the floor is what stops a misuse from going further and
   * pushing the count below zero. `count` is a signed `INT`, so without
   * `count > 0` it would go negative, and the window would then admit extra
   * actions.
   *
   * The follow-up race makes that consequence part of the assertion: after
   * the refunds, the window must still admit exactly the limit.
   */
  it("never drives the count below zero under concurrent excess refunds", async () => {
    const user = await seedUser(prisma);
    const claims = await race(LIMIT, () =>
      repository().claim(user.id, ACTION, WINDOW, LIMIT),
    );
    expect(claimedCount(claims)).toBe(LIMIT);

    // Every claim refunded four times over: 4 × LIMIT refunds against LIMIT claims.
    await race(LIMIT * 4, (i) => claims[i % LIMIT]!.refund());

    expect(await storedCount(user.id)).toBe(0);

    const after = await race(RACERS, () =>
      repository().claim(user.id, ACTION, WINDOW, LIMIT),
    );
    expect(claimedCount(after)).toBe(LIMIT);
    expect(await storedCount(user.id)).toBe(LIMIT);
  });

  it("changes nothing when a refused claim is refunded", async () => {
    const user = await seedUser(prisma);
    await seedBucket(user.id, LIMIT);

    const refused = await repository().claim(user.id, ACTION, WINDOW, LIMIT);
    expect(refused.claimed).toBe(false);

    await refused.refund();

    expect(await storedCount(user.id)).toBe(LIMIT);
  });

  /**
   * The same, raced: every racer is refused past the limit and every one
   * refunds unconditionally, as `runWithClaim`'s failure path may. The
   * winners' charges must survive.
   */
  it("keeps the winners' charges when every racer refunds unconditionally", async () => {
    const user = await seedUser(prisma);

    const claims = await race(RACERS, () =>
      repository().claim(user.id, ACTION, WINDOW, LIMIT),
    );
    await Promise.all(claims.filter((c) => !c.claimed).map((c) => c.refund()));

    expect(claimedCount(claims)).toBe(LIMIT);
    expect(await storedCount(user.id)).toBe(LIMIT);
  });
});

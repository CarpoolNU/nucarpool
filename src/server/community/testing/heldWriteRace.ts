import type { PrismaClient } from "@prisma/client";

/**
 * A forced race for Community's database suites (`*.db.test.ts`): one write
 * applied and held uncommitted, a second arriving behind it.
 *
 * Moved here from `content.db.test.ts` (SCRUM-777) when
 * `reportResolution.db.test.ts` (SCRUM-774) needed the same window. It takes
 * the client as an argument for the reason `dbFixtures.ts` gives: importing
 * `integrationPrisma` here would make a truncating harness reachable from an
 * ordinary module.
 */

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A one-shot latch: `wait` resolves once `open` has been called. */
export const latch = () => {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
};

/** How long the race looks for the subject's queued statement before failing. */
export const LOCK_WAIT_DEADLINE_MS = 5_000;

/**
 * Resolves once another connection is inside an `UPDATE` or a locking read
 * (`SELECT … FOR UPDATE`), or once `settled` says the subject finished without
 * reaching one.
 *
 * While the competitor holds the row, any `UPDATE` or locking read of that row
 * cannot finish, so "a connection is executing one" means the subject is
 * queued on the lock. Locking reads count because a moderator review's first
 * statement is one (`ReportRepository.lockTarget`, SCRUM-791), and it is where
 * a review queues behind another. **The processlist, not `information_schema.innodb_trx`**: measured on
 * mysql:8.0, an autocommit `UPDATE` blocked on the row showed as `updating` in
 * the processlist and was absent from `innodb_trx` for the whole five seconds
 * it waited.
 *
 * **So the subject's first such statement must be the one that blocks.** An
 * earlier `UPDATE` of some other row is also "a connection executing an
 * `UPDATE`" for the moment it runs, and the poll can release the competitor on it, before
 * the subject reaches the held row. A subject that writes elsewhere first
 * should be narrowed to the one call that touches the held row.
 *
 * The processlist is global, which is safe only because the integration
 * project runs one suite at a time (`maxWorkers: 1`). The `REGEXP`s allow for
 * the leading and trailing whitespace a template literal sends, and anchor
 * `FOR UPDATE` at the end so a statement merely mentioning it does not count.
 *
 * Exported for the races `heldWriteRace` cannot stage, where the transaction
 * that holds the row is opened by the code under test rather than by the test:
 * `reportFiling.db.test.ts` starts a moderator's review from inside a filing's
 * hide (SCRUM-808) and uses this to learn whether the review queued.
 */
export const untilAnUpdateIsWaiting = async (
  prisma: PrismaClient,
  settled: () => boolean,
): Promise<void> => {
  const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;
  while (!settled()) {
    const [row] = await prisma.$queryRaw<Array<{ waiting: bigint }>>`
      SELECT COUNT(*) AS waiting
      FROM information_schema.PROCESSLIST
      WHERE ID <> CONNECTION_ID()
        AND COMMAND <> 'Sleep'
        AND (
          INFO REGEXP '^[[:space:]]*UPDATE'
          OR INFO REGEXP 'FOR UPDATE[[:space:]]*$'
        )
    `;
    if (Number(row?.waiting ?? 0) > 0) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `The subject neither queued on the held row nor finished within ${LOCK_WAIT_DEADLINE_MS}ms.`,
      );
    }
    await sleep(10);
  }
};

/**
 * Returns a runner that runs `subject` while `competitor`'s write is applied
 * but not yet committed.
 *
 * The sequence is the window SCRUM-777 is about, forced:
 *
 *   1. `competitor` writes inside a transaction the test holds open, so the row
 *      is exclusively locked and its new value is invisible to anyone else.
 *   2. `subject` starts. Whatever it reads first sees the row as it was before
 *      the competitor; whatever it writes queues behind the lock. The test
 *      waits until MySQL reports it queued (or until it finishes without
 *      needing to).
 *   3. The competitor commits, and the subject's write proceeds.
 *
 * A guard MySQL evaluates in the subject's own `UPDATE` is re-checked against
 * the committed row once the lock is granted, and refuses. A guard checked by
 * an earlier read — which is what `updateMany` under `relationMode = "prisma"`
 * does — has already passed, and the update by id alone goes through.
 */
export const heldWriteRace =
  (prisma: PrismaClient) =>
  async <C, S>(
    competitor: (tx: PrismaClient) => Promise<C>,
    subject: () => Promise<S>,
  ): Promise<{ competitor: C; subject: PromiseSettledResult<S> }> => {
    const held = latch();
    const released = latch();

    const competing = prisma.$transaction(
      async (tx) => {
        const outcome = await competitor(tx as unknown as PrismaClient);
        held.open();
        await released.wait;
        return outcome;
      },
      // Longer than the poll's deadline, so a subject that never queues fails
      // with the poll's message rather than with Prisma's transaction timeout.
      { timeout: LOCK_WAIT_DEADLINE_MS * 2 },
    );
    // A competitor that throws must fail the test rather than hang it.
    await Promise.race([held.wait, competing]);

    let subjectSettled = false;
    const subjectRun = Promise.allSettled([subject()]).then(([result]) => {
      subjectSettled = true;
      return result!;
    });

    try {
      await untilAnUpdateIsWaiting(prisma, () => subjectSettled);
    } finally {
      released.open();
    }

    return { competitor: await competing, subject: await subjectRun };
  };

/** The fulfilled value of a settled subject, failing with its reason otherwise. */
export const valueOf = <T>(outcome: PromiseSettledResult<T>): T => {
  if (outcome.status === "rejected") {
    throw outcome.reason;
  }
  return outcome.value;
};

import type { TargetType } from "../content/public";
import { URGENT_REPORT_REASONS } from "./domain/urgency";
import type {
  ListReportsQuery,
  ReportRepository,
  ReportStatus,
  StoredReport,
  TargetReportCounts,
} from "./ports";

/**
 * The delegate a report touches.
 *
 * **No `$transaction`, unlike {@link VoteStore}.** Every write here is one
 * statement against one row or one target's rows, and the only things that
 * arbitrate are the unique triple and a `WHERE` clause — neither needs a lock
 * held across two statements. A moderator's review does hold locks across
 * statements, but the transaction is opened by the composition root, which
 * builds this repository over the transaction client (SCRUM-791); a
 * transaction client has no `$transaction`, so declaring one here would claim
 * a nested transaction that is not there.
 *
 * `findMany` is declared once and called twice; the `select` in `countsFor`
 * narrows what actually comes back to `reporterId` and `status`, which are the
 * only fields that call reads.
 *
 * **No `updateMany`.** Every update here has a `WHERE` that decides
 * something, so every one goes through `$executeRaw`; see
 * {@link PrismaReportRepository.resolve} for why. The amend in
 * {@link PrismaReportRepository.upsert} was the last `updateMany` until
 * SCRUM-805 guarded it, and leaving the method off this type keeps a new
 * one from arriving unnoticed.
 */
export type ReportStore = {
  communityReport: {
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
    findUnique(args: Record<string, unknown>): Promise<StoredReport | null>;
    findMany(args: Record<string, unknown>): Promise<StoredReport[]>;
    count(args: Record<string, unknown>): Promise<number>;
  };
  /** The guarded writes; see {@link PrismaReportRepository.resolve}. Resolves to the affected-row count. */
  $executeRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<number>;
  /**
   * Raw SQL, for the `FOR UPDATE` in {@link PrismaReportRepository.lockTarget},
   * which Prisma cannot express. The `?` placeholders are bound by the driver;
   * "unsafe" names the unchecked query string, as in `CommentTxStore`.
   */
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
};

/**
 * Prisma's unique-constraint error, narrowed to the one index that matters
 * here.
 *
 * `community_report` has exactly one unique index,
 * `@@unique([reporterId, targetType, targetId])`, so a P2002 on this insert can
 * mean nothing else.
 */
const isUniqueViolation = (error: unknown): boolean =>
  (error as { code?: unknown })?.code === "P2002";

export class PrismaReportRepository implements ReportRepository {
  constructor(private readonly store: ReportStore) {}

  /**
   * Files a report, or amends the reporter's existing one.
   *
   * **It does not ask whether this reporter has already reported the target.**
   * The insert goes straight at the unique triple and a duplicate-key error
   * *is* the answer, so two concurrent submissions of the same report cannot
   * both pass a check and both insert — the loser lands in the update instead
   * of an unhandled database fault.
   *
   * **The update names `reason` and `message` and nothing else, and that
   * omission is the guarantee.** `status`, `reviewedById`, `contentSnapshot`
   * and `dateCreated` are the first report's. Setting `status = 'OPEN'` here
   * would let a reporter re-queue something a moderator already dismissed,
   * which is exactly what the port forbids; replacing the snapshot would let a
   * later report overwrite the evidence of what the content said when it was
   * first reported.
   *
   * **And it writes them only while the report is OPEN (SCRUM-805).** Once a
   * moderator has ruled, the reason and message are part of the record of
   * what was ruled on, and a dismissal makes the content visible again, so
   * the same reporter can report it again. The decision is to acknowledge a
   * re-report of a resolved report and change nothing; reopening it is ruled
   * out above. `FakeReportRepository` makes the same two writes under the
   * same condition.
   *
   * **One raw `UPDATE`, for the reason {@link resolve} gives**: under
   * `relationMode = "prisma"`, `updateMany` reads matching ids and then updates
   * by id alone, so a `status: "OPEN"` there would be checked against a read
   * taken before a racing moderator committed. Here MySQL evaluates the
   * predicate against the row it is changing. Raw SQL bypasses `@map` and
   * `@updatedAt`, so the column names are raw and `date_modified` is written
   * explicitly, as the `updateMany` did implicitly.
   *
   * **The affected-row count is not read, so it does not tell an amend from a
   * refusal.** The P2002 proved the row exists, and "hide, never delete" is
   * what keeps it there; that is all `"updated"` claims. The service no longer
   * reads the outcome at all, since it re-counts on every filing (SCRUM-808).
   * Reading the count would also bet on `CLIENT_FOUND_ROWS`: an OPEN
   * report re-filed with the same reason and message matches the row without
   * changing it. The one delete path, `purge-community-content.ts`
   * (SCRUM-869), removes only reports resolved more than twelve months ago,
   * which this `UPDATE` never matches anyway. A re-report that loses a race
   * with that delete is acknowledged and changes nothing, which is what it
   * would have done had the row survived. A delete path for OPEN reports
   * would turn this silent `"updated"` into a lost report.
   */
  async upsert(
    input: Omit<StoredReport, "id" | "status" | "reviewedById" | "reviewNote">,
  ): Promise<"created" | "updated"> {
    try {
      await this.store.communityReport.create({ data: input });
      return "created";
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
    }

    await this.store.$executeRaw`
      UPDATE \`community_report\`
      SET \`reason\` = ${input.reason},
          \`message\` = ${input.message},
          \`date_modified\` = ${new Date()}
      WHERE \`reporter_id\` = ${input.reporterId}
        AND \`target_type\` = ${input.targetType}
        AND \`target_id\` = ${input.targetId}
        AND \`status\` = 'OPEN'
    `;
    return "updated";
  }

  /**
   * What the auto-hide decision needs, in one query.
   *
   * **One `findMany` rather than a `count` and an `exists`**, because two
   * queries would be two round trips for one decision. It is served by
   * `@@index([targetType, targetId])` and selects only `reporterId` and
   * `status`; the distinct count and the dismissed and reviewed flags are
   * computed from the rows. The unique triple already means a reporter has at
   * most one row per target, but the `Set` states what is being counted rather
   * than leaning on that.
   */
  async countsFor(
    targetType: TargetType,
    targetId: string,
  ): Promise<TargetReportCounts> {
    const rows = await this.store.communityReport.findMany({
      where: { targetType, targetId },
      select: { reporterId: true, status: true },
    });

    return {
      distinctOpenReporters: new Set(
        rows
          .filter((row) => row.status === "OPEN")
          .map((row) => row.reporterId),
      ).size,
      hasDismissedReport: rows.some((row) => row.status === "DISMISSED"),
      hasReviewedReport: rows.some((row) => row.status === "REVIEWED"),
    };
  }

  async findById(reportId: string): Promise<StoredReport | null> {
    return this.store.communityReport.findUnique({ where: { id: reportId } });
  }

  /**
   * One keyset page of the queue, newest first.
   *
   * **The `OR` is the tuple comparison `(dateCreated, id) < (?, ?)`** written
   * the way Prisma can express it, served by `@@index([status, dateCreated])`.
   * That index carries no trailing `id`, so the tiebreak is the primary key in
   * the `ORDER BY`, and it is load-bearing: a burst of reports on one target
   * lands in the same millisecond, and without a total order a page boundary
   * inside that run would drop or repeat one.
   */
  async list(query: ListReportsQuery): Promise<readonly StoredReport[]> {
    const after = query.after;

    return this.store.communityReport.findMany({
      where: {
        status: query.status,
        // A filter over the range `@@index([status, dateCreated])` already
        // narrowed, not a seek of its own: `reason` is not in that index, so
        // these rows are read and then discarded. That is the same accepted
        // trade as search's `LIKE` (spec §16.2), and it is bounded by the
        // status filter running first — the OPEN set is the queue, which is
        // small by definition, because a queue that is not small is the
        // problem this feature exists to surface.
        ...(query.urgentOnly
          ? { reason: { in: [...URGENT_REPORT_REASONS] } }
          : {}),
        ...(after
          ? {
              OR: [
                { dateCreated: { lt: after.dateCreated } },
                { dateCreated: after.dateCreated, id: { lt: after.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ dateCreated: "desc" }, { id: "desc" }],
      take: query.limit,
    });
  }

  /**
   * How many open reports are urgent.
   *
   * **A `count`, not a `findMany` whose length is taken**, which is the
   * opposite call from {@link countsFor} above and for a reason worth stating:
   * that one needs the rows, because it computes three different things from
   * them and a second query would be a second round trip for one decision.
   * This needs the number alone, and the rows it would otherwise read are the
   * whole open urgent queue — unbounded in exactly the situation where the
   * count matters most.
   *
   * Served by `@@index([status, dateCreated])` for the status, with `reason`
   * filtered over that range as in {@link list}.
   */
  async countOpenUrgent(): Promise<number> {
    return this.store.communityReport.count({
      where: { status: "OPEN", reason: { in: [...URGENT_REPORT_REASONS] } },
    });
  }

  /**
   * One read for the page, grouped here rather than by `groupBy`, which
   * `ReportStore` would have to type for no gain: the rows are bounded (see
   * the port) and only the two key columns come back.
   *
   * **The `OR` of `(targetType, targetId)` pairs is what
   * `@@index([targetType, targetId])` serves.** A bare `targetId IN (...)`
   * would skip the index's leading column.
   */
  async countOpenByTarget(
    targets: ReadonlyArray<{ targetType: TargetType; targetId: string }>,
  ): Promise<readonly number[]> {
    if (targets.length === 0) return [];
    const key = (type: TargetType, id: string) => `${type}:${id}`;
    const unique = [
      ...new Map(
        targets.map((t) => [key(t.targetType, t.targetId), t]),
      ).values(),
    ];

    const rows = await this.store.communityReport.findMany({
      where: {
        status: "OPEN",
        OR: unique.map((t) => ({
          targetType: t.targetType,
          targetId: t.targetId,
        })),
      },
      select: { targetType: true, targetId: true },
    });

    const counts = new Map<string, number>();
    for (const row of rows) {
      const k = key(row.targetType, row.targetId);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return targets.map((t) => counts.get(key(t.targetType, t.targetId)) ?? 0);
  }

  /**
   * Resolves one report, once.
   *
   * **The `status = 'OPEN'` in the `WHERE` is the whole concurrency guard.**
   * There is no read before this write. `src/server/db/blocks.ts` documents a
   * related hazard: inside an interactive transaction a plain `SELECT` answers
   * from the REPEATABLE READ snapshot, so a row another transaction commits
   * afterwards stays invisible. **This method has no transaction, so its
   * hazard is the plainer one, check-then-act**: a read that says "still open"
   * is true of a report a second moderator resolves before this write lands.
   * The remedy differs accordingly. `blocks.ts` takes a locking read
   * (`FOR UPDATE`, as `lockPostForUpdate` does for a comment's parent), because
   * its check and its write are separate statements and the lock must be held
   * across both. Here the condition rides on the write itself, so no lock and
   * no second statement are needed: MySQL evaluates the predicate against the
   * row it is changing, under that row's lock, so exactly one of two racing
   * moderators matches it and the other's affected-row count is zero.
   *
   * **One raw `UPDATE`, never `updateMany`.** Under `relationMode = "prisma"`
   * `updateMany` reads the matching ids first and then updates by id alone
   * (SCRUM-559, SCRUM-565), so its `status: "OPEN"` was checked against a read
   * taken before a competing moderator committed, and its count was ids read,
   * not rows changed. Measured against a real MySQL (SCRUM-774): two
   * moderators reviewing one report through `Promise.all` *both* won, on every
   * pairing of HIDE and DISMISS, and the second overwrote the first's verdict,
   * reviewer and note while both acted on the target.
   * `reportResolution.db.test.ts` forces that race; `PrismaPostRepository.hide`
   * (SCRUM-777) and `PrismaBudgetRepository` make the same move.
   *
   * **Raw column names**, because raw SQL bypasses `@map`. **`date_modified`
   * is written explicitly**, because raw SQL bypasses `@updatedAt` too and the
   * column would otherwise keep the time the report was filed.
   *
   * It also keeps the first verdict's reviewer and note: a second resolve
   * matches nothing, so it cannot overwrite them.
   */
  async resolve(input: {
    reportId: string;
    status: Exclude<ReportStatus, "OPEN">;
    reviewedById: string;
    reviewNote: string | null;
  }): Promise<boolean> {
    const resolved = await this.store.$executeRaw`
      UPDATE \`community_report\`
      SET \`status\` = ${input.status},
          \`reviewed_by_id\` = ${input.reviewedById},
          \`review_note\` = ${input.reviewNote},
          \`date_modified\` = ${new Date()}
      WHERE \`id\` = ${input.reportId}
        AND \`status\` = 'OPEN'
    `;
    return resolved === 1;
  }

  /**
   * Locks every report on one target, whatever its status.
   *
   * **Every status, not only `OPEN`.** The lock is there to make two reviews
   * of one target take turns, and the report a review was given may already
   * be resolved — the loser of a race still takes the lock before its
   * `resolve` matches nothing. Filtering on status would let a review whose
   * own report was swept skip the queue.
   *
   * Served by `@@index([targetType, targetId])`. Under REPEATABLE READ the
   * scan takes next-key locks on that range, so a report being *filed* on the
   * same target waits for the review to commit too, and the wait is one review
   * long. The insert is not what keeps the filer's count honest, though: a
   * filer that inserted before the review began has to wait too, so its
   * auto-hide takes this same lock before it counts (SCRUM-808).
   *
   * **Raw column names**, because raw SQL bypasses `@map`.
   */
  async lockTarget(targetType: TargetType, targetId: string): Promise<void> {
    await this.store.$queryRawUnsafe(
      "SELECT `id` FROM `community_report` WHERE `target_type` = ? AND `target_id` = ? FOR UPDATE",
      targetType,
      targetId,
    );
  }

  /**
   * Resolves every other OPEN report on one target, in one statement.
   *
   * **The same guard as {@link resolve}, raw for the same reason**:
   * `status = 'OPEN'` in the `WHERE` means a sibling a moderator resolved
   * separately keeps its own verdict and note. As an `updateMany`, a sweep
   * queued behind a moderator's uncommitted DISMISS of one sibling read it as
   * open, then rewrote it by id and counted it as its own (SCRUM-774: two
   * where one was right). `id <> exceptReportId` leaves the report
   * the caller just resolved with the note it was given. The note is not
   * written, matching `FakeReportRepository`, so a sibling closed by this sweep
   * carries a reviewer and no note of its own.
   */
  async resolveSiblings(input: {
    targetType: TargetType;
    targetId: string;
    exceptReportId: string;
    status: Exclude<ReportStatus, "OPEN">;
    reviewedById: string;
  }): Promise<number> {
    return this.store.$executeRaw`
      UPDATE \`community_report\`
      SET \`status\` = ${input.status},
          \`reviewed_by_id\` = ${input.reviewedById},
          \`date_modified\` = ${new Date()}
      WHERE \`target_type\` = ${input.targetType}
        AND \`target_id\` = ${input.targetId}
        AND \`status\` = 'OPEN'
        AND \`id\` <> ${input.exceptReportId}
    `;
  }
}

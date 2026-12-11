import type { ContentTargetHider, TargetType } from "../content/public";
import type { CommunityHostPort } from "../host/CommunityHostPort";
import type { ProfileSuspensions } from "../identity/ports";
import type { NewCursor } from "../shared/cursor";

export type ReportReason =
  | "HARASSMENT"
  | "SPAM"
  | "MISINFORMATION"
  | "OFF_TOPIC"
  | "SAFETY_CONCERN"
  | "OTHER";

export type ReportStatus = "OPEN" | "REVIEWED" | "DISMISSED";

/**
 * A report as the repository holds it, ids and all.
 *
 * **This is the unpublished shape.** It carries `reporterId` and
 * `reportedUserId` because the service needs them to enforce the rules; the
 * published shape is `QueuedReport`, which has neither.
 */
export type StoredReport = {
  id: string;
  reporterId: string;
  reportedUserId: string;
  targetType: TargetType;
  targetId: string;
  reason: ReportReason;
  message: string | null;
  contentSnapshot: string | null;
  status: ReportStatus;
  reviewedById: string | null;
  reviewNote: string | null;
  dateCreated: Date;
};

/**
 * A page of the moderator queue. The cursor is the `NewCursor` shape because
 * the index it pages over is `@@index([status, dateCreated])` — and that index
 * carries no trailing `id`, so the tiebreak is the primary key, applied in the
 * `ORDER BY`, not something the index provides.
 */
export type ListReportsQuery = {
  status: ReportStatus;
  after: NewCursor | null;
  limit: number;
  /**
   * Narrows to the reasons `isUrgentReportReason` calls urgent.
   *
   * **A filter, not a sort, and that is the whole of what urgency does to this
   * query.** Ordering urgent reports first would mean urgency in
   * `@@index([status, dateCreated])` — a schema change, a migration, and a
   * third cursor shape beside `new` and `top`. A `reason IN (...)` predicate
   * rides the existing index and leaves `after` meaning exactly what it meant
   * before, so a cursor issued under one filter is still a point in the same
   * `(dateCreated, id)` order.
   *
   * **It is orthogonal to `status`.** Urgency says what kind of report this
   * is; status says what has been done about it. A reviewed safety report is
   * still a safety report, so the two compose rather than one overriding the
   * other.
   */
  urgentOnly: boolean;
};

export type TargetReportCounts = {
  /** Distinct reporters who have an OPEN report on the target. */
  distinctOpenReporters: number;
  /** Whether any report on the target has ever been dismissed. */
  hasDismissedReport: boolean;
  /**
   * Whether any report on the target has ever been `REVIEWED`.
   *
   * **This is how a hide is told to be automatic.** `REVIEWED` is written by
   * exactly one path: a moderator's `HIDE`, which also resolves every sibling
   * through `resolveSiblings`. An auto-hide resolves nothing. So a hidden
   * target with no `REVIEWED` report on it was hidden by the threshold, and one
   * with a `REVIEWED` report was hidden by a person. `ModerationService.review`
   * reads this to decide whether a `DISMISS` may restore the target, and it is
   * an inference over report statuses rather than a recorded fact: `hiddenAt`
   * says when a post went down, not who took it down. If `REVIEWED` ever gains
   * a second writer, or a moderator hide stops resolving siblings, this stops
   * meaning what it says.
   */
  hasReviewedReport: boolean;
};

/**
 * The persistence contract for reports.
 *
 * **Every method reports what the database decided, not what the caller
 * intended**, as in `VoteRepository`. Two things arbitrate, and neither is a
 * prior read: the `@@unique([reporterId, targetType, targetId])` triple decides
 * whether a report is new, and a conditional `UPDATE ... WHERE status =
 * 'OPEN'` decides who resolved it. A "has this been reported?" or "is this
 * still open?" read ahead of either leaves a window in which two concurrent
 * requests both pass the check.
 */
export interface ReportRepository {
  /**
   * Insert-first; the unique triple is the arbiter. An existing OPEN row has
   * its reason and message updated and its status left alone; an existing
   * resolved row is left alone entirely. `"updated"` means the row existed,
   * not that it changed.
   *
   * **`upsert` never changes `status`.** A reporter who re-reports something a
   * moderator has already reviewed must not be able to re-queue it: if a
   * repeat report reopened the row, one determined person could keep a
   * dismissed report in the queue indefinitely and occupy the moderator's
   * attention.
   *
   * **Nor does it rewrite a resolved report (SCRUM-805).** The reporter may
   * correct what they said while the report waits for a moderator. Once a
   * moderator has ruled, the reason and message are part of what was ruled
   * on, so a re-report is acknowledged and changes nothing. The verdict and
   * the record of what it decided both stand.
   */
  upsert(
    input: Omit<StoredReport, "id" | "status" | "reviewedById" | "reviewNote">,
  ): Promise<"created" | "updated">;

  countsFor(
    targetType: TargetType,
    targetId: string,
  ): Promise<TargetReportCounts>;

  findById(reportId: string): Promise<StoredReport | null>;

  /** Newest first, by `(dateCreated, id)`, for one status. */
  list(query: ListReportsQuery): Promise<readonly StoredReport[]>;

  /**
   * How many OPEN reports carry an urgent reason.
   *
   * **The one aggregate in this port, and it is deliberately not a general
   * one.** It takes no arguments because there is exactly one question a
   * moderator needs answered without paging for it — "is something urgent
   * waiting?" — and a `countReports(filter)` would invite the queue to start
   * reporting totals it cannot cheaply produce. `OPEN` is baked in for the
   * same reason the count exists: a resolved safety report is not waiting on
   * anyone, so counting it would make the number mean something no moderator
   * wants.
   */
  countOpenUrgent(): Promise<number>;

  /**
   * How many OPEN reports each target has, positionally: one number per
   * target, in order, `0` for a target with none.
   *
   * **Scoped to the targets on one queue page, never the whole queue**, which
   * is what keeps it out of `countOpenUrgent`'s objection to general
   * aggregates. A page names at most `MAX_PAGE_SIZE` targets, and the open
   * reports on one target are bounded too: `ReportService.create` refuses a
   * report on a hidden target, and the threshold hides it.
   *
   * It is a number of reports, not of reporters as people: the unique triple
   * makes the two equal, and the answer names nobody (see `QueuedReport`).
   */
  countOpenByTarget(
    targets: ReadonlyArray<{ targetType: TargetType; targetId: string }>,
  ): Promise<readonly number[]>;

  /**
   * Conditional on `status = 'OPEN'`. Returns whether this caller won.
   *
   * A `false` means the report is absent or somebody else resolved it first;
   * the caller learns which by what it does next, not from this method.
   */
  resolve(input: {
    reportId: string;
    status: Exclude<ReportStatus, "OPEN">;
    reviewedById: string;
    reviewNote: string | null;
  }): Promise<boolean>;

  /**
   * Locks every report on one target until the enclosing transaction ends.
   *
   * **The first statement of every review, and what makes two reviews of one
   * target take turns** (SCRUM-791). A review writes the report it was given,
   * the target's other reports and the target itself, so two reviews of
   * different reports on one target would otherwise each take their own
   * report's lock first and then wait on the other's: a HIDE sweeping siblings
   * against another HIDE, or against a DISMISS restoring the target, deadlocks.
   * Taking the whole set in one statement, before anything else, fixes the
   * order — the same move `lockPostRowForUpdate` makes for votes (SCRUM-776).
   *
   * Taking turns is also what keeps the DISMISS restore policy honest: the
   * `countsFor` read that decides whether a hide was automatic is taken while
   * no other review of the target can commit a `REVIEWED`, so it cannot be
   * overtaken between the read and the restore.
   *
   * **A filing's auto-hide takes it too (SCRUM-808)**, first, before the count
   * that decides the hide. A dismissal can then no longer land between that
   * count and the hide, which used to leave the content hidden over a
   * dismissed report. Filing and review take the same locks in the same order:
   * the target's reports, then the target.
   *
   * **Outside a transaction it locks nothing that outlives the statement**, so
   * only code running in a {@link ReviewScope} has a reason to call it.
   */
  lockTarget(targetType: TargetType, targetId: string): Promise<void>;

  /** Resolves every other OPEN report on one target. Returns how many moved. */
  resolveSiblings(input: {
    targetType: TargetType;
    targetId: string;
    exceptReportId: string;
    status: Exclude<ReportStatus, "OPEN">;
    reviewedById: string;
  }): Promise<number>;
}

/**
 * Everything one review writes through, bound to one transaction.
 *
 * **Three things, and all three commit together or not at all** (SCRUM-791):
 * the reports, the target's visibility, and the audit entry. Before, each was
 * its own autocommit, so a fault after `resolve` left the report closed over
 * content that was still up, with no audit entry, and a retry was refused as
 * `ALREADY_RESOLVED`.
 *
 * `audit` is the host's audit writer for the same transaction, not
 * `CommunityHostPort` as a whole: the rest of the port is reads and the clock,
 * which have no reason to be inside it.
 *
 * **`profiles` is for a suspension, not a review** (SCRUM-786). Suspending a
 * profile or lifting a suspension runs in this same transaction, so the
 * change and its audit entry commit together. A review never touches it.
 */
export type ReviewScope = {
  reports: ReportRepository;
  hider: ContentTargetHider;
  audit: Pick<CommunityHostPort, "recordModeratorAction">;
  profiles: ProfileSuspensions;
};

/**
 * Runs one review as one transaction, one filing's auto-hide decision
 * (SCRUM-808), whose scope uses `reports` and `hider` and writes no audit
 * entry, and one suspension or lift (SCRUM-786).
 *
 * `run` commits when `work` resolves and rolls every write back when it
 * throws, so whatever `work` decides must be *returned* to be kept: a refusal
 * that should leave an audit entry behind returns it, and the caller throws
 * after the commit.
 */
export interface ReviewTransactions {
  run<T>(work: (scope: ReviewScope) => Promise<T>): Promise<T>;
}

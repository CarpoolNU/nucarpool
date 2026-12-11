import type { TargetType } from "../content/public";
import { MISSING_PROFILE_HANDLE } from "../identity/domain/handle";
import { isUrgentReportReason } from "./domain/urgency";
import type { ReportReason, ReportStatus, StoredReport } from "./ports";

export type { ReportReason, ReportStatus } from "./ports";

/**
 * What a reporter is told after filing.
 *
 * **It acknowledges and nothing else**, so filing a first report, correcting
 * an earlier one, and re-reporting something already reviewed all look the
 * same from outside. A richer reply — "already reported", "already reviewed",
 * how many others agree — would let a reporter probe the state of the queue.
 */
export type ReportReceipt = { acknowledged: true };

/**
 * A report as a moderator sees it in the queue.
 *
 * **This type has no reporter, in any form** — no `reporterId`, no handle, no
 * count of who. §13.4 forbids showing a reporter to the reported party, and in
 * a community this small a moderator who can see reporter handles is one
 * conversation away from the same exposure. Mass-reporting is bounded by the
 * `REPORT_CREATE` budget and by the unique triple instead, which needs no
 * knowledge of who filed. Nor does it carry `reportedUserId` or `authorId`:
 * identity cannot leak by someone forgetting to strip a field, because adding
 * one means editing a file whose name says it is the boundary (spec §13.1).
 *
 * What it does carry is public already. `reportedHandle` is a handle, which
 * anyone can see on the post, and `targetId` and `postId` are in the URL.
 *
 * **`openReportCount` is a number of reports, and names nobody.** It tells a
 * moderator how much weight is on a target before they decide (SCRUM-796),
 * and every report it counts is already a card in this queue. It is not the
 * reporter count the paragraph above forbids: that is about *who*, and a
 * count of rows carries no handle, no id and no way to ask for one.
 */
export type QueuedReport = {
  id: string;
  targetType: TargetType;
  targetId: string;
  reason: ReportReason;
  message: string | null;
  contentSnapshot: string | null;
  status: ReportStatus;
  reportedHandle: string;
  dateCreated: Date;
  /**
   * Whether this report's reason is one that should not wait its turn.
   *
   * **Derived from `reason`, never stored.** `REPORT_URGENCY` is the single
   * place that decides, so there is no row that can disagree with the map and
   * no migration behind reclassifying a reason. It is published rather than
   * left for the client to compute because the rule belongs to the domain: a
   * page that applied its own idea of which reasons are urgent would be a
   * second copy of a product decision, and the one in the browser is the copy
   * that gets it wrong.
   */
  urgent: boolean;
  /**
   * The post whose thread shows the target: the target itself for a post,
   * its parent for a reply. `null` only for a reply with no row, which a
   * soft delete never produces.
   *
   * **Set whatever state the target is in.** A hidden target is the one a
   * moderator most needs to place, and whether the thread will render for
   * them is the thread page's decision, not this field's.
   */
  postId: string | null;
  /**
   * OPEN reports on the same target, this one included while it is open.
   * Counted across the whole queue, not this page.
   */
  openReportCount: number;
};

export type ReportQueuePage = {
  reports: QueuedReport[];
  nextCursor: string | null;
  /**
   * Open urgent reports across the whole queue, or `null` on a cursored page.
   *
   * **It is not a count of this page**, and on purpose: its job is to tell a
   * moderator reading the Dismissed tab, or three pages into a backlog, that
   * something urgent is waiting somewhere they are not looking. A per-page
   * count could only ever confirm what the page already shows.
   *
   * **`null` means "not recounted here", never "none".** The number belongs to
   * the queue rather than to the page, so re-running the `COUNT` on every
   * "Load more" would buy nothing; the repository is asked only when the
   * cursor is absent. A client holding pages keeps the first page's value,
   * which is what `queueViewState` does. Zero is a real answer and says
   * nothing urgent is open.
   */
  openUrgentCount: number | null;
};

/**
 * What a review tells the moderator: the report's new status, whether the
 * target ended up hidden by it, and whether it was brought back.
 *
 * **`targetRestored` reports what the restore did, not what was allowed**, as
 * `targetHidden` does for the hide. It is `false` on every `HIDE`, and on a
 * `DISMISS` where the target was not hidden, was hidden by a moderator, or is
 * gone.
 */
export type ReviewResult = {
  reportId: string;
  status: ReportStatus;
  targetHidden: boolean;
  targetRestored: boolean;
};

/**
 * What a suspension or its lifting tells the moderator (SCRUM-786).
 *
 * **The handle, and nothing platform-derived**, as the queue already shows
 * it. A suspension is not an unmasking: `identify` is the one procedure that
 * crosses that line, and this one does not.
 *
 * **`suspended` is the profile's state afterwards; `changed` is whether this
 * call moved it.** Suspending an already-suspended profile is `suspended:
 * true, changed: false`, not an error. Another moderator got there first,
 * and the state the caller asked for holds.
 */
export type SuspensionResult = {
  handle: string;
  suspended: boolean;
  changed: boolean;
};

/**
 * The handle shown when the reported user has no profile row. Unreachable
 * while a report requires a content author who is a member, but the handle
 * lookup is a join, and rendering `undefined` in the queue is worse than this.
 *
 * **Exported so the queue can render it as plain text, not a profile link.**
 * It is a reserved handle, so no member holds it — but a link would still
 * send a moderator looking for a person behind a label that means "nobody we
 * can name" (SCRUM-799).
 */
export const UNKNOWN_REPORTED_HANDLE = MISSING_PROFILE_HANDLE;

export const toQueuedReport = (
  report: StoredReport,
  reportedHandle: string | undefined,
  placement: { postId: string | null; openReportCount: number },
): QueuedReport => ({
  id: report.id,
  targetType: report.targetType,
  targetId: report.targetId,
  reason: report.reason,
  message: report.message,
  contentSnapshot: report.contentSnapshot,
  status: report.status,
  reportedHandle: reportedHandle ?? UNKNOWN_REPORTED_HANDLE,
  dateCreated: report.dateCreated,
  urgent: isUrgentReportReason(report.reason),
  postId: placement.postId,
  openReportCount: placement.openReportCount,
});

/**
 * The reported user's platform account, as a moderator is shown it.
 *
 * **The one published shape in Community that carries a real name and a real
 * email**, and the only exit from pseudonymity the module offers (spec §13.3).
 * Everything else about this boundary file exists to keep identity *out*; this
 * type is the sanctioned exception, which is why it is here rather than
 * assembled in a procedure.
 *
 * **The fields are written out rather than aliased to `PlatformIdentity`.**
 * That is the §13.1 mechanism pointed outward: the port's type belongs to the
 * host, so a member added to it — a phone number, an address — would otherwise
 * reach the wire the moment NUCarpool's adapter supplied one, without anyone
 * editing a file whose name says it is the boundary. Widening what a moderator
 * is shown has to be a decision taken here.
 *
 * **There is no reporter, in any form**, for the reason `QueuedReport` gives,
 * and one more: §13.4 forbids exposing a reporter to the reported party, and a
 * moderator who could unmask reporters is the same exposure one conversation
 * away. The service passes exactly one id to the host.
 *
 * `account` is `null` when the reported user has no platform account. That is
 * an answer, not a refusal — the moderator already knows the report exists, so
 * concealing the absence protects nobody and leaves a dead end looking like a
 * fault.
 */
export type ReportedIdentity = {
  reportId: string;
  account: {
    userId: string;
    name: string | null;
    email: string | null;
  } | null;
};

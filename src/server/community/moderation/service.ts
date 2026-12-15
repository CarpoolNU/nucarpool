import { requireModerator, type CommunityActor, type Member } from "../actor";
import type {
  ContentTargetReader,
  ContentThreadLocator,
  TargetType,
} from "../content/public";
import type { CommunityHostPort } from "../host/CommunityHostPort";
import type { ProfileReader } from "../identity/ports";
import {
  AlreadyResolvedError,
  ContentUnavailableError,
  NotEligibleError,
} from "../shared/errors";
import { decodeCursor, encodeCursor } from "../shared/cursor";
import { clampPageSize } from "../shared/paging";
import { hasVisibleText, requireBoundedText } from "../shared/text";
import { shouldAutoHide } from "./domain/autoHide";
import {
  REPORT_MESSAGE_MAX_LENGTH,
  REVIEW_NOTE_MAX_LENGTH,
} from "./domain/reportLimits";
import type {
  ReportReason,
  ReportRepository,
  ReportStatus,
  ReviewTransactions,
} from "./ports";
import {
  toQueuedReport,
  type ReportQueuePage,
  type ReportReceipt,
  type ReportedIdentity,
  type ReviewResult,
  type SuspensionResult,
} from "./public";

/**
 * Filing a report, and the automatic hide that three of them trigger.
 *
 * **The receipt reveals nothing.** Telling a reporter "we removed that post"
 * confirms their report was acted on, and in a small pseudonymous community
 * that is enough to work out who reported whom. `create` acknowledges receipt
 * and stops: no status, no count, and no sign of whether this report was the
 * one that hid the content.
 *
 * **The snapshot is taken here, from the stored row**, never from anything the
 * caller sent. That is why a report survives the purge of what it describes:
 * the author may edit or delete the original, and the report still says what
 * the reporter saw.
 *
 * **The visibility read is a refusal, not a filter**, for the reason spec §7.2
 * gives. Without it, whether a report succeeded would tell a blocked user that
 * the post is still there, so an unreadable target is refused as
 * `ContentUnavailableError` like every other way of not being able to see it.
 *
 * **That read is not the arbiter of anything else.** Content can be hidden
 * between the read and the insert, and the report must still land with its
 * snapshot: it is the evidence, and losing it because a moderator acted a
 * moment earlier would destroy exactly the record §13.3 exists to keep. So the
 * insert does not depend on the target still being visible, and the unique
 * `(reporterId, targetType, targetId)` triple — not a prior read — decides
 * whether the report is new.
 *
 * **The threshold is evaluated on every filing, an amend included**
 * (SCRUM-808). The insert commits on its own, before the hide, so a hide that
 * fails leaves the threshold's report stored over a visible target. The
 * reporter's retry is then an amend, and if only a new report counted, nothing
 * would hide the target until another distinct reporter arrived. A re-count
 * that finds the target already past the threshold and already hidden moves
 * no row, because the hide is guarded on `hiddenAt IS NULL`.
 *
 * **The count and the hide run in one transaction, after `lockTarget`, the
 * way a moderator's review does** (SCRUM-808). As two autocommits, a
 * moderator could dismiss one of the reports between them: the dismissal's
 * restore found nothing hidden, the hide landed afterwards, and the content
 * stayed down over a dismissed report the veto never saw. Under the lock the
 * filing and the review take turns. If the review goes first, the count
 * sees its `DISMISSED` and the veto holds. If the filing goes first, the
 * review finds the target hidden by the threshold and restores it. The insert
 * stays outside, for the reason above: the report must land whatever happens
 * to the hide.
 *
 * A conditional hide (`... AND NOT EXISTS` a dismissed report) was the other
 * way to close the race, and it was not taken. That `UPDATE` can lock the
 * target's row and then wait on the report rows, which is the opposite order
 * to a review's, so the two could deadlock. It would also put report SQL
 * inside `content`.
 */
export class ReportService {
  constructor(
    private readonly reports: ReportRepository,
    private readonly targets: ContentTargetReader,
    /** The auto-hide's transaction; the same one a review runs in. */
    private readonly transactions: ReviewTransactions,
    private readonly host: CommunityHostPort,
  ) {}

  async create(
    actor: Member,
    input: {
      targetType: TargetType;
      targetId: string;
      reason: ReportReason;
      message?: string;
    },
  ): Promise<ReportReceipt> {
    // Pure and cheap, and the refusal a composer hits most often, so it goes
    // before any I/O.
    const message = this.boundMessage(input.message);

    const excludeAuthorIds = await this.host.getBlockedCounterpartIds(
      actor.userId,
    );
    const target = await this.targets.findVisibleTarget(
      input.targetType,
      input.targetId,
      excludeAuthorIds,
    );
    if (target === null) {
      throw new ContentUnavailableError();
    }

    await this.reports.upsert({
      reporterId: actor.userId,
      reportedUserId: target.authorId,
      targetType: input.targetType,
      targetId: input.targetId,
      reason: input.reason,
      message,
      contentSnapshot: target.snapshot,
      dateCreated: this.host.now(),
    });

    await this.transactions.run(async ({ reports, hider }) => {
      // First, so the count below waits for any review of this target to
      // commit. The count is the transaction's first plain `SELECT`, so its
      // REPEATABLE READ snapshot is taken after the lock was granted.
      await reports.lockTarget(input.targetType, input.targetId);
      const counts = await reports.countsFor(input.targetType, input.targetId);
      if (shouldAutoHide(counts)) {
        await hider.hide(input.targetType, input.targetId, this.host.now());
      }
    });

    return { acknowledged: true };
  }

  /**
   * A report message is optional, so a blank one is no message rather than an
   * error: `requireBoundedText` refuses empty text, which is right for a post
   * title and wrong for a dialog the reporter left empty on purpose.
   *
   * **Blank means nothing visible**, as `requireBoundedText` judges it
   * (SCRUM-864). A message of zero-width spaces is no message, and is not
   * stored, rather than a "can't be empty" refusal on a field nobody had to
   * fill in.
   */
  private boundMessage(raw: string | undefined): string | null {
    if (raw === undefined || !hasVisibleText(raw)) {
      return null;
    }
    return requireBoundedText("Message", raw, REPORT_MESSAGE_MAX_LENGTH);
  }
}

/**
 * The moderator's side: reading the queue, and resolving a report once.
 *
 * **Both methods take `CommunityActor` and narrow it themselves.** The
 * procedure refuses a non-moderator too, so this is a second check rather than
 * a duplicate: the transport layer is one caller of this service, not the only
 * one it will ever have, and an authorization rule that lives in one layer is
 * a rule the next caller can route around. Defence in depth across the layer
 * boundary.
 *
 * **Moderator access is recorded, not merely allowed** (spec §13.3). Each
 * method writes its audit entry before it returns — `review` inside the same
 * transaction as the decision it records — and the trigger is access, not
 * success: a review that loses the race to another moderator is recorded
 * too, as the distinct outcome `ALREADY_RESOLVED`. The loser had read the full
 * stored report, reporter and reported ids included, before its update matched
 * nothing, which is the same access an empty queue page audits.
 *
 * Two refusals write nothing, because nothing was accessed. `requireModerator`
 * throws before any read, and an unknown report id means `findById` returned
 * `null`, so there was no report to see.
 */
export class ModerationService {
  constructor(
    private readonly reports: ReportRepository,
    private readonly profiles: ProfileReader,
    /** Read-only: it places a target in its thread, and can hide nothing. */
    private readonly threads: ContentThreadLocator,
    private readonly host: CommunityHostPort,
    private readonly reviews: ReviewTransactions,
  ) {}

  /**
   * One page of the queue, newest first.
   *
   * **The audit is written before the page is returned, not after.** §13.3
   * requires that access be recorded rather than merely allowed, and a record
   * written on the way out is a record a thrown error skips: the handle lookup
   * or the page assembly failing would leave a moderator having seen reports
   * with nothing to show for it. It is written for an empty page too, because
   * the access happened whether or not it found anything.
   *
   * **Urgency filters this queue; it does not order it** (SCRUM-701). A
   * `SAFETY_CONCERN` report is still returned in `dateCreated` order among its
   * neighbours, so a safety report filed on Monday sits below spam filed on
   * Tuesday unless `urgentOnly` is set. Sorting urgent reports to the top
   * would mean urgency inside the index below — a schema change, a migration,
   * and a third cursor shape — so what is offered instead is a filter and
   * `openUrgentCount`, which together let a moderator find the urgent reports
   * without the queue pretending to rank them. That is a real limitation and
   * is stated here rather than hidden behind an `ORDER BY` that would scan.
   *
   * **The keyset tiebreak is `id`, which `@@index([status, dateCreated])` does
   * not carry.** The index gives the status filter and the date order; the
   * `id` comparison is then applied as a filter over the narrow range of rows
   * sharing a millisecond, not served from an index column. That is acceptable
   * because ties within one status and one millisecond are few, and widening
   * the index to `(status, dateCreated, id)` is a schema change this ticket
   * deliberately does not make. Do not tune it here.
   */
  async queue(
    actor: CommunityActor,
    input: {
      status?: ReportStatus;
      cursor?: string;
      limit?: number;
      urgentOnly?: boolean;
    } = {},
  ): Promise<ReportQueuePage> {
    const moderator = requireModerator(actor);

    const status = input.status ?? "OPEN";
    const limit = clampPageSize(input.limit);
    const urgentOnly = input.urgentOnly ?? false;
    const after = input.cursor ? decodeCursor(input.cursor, "new") : null;

    const rows = await this.reports.list({
      status,
      after,
      limit: limit + 1,
      urgentOnly,
    });

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    // Before the handle lookup, so that lookup failing cannot leave the read
    // above unrecorded.
    await this.host.recordModeratorAction({
      moderatorId: moderator.userId,
      action: "community.moderation.queue",
      // A page names no single report; the filter that produced it is the
      // fact worth finding by index.
      targetId: status,
      // `urgentOnly` is recorded because the audit answers what a moderator
      // looked at, and "the open queue" and "the urgent open queue" are
      // different questions with different answers. Without it the trail
      // cannot distinguish a moderator working the backlog from one going
      // straight to the safety reports.
      metadata: { reportIds: page.map((row) => row.id), urgentOnly },
    });

    const handles = await this.profiles.findManyByUserIds([
      ...new Set(page.map((row) => row.reportedUserId)),
    ]);

    // **Only on a first page.** The number describes the whole open urgent
    // queue rather than this page, so a client paging through a backlog
    // already has it and re-running the `COUNT` per "Load more" would buy the
    // same answer again. `null` says "not recounted here"; see
    // `ReportQueuePage` for why that is not the same as zero.
    //
    // After the audit, like the handle lookup, so a failing count cannot
    // leave the read above unrecorded.
    const openUrgentCount =
      after === null ? await this.reports.countOpenUrgent() : null;

    // Where each target lives and how many reports are on it (SCRUM-796),
    // after the audit for the same reason as the two reads above. Both are
    // positional, one entry per row of `page`.
    const postIds = await this.threads.threadPostIds(
      page.map((row) => ({ type: row.targetType, id: row.targetId })),
    );
    const openCounts = await this.reports.countOpenByTarget(page);

    const last = page[page.length - 1];
    return {
      reports: page.map((row, index) =>
        toQueuedReport(row, handles.get(row.reportedUserId)?.handle, {
          postId: postIds[index] ?? null,
          openReportCount: openCounts[index] ?? 0,
        }),
      ),
      openUrgentCount,
      nextCursor:
        hasMore && last
          ? encodeCursor({
              sort: "new",
              dateCreated: last.dateCreated,
              id: last.id,
            })
          : null,
    };
  }

  /**
   * Hides the reported content or dismisses the report, once.
   *
   * **One transaction, and the audit entry is inside it** (SCRUM-791). The
   * resolution, the hide or restore, the sibling sweep and the audit row all
   * commit together through {@link ReviewTransactions}, or none of them does.
   * A fault anywhere — a dropped connection after `resolve`, a lock timeout in
   * the sweep, a failed audit insert — leaves the report `OPEN`, the target as
   * it was and nothing recorded, so the moderator's retry succeeds. Before,
   * each was its own autocommit: a fault after `resolve` left the report
   * `REVIEWED` over content that was still up, with no audit entry, and the
   * retry was refused as `ALREADY_RESOLVED`.
   *
   * **The target's reports are locked first, so reviews of one target take
   * turns.** Without it, two reviews of different reports on the same target
   * would each lock their own report and then wait on the other's, and MySQL
   * would kill one as a deadlock; see `ReportRepository.lockTarget`.
   *
   * **The conditional update is the arbiter, not the read.** `findById`
   * exists only to refuse an unknown id, and runs before the transaction so
   * that a refusal opens none. `resolve` writes only while the status is still
   * `OPEN`, so exactly one of two moderators reviewing the same report gets
   * `true`, and the other's `false` becomes `AlreadyResolvedError`: one
   * resolution and one clear refusal, never two.
   *
   * **The loser's audit entry is returned out of the transaction, not
   * thrown.** A throw inside it would roll the entry back with everything
   * else, so the refusal is recorded, committed, and only then thrown.
   *
   * **An unknown id is `ContentUnavailableError`**, the same refusal as any
   * other absence, so a probe cannot enumerate report ids.
   *
   * **`HIDE` answers every open report on the target; `DISMISS` answers only
   * this one.** A queue showing the same post three times would otherwise need
   * three identical reviews. Dismissing is different: it is a judgement on one
   * person's complaint, not on a different person's complaint about the same
   * content.
   *
   * **`targetHidden` reports what the hide did**, not what was asked. Content
   * that is already hidden or gone moves no row, so the report still resolves,
   * with `false`, rather than failing a decision that is otherwise valid.
   *
   * **A `DISMISS` restores a target the threshold hid, and only that.** Without
   * it auto-hide would be a one-way door: nothing else clears `hiddenAt`, so
   * three coordinated reporters would outrank every moderator decision. The
   * restore is also what makes the `hasDismissedReport` veto in `shouldAutoHide`
   * reachable — once a dismissed report is on the target, neither the same
   * reporters nor new ones can hide it again, which is the protection the
   * veto exists to give and could not while a hide was permanent.
   *
   * **Whether a hide was automatic is inferred, not recorded**: it was if and
   * only if no report on the target is `REVIEWED`. A moderator's `HIDE` is the
   * only writer of `REVIEWED` and it resolves every sibling, whereas an
   * auto-hide resolves nothing — so a `REVIEWED` report means a person took the
   * content down, and a dismissal of some other report must not undo that.
   * `hiddenAt` cannot say who hid a row, which is why the answer comes from the
   * reports.
   *
   * **That read is now stable until the restore, because of the lock.** It
   * used to race: a second moderator's `HIDE` on another report of the same
   * auto-hidden target could commit its `REVIEWED` between this read and the
   * restore, and the restore then reversed a deliberate hide, which a
   * re-read-and-re-hide compensation had to repair after the fact. Under the
   * target lock that `HIDE` waits for this review to commit, and then finds the
   * target visible and hides it itself, so there is nothing to compensate for.
   * The read is also the transaction's first plain `SELECT`, so its snapshot is
   * taken after the lock was granted — the `blocks.ts` REPEATABLE READ hazard
   * cannot hide a competitor's committed verdict from it.
   */
  async review(
    actor: CommunityActor,
    input: { reportId: string; action: "HIDE" | "DISMISS"; note?: string },
  ): Promise<ReviewResult> {
    const moderator = requireModerator(actor);
    const note = this.boundNote(input.note);

    const report = await this.reports.findById(input.reportId);
    if (report === null) {
      throw new ContentUnavailableError();
    }

    const status = input.action === "HIDE" ? "REVIEWED" : "DISMISSED";
    const selfFiled = report.reporterId === moderator.userId;

    const result = await this.reviews.run(
      async ({ reports, hider, audit }): Promise<ReviewResult | null> => {
        await reports.lockTarget(report.targetType, report.targetId);

        const won = await reports.resolve({
          reportId: report.id,
          status,
          reviewedById: moderator.userId,
          reviewNote: note,
        });
        if (!won) {
          // The report was read in full above, so this is access, and it is
          // recorded as an outcome that cannot be mistaken for a decision.
          await audit.recordModeratorAction({
            moderatorId: moderator.userId,
            action: "community.moderation.review",
            targetId: report.id,
            metadata: {
              attempted: input.action,
              outcome: "ALREADY_RESOLVED",
              selfFiled,
            },
          });
          return null;
        }

        let targetHidden = false;
        let targetRestored = false;
        let siblingsResolved = 0;
        if (input.action === "HIDE") {
          targetHidden = await hider.hide(
            report.targetType,
            report.targetId,
            this.host.now(),
          );
          siblingsResolved = await reports.resolveSiblings({
            targetType: report.targetType,
            targetId: report.targetId,
            exceptReportId: report.id,
            status,
            reviewedById: moderator.userId,
          });
        } else {
          const counts = await reports.countsFor(
            report.targetType,
            report.targetId,
          );
          if (!counts.hasReviewedReport) {
            targetRestored = await hider.restore(
              report.targetType,
              report.targetId,
            );
          }
        }

        // After the outcome is known, because the record names it; inside the
        // transaction, so the decision and its record cannot be separated. A
        // moderator reviewing a report they filed themselves is allowed, and
        // is visible here.
        await audit.recordModeratorAction({
          moderatorId: moderator.userId,
          action: "community.moderation.review",
          targetId: report.id,
          metadata: {
            decision: input.action,
            outcome: status,
            targetHidden,
            targetRestored,
            siblingsResolved,
            selfFiled,
          },
        });

        return { reportId: report.id, status, targetHidden, targetRestored };
      },
    );

    // After the commit, so the refusal's audit entry is kept.
    if (result === null) {
      throw new AlreadyResolvedError();
    }
    return result;
  }

  /**
   * Who the reported user is, on the platform.
   *
   * **The one place Community's pseudonymity is deliberately exited** (spec
   * §13.3), and every constraint below exists to keep that exit narrow.
   *
   * **The input names a report, not a user.** `QueuedReport` carries no
   * `reportedUserId` by construction, so a client has no user id to send and
   * must not be handed a way to get one; the id comes off the stored row here.
   * That also means an unmasking cannot be requested in the abstract — there
   * is always a filed report behind it, which is what makes the audit trail
   * answer "why" and not merely "who". A handle-to-person lookup taking a
   * handle would have none of that.
   *
   * **Exactly one id reaches the host.** The stored report carries
   * `reporterId` too, and §13.4 forbids exposing a reporter to anyone at all.
   * Passing the report's ids as a pair would unmask both ends of a complaint
   * in one call, which is the single worst thing this module could do.
   *
   * **Two entries are written, and the service's goes first.** The port audits
   * the disclosure itself — that is its contract, and `FakeCommunityHost` and
   * `StandaloneHostAdapter` both honour it — but the port takes ids and
   * nothing else, so the row it writes cannot say which report warranted the
   * call. This writes that justification, keyed on the report, *before*
   * reaching the host, mirroring `StandaloneHostAdapter`'s own audit-first
   * order and for the same reason: if one of the two is going to be missing,
   * it must be the disclosure that never happened, never the disclosure that
   * did. The cost is that a failed resolution still leaves a justification
   * row, which reads as an attempt — and an attempt is a true thing to record.
   *
   * **Any status is resolvable, deliberately.** A referral to student conduct
   * usually follows a hide rather than preceding it, so gating this on `OPEN`
   * would make the queue's Hidden tab the one place the escalation is not
   * available. The report being resolved is not evidence that nothing further
   * is owed.
   *
   * **An unknown id is `ContentUnavailableError`**, as in `review`, so a probe
   * cannot enumerate report ids by watching which refusals differ.
   *
   * **A reported user with no platform account is `account: null`.** The port
   * leaves unresolvable ids out of its map rather than failing, and the
   * moderator already knows the report exists, so there is nothing a refusal
   * would protect.
   */
  async identify(
    actor: CommunityActor,
    input: { reportId: string },
  ): Promise<ReportedIdentity> {
    const moderator = requireModerator(actor);

    const report = await this.reports.findById(input.reportId);
    if (report === null) {
      throw new ContentUnavailableError();
    }

    // Before the host, for the reason above. `metadata.contentId` is the
    // reported post or comment; the entry's own `targetId` is the report.
    //
    // `selfFiled` as in `review` (SCRUM-804). A moderator is also a member and
    // can report any post they can see, so "report it, then identify my own
    // report" unmasks anyone visible. That stays allowed — refusing it is a
    // policy decision for spec §17.4 — but the row must say so on its face,
    // rather than leave an auditor to join against the report's reporter. A
    // boolean, not the reporter's id: when it is true the reporter is this
    // row's own actor, and when it is false §13.4 keeps them unnamed.
    await this.host.recordModeratorAction({
      moderatorId: moderator.userId,
      action: "community.moderation.identify",
      targetId: report.id,
      metadata: {
        targetType: report.targetType,
        contentId: report.targetId,
        reason: report.reason,
        selfFiled: report.reporterId === moderator.userId,
      },
    });

    const resolved = await this.host.resolvePlatformIdentities(
      moderator.userId,
      [report.reportedUserId],
    );
    const identity = resolved.get(report.reportedUserId);

    return {
      reportId: report.id,
      // Field by field, never a spread of the port's type: see
      // `ReportedIdentity` for why this stays tedious on purpose.
      account: identity
        ? {
            userId: identity.userId,
            name: identity.name,
            email: identity.email,
          }
        : null,
    };
  }

  /**
   * Stops the reported member from writing (SCRUM-786).
   *
   * **The input names a report, not a user or a handle**, for the reason
   * `identify` gives: the client has no user id to send and must not be handed
   * one, and a suspension cannot be requested in the abstract. There is always
   * a filed report behind it, which the audit entry names, so the trail says
   * why as well as who. Lifting takes a report too: any report on the member
   * will do, and the queue's resolved tabs keep them findable.
   *
   * **What a suspension stops, and what it leaves.** The profile resolves to a
   * `suspended` actor, which every member-tier procedure refuses: posting,
   * commenting, editing, deleting, voting, saving and reporting, and the
   * member-tier reads with them. The feed stays readable, as it is for any
   * signed-in student. What the member already posted stays up under their
   * handle and is moderated item by item, as before. Taking it all down would
   * be a different decision, and the queue already makes each one.
   *
   * **A moderator cannot suspend themselves.** A suspended moderator does not
   * moderate, so nobody would be left holding the decision to lift it — the
   * one suspension that could not be undone from inside Community. It is
   * refused before anything is written, so, like an unknown report id, it
   * leaves no audit entry.
   *
   * **The change and its audit entry are one transaction**, the review's
   * (SCRUM-791), so neither commits without the other. The entry is written
   * whether or not the profile moved: suspending a profile another moderator
   * already suspended is still a moderator deciding to, and the row says so
   * with `changed: false`.
   */
  async suspend(
    actor: CommunityActor,
    input: { reportId: string },
  ): Promise<SuspensionResult> {
    return this.setSuspension(actor, input.reportId, true);
  }

  /**
   * Lets a suspended member write again (SCRUM-786). The mirror of
   * {@link suspend}, and everything said there about the report, the
   * transaction and the audit entry holds here too.
   */
  async unsuspend(
    actor: CommunityActor,
    input: { reportId: string },
  ): Promise<SuspensionResult> {
    return this.setSuspension(actor, input.reportId, false);
  }

  private async setSuspension(
    actor: CommunityActor,
    reportId: string,
    suspend: boolean,
  ): Promise<SuspensionResult> {
    const moderator = requireModerator(actor);

    const report = await this.reports.findById(reportId);
    if (report === null) {
      throw new ContentUnavailableError();
    }

    if (suspend && report.reportedUserId === moderator.userId) {
      throw new NotEligibleError("You can't suspend your own account.");
    }

    // The profile is read here, outside the transaction, only to name it; the
    // conditional update inside decides whether it moved. A reported user with
    // no profile is unreachable while reports require content a member wrote,
    // and is refused as any other absence is.
    const profile = (
      await this.profiles.findManyByUserIds([report.reportedUserId])
    ).get(report.reportedUserId);
    if (profile === undefined) {
      throw new ContentUnavailableError();
    }

    const changed = await this.reviews.run(async ({ profiles, audit }) => {
      const moved = suspend
        ? await profiles.suspend(profile.id, this.host.now())
        : await profiles.lift(profile.id);

      await audit.recordModeratorAction({
        moderatorId: moderator.userId,
        action: suspend
          ? "community.moderation.suspend"
          : "community.moderation.unsuspend",
        targetId: profile.id,
        // `selfFiled` as in `review` and `identify`: a moderator can report a
        // member and then suspend them on their own report, which is allowed
        // and must be visible on the row's face.
        metadata: {
          reportId: report.id,
          changed: moved,
          selfFiled: report.reporterId === moderator.userId,
        },
      });

      return moved;
    });

    return { handle: profile.handle, suspended: suspend, changed };
  }

  /** A note is optional, so a blank one is no note, as with a report message. */
  private boundNote(raw: string | undefined): string | null {
    if (raw === undefined || !hasVisibleText(raw)) {
      return null;
    }
    return requireBoundedText("Note", raw, REVIEW_NOTE_MAX_LENGTH);
  }
}

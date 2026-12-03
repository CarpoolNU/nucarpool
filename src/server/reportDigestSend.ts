import { randomUUID } from "crypto";
import { ReportDigestStatus, type PrismaClient } from "@prisma/client";
import type { SendTemplatedEmailCommand, SESClient } from "@aws-sdk/client-ses";
import {
  generateAdminReportDigestEmailParams,
  isDeliverableRecipient,
} from "./emailParams";
import {
  formatReasonBreakdown,
  summariseReports,
  type DigestReportRow,
  type ReportDigestSummary,
} from "./reportDigest";
import {
  formatReportingWindow,
  previousCompletedWeek,
  type ReportingWindow,
} from "./reportDigestWindow";
import {
  claimDigestWindow,
  DIGEST_CLAIM_LEASE_MS,
  markDigestSent,
  releaseDigestClaim,
  type ReportDigestStore,
} from "./db/reportDigestDelivery";

/**
 * Sending the weekly admin report digest.
 *
 * The five pieces this assembles each live somewhere they can be tested on
 * their own, and this file is only the order they go in:
 *
 *   `reportDigestWindow.ts`      which week, derived from the calendar
 *   `reportDigestDelivery.ts`    whether that week has already been sent
 *   `reportDigest.ts`            the counts, from two columns of `Report`
 *   `reportDigestRecipient.ts`   where it goes: one configured address
 *   `emailParams.ts`             the `TemplateData`
 *
 * ## Why only critical reports mail anybody on filing
 *
 * Mailing every admin the moment any report is filed is right for a report
 * that cannot wait and wrong for the other five reasons: 20 reports per
 * reporter per day are allowed, each one would mail the whole roster, and
 * mail that is mostly not urgent stops being read — which costs the alerts
 * that are. `reports.create` consults `isCriticalReportReason`, and
 * everything else arrives here.
 *
 * **A critical report is in both.** It mails immediately *and* is counted in
 * the week's digest, because the digest is the complete picture of a week
 * rather than the leftovers, and an admin reconciling the two should not find
 * the urgent ones missing from the summary.
 *
 * ## Why a digest is sent even when nothing was reported
 *
 * An empty week still sends, and that is a decision rather than an oversight.
 * A silent week is indistinguishable from a digest that is broken — an expired
 * credential, an unpublished template, a trigger that stopped firing — and
 * this is the mechanism telling staff that a safety queue needs attention, so
 * failing silently is the one failure mode it must not have. One mail a week
 * saying "no reports" is a cheap heartbeat.
 *
 * `REPORT_DIGEST_SEND_WHEN_EMPTY` is the one place to change that.
 *
 * ## The email budget
 *
 * This claims none, for exactly the reasons `adminReportAlert.ts` argues at
 * length about the immediate alert: `claimEmailBudget` is keyed to the sender,
 * there is no sender here at all, and the recipients are staff resolved from
 * `Permission` rather than an address anybody can choose — so the abuse the
 * budget exists to prevent is structurally impossible on this path. A reserved
 * key of its own would be worse than nothing: a global cap on digests is
 * spendable by whatever else claimed it, which would silence a week's digest
 * to protect a quota nobody is competing for. One mail a week to staff needs
 * no cap.
 */

/** Whether a week with no reports still sends a digest. See the note above. */
export const REPORT_DIGEST_SEND_WHEN_EMPTY = true;

/**
 * The Prisma surface the digest needs: the delivery table and the report rows.
 *
 * **Not `user`.** The digest goes to one configured address and never to the
 * admin roster (SCRUM-818), so it has no reason to read users at all, and
 * leaving the delegate out of the type makes a roster lookup a compile error
 * rather than a review comment.
 */
export type ReportDigestPrisma = ReportDigestStore &
  Pick<PrismaClient, "report">;

export type DigestPreview = {
  window: ReportingWindow;
  windowLabel: string;
  summary: ReportDigestSummary;
  recipientCount: number;
};

export type DigestRunOutcome =
  | ({ status: "sent"; attempt: number } & DigestPreview)
  | {
      status: "skipped";
      window: ReportingWindow;
      /**
       * `already_sent` — delivered previously; the retry guard working.
       * `no_recipients` — the configured recipient is not deliverable in
       *   this deployment (staging mails gmail.com only). Startup validation
       *   in `parseDigestRecipient` refuses that configuration first; this is
       *   the second layer.
       * `empty_week` — no reports, and sending when empty is switched off.
       */
      reason: "already_sent" | "no_recipients" | "empty_week";
    }
  | {
      status: "skipped";
      window: ReportingWindow;
      /**
       * Another run holds an unexpired claim. That is either a live run or one
       * that died holding it — a crash, a timeout — and only the times below
       * tell the two apart (SCRUM-816).
       */
      reason: "held_by_another_run";
      claimedAt: Date | null;
      /** When the claim lapses and the week becomes claimable again. */
      claimExpiresAt: Date | null;
    }
  | {
      status: "failed";
      window: ReportingWindow;
      /**
       * `send_failed` — SES definitely did not take the message: it answered
       * with a refusal, or the run failed before asking. The claim was
       * released, so resending this week is safe.
       *
       * `delivery_unknown` — SES's answer never arrived (a timeout, a dropped
       * connection) or was a server error, so it may have accepted the mail.
       * The claim is **kept**, so no automatic retry can send it again; a
       * human decides.
       *
       * `state_not_recorded` — SES accepted the mail but the `SENT` write did
       * not land, so the row does not say the week was delivered. The claim is
       * kept for the same reason. Resending would mail every admin twice.
       */
      reason: "send_failed" | "delivery_unknown" | "state_not_recorded";
    };

/**
 * Whether an error from `ses.send` proves SES did **not** take the message.
 *
 * `SendTemplatedEmail` is not idempotent, so this is the line between a safe
 * retry and a second email to every admin, and it errs towards "unknown".
 * Only two things prove a negative:
 *
 *  - **An answer from SES refusing it**: a modelled service exception with a
 *    4xx status — `TemplateDoesNotExist`, `MessageRejected`, `AccessDenied`,
 *    `Throttling`. SES replied, and the reply was no.
 *  - **A failure before the request was signed**: no credentials could be
 *    loaded, so SES was never asked.
 *
 * Everything else — a 5xx, a timeout, a reset connection, an error with no
 * HTTP status at all — leaves open that SES accepted the message and the
 * reply was lost, so it is not a proven rejection.
 */
export const isDefiniteSesRejection = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const { name, $metadata } = error as {
    name?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };

  if (name === "CredentialsProviderError") {
    return true;
  }

  const status = $metadata?.httpStatusCode;
  return typeof status === "number" && status >= 400 && status < 500;
};

/** How many times the `SENT` write is attempted once SES has accepted. */
const RECORD_ATTEMPTS = 3;

/** The waits between those attempts, in milliseconds. */
const RECORD_RETRY_DELAYS_MS = [250, 1000];

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The two columns of `Report` a digest may read.
 *
 * `select` is explicit and narrow on purpose. `Report` also holds the
 * reporter's `message` and the `conversationSnapshot` copied off a
 * conversation, and the privacy guarantee is easiest to keep when the content
 * is never fetched in the first place — a value that was never read cannot be
 * interpolated into an email by a later edit. `reportDigest.ts` states the
 * same boundary at the type level.
 *
 * Half-open on `dateCreated`: `gte` the Monday, `lt` the next Monday. A report
 * filed at the exact boundary instant belongs to the week that is opening,
 * counted once, and the `[status, dateCreated]` index serves the range.
 */
export const collectDigestRows = async (
  prisma: Pick<PrismaClient, "report">,
  window: ReportingWindow,
): Promise<DigestReportRow[]> =>
  prisma.report.findMany({
    where: { dateCreated: { gte: window.start, lt: window.end } },
    select: { reportedUserId: true, reason: true },
  });

/**
 * What a digest for this instant's week would say, touching no state.
 *
 * Used by `scripts/send-report-digest.ts` for its dry run, so that an operator
 * can see the week, the counts and whether the configured recipient is
 * deliverable without claiming the window or sending anything. Nothing here
 * writes, which is what makes the script safe to point at production without
 * `--apply`.
 */
export const previewReportDigest = async (
  prisma: ReportDigestPrisma,
  recipient: string,
  now: Date = new Date(),
  window: ReportingWindow = previousCompletedWeek(now),
): Promise<DigestPreview> => {
  const rows = await collectDigestRows(prisma, window);

  return {
    window,
    windowLabel: formatReportingWindow(window),
    summary: summariseReports(rows),
    recipientCount: isDeliverableRecipient(recipient) ? 1 : 0,
  };
};

/**
 * Gives the claim back after a failure that proves nothing was sent, so the
 * same week can be sent again.
 *
 * Releasing can itself fail, and a failure here must not mask the one that
 * caused it. An unreleased claim expires on its own after
 * `DIGEST_CLAIM_LEASE_MS`, so the window is still sendable, just later.
 */
const releaseAfterFailure = async (
  prisma: ReportDigestPrisma,
  window: ReportingWindow,
  token: string,
  error: unknown,
): Promise<DigestRunOutcome> => {
  // `AdminReportDigestTemplate` lives in AWS, not in this repository. Until
  // someone runs `python3 scripts/emailtemplate.py --apply`, SES answers
  // every send here with `TemplateDoesNotExist` and this is the line that
  // will say so.
  console.error("Could not send the weekly admin report digest", error);

  try {
    await releaseDigestClaim(prisma, window, token);
  } catch (releaseError) {
    console.error(
      "Could not release the report digest claim after a failed send",
      releaseError,
    );
  }

  return { status: "failed", window, reason: "send_failed" };
};

/**
 * Writes `SENT` once SES has accepted the message, retrying a write that
 * throws. Resolves `true` when the row records the delivery.
 *
 * A thrown write is retried because SES has already delivered by now, so the
 * only alternative is a week that is delivered but not recorded. A write that
 * *returns* `false` is not retried: the token no longer holds the claim, which
 * is deterministic.
 *
 * One case needs a read. A write can commit and still throw, when the reply is
 * lost, and the retry then matches nothing because the write that did land
 * cleared the token. So after an earlier attempt threw, a refusal is checked
 * against the row. Without an earlier throw it is not — a `SENT` row then
 * records whichever run took the claim over, and adopting it would hide a
 * duplicate.
 */
const recordDelivery = async (
  prisma: ReportDigestPrisma,
  window: ReportingWindow,
  token: string,
  delivered: { reportCount: number; recipientCount: number },
  now: Date,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> => {
  let earlierAttemptThrew = false;

  for (let attempt = 1; attempt <= RECORD_ATTEMPTS; attempt += 1) {
    try {
      if (await markDigestSent(prisma, window, token, delivered, now)) {
        return true;
      }
      if (!earlierAttemptThrew) {
        return false;
      }

      const row = await prisma.reportDigestDelivery.findUnique({
        where: { windowStart: window.start },
        select: { status: true },
      });
      return row?.status === ReportDigestStatus.SENT;
    } catch (error) {
      earlierAttemptThrew = true;
      console.error("Could not record the report digest as delivered", {
        windowStart: window.start.toISOString(),
        attempt,
        error,
      });
      if (attempt < RECORD_ATTEMPTS) {
        await sleep(RECORD_RETRY_DELAYS_MS[attempt - 1]);
      }
    }
  }

  return false;
};

/**
 * Claims the window, sends the digest, and records the delivery.
 *
 * Resolves rather than rejecting on every outcome, like `notifyAdminsOfReport`
 * — a caller should not have to catch anything to find out what happened, and
 * the script turns the outcome into an exit code.
 *
 * The order is the whole design. The claim comes **before** the read, so two
 * concurrent runs cannot both do the work, and the send comes before the
 * `SENT` write, so a failed send cannot leave a window marked delivered.
 *
 * **The claim is given back only while nothing can have been sent**
 * (SCRUM-816). The run is three phases, and each fails differently:
 *
 *  1. Before SES is asked — the reads, building the message. A failure proves
 *     nothing went out, so the claim is released and resending is safe.
 *  2. The send. A refusal from SES is the same as phase 1. Anything else may
 *     have been accepted with the reply lost, so the claim is **kept**
 *     (`delivery_unknown`).
 *  3. After SES accepted. Every admin has the mail, so the claim is **kept**
 *     whatever happens to the `SENT` write (`state_not_recorded`).
 *
 * A kept claim makes every other run in the next `DIGEST_CLAIM_LEASE_MS` skip
 * with `held_by_another_run`, which is what stops an automatic retry from
 * mailing the week a second time. After that it is a human's decision.
 *
 * **`recipient` is the only address the digest goes to** (SCRUM-818). It is
 * required, the caller has already validated it with `parseDigestRecipient`,
 * and there is no roster to fall back to.
 *
 * `sleep` is supplied by tests, so the bounded retry of the `SENT` write does
 * not wait in real time.
 */
export const sendReportDigest = async (
  prisma: ReportDigestPrisma,
  ses: Pick<SESClient, "send">,
  now: Date = new Date(),
  options: {
    recipient: string;
    window?: ReportingWindow;
    token?: string;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<DigestRunOutcome> => {
  const window = options.window ?? previousCompletedWeek(now);
  // Supplied by tests; a fresh uuid per run otherwise, which is all the token
  // has to be — it identifies one attempt, and nothing reads it as data.
  const token = options.token ?? randomUUID();
  const windowStart = window.start.toISOString();

  const claim = await claimDigestWindow(prisma, window, token, now);
  if (!claim.claimed) {
    if (claim.reason === "already_sent") {
      return { status: "skipped", window, reason: claim.reason };
    }

    const claimExpiresAt = claim.claimedAt
      ? new Date(claim.claimedAt.getTime() + DIGEST_CLAIM_LEASE_MS)
      : null;
    // A warning, not an error: two live runs racing is the claim working. If
    // the holder died, the run that left the claim behind has already failed
    // and alarmed; this line dates the claim so that is easy to check.
    console.warn("Report digest week is held by another run's claim", {
      windowStart,
      claimedAt: claim.claimedAt?.toISOString() ?? null,
      claimExpiresAt: claimExpiresAt?.toISOString() ?? null,
    });
    return {
      status: "skipped",
      window,
      reason: claim.reason,
      claimedAt: claim.claimedAt,
      claimExpiresAt,
    };
  }

  // Phase 1: everything before SES is asked.
  let prepared: {
    summary: ReportDigestSummary;
    windowLabel: string;
    recipientCount: number;
    command: SendTemplatedEmailCommand;
  };
  try {
    const rows = await collectDigestRows(prisma, window);

    const summary = summariseReports(rows);
    const windowLabel = formatReportingWindow(window);

    if (!isDeliverableRecipient(options.recipient)) {
      // The second layer behind `parseDigestRecipient`, which refuses this
      // configuration at startup: the same rule every staging email obeys.
      // The claim goes back so that a recipient fixed later still gets this
      // week's digest.
      await releaseDigestClaim(prisma, window, token);
      return { status: "skipped", window, reason: "no_recipients" };
    }

    if (summary.reportCount === 0 && !REPORT_DIGEST_SEND_WHEN_EMPTY) {
      await releaseDigestClaim(prisma, window, token);
      return { status: "skipped", window, reason: "empty_week" };
    }

    // Imported here rather than at module scope. The type-only import above
    // is erased, and `@aws-sdk/client-ses` throws `ReferenceError:
    // TextDecoder is not defined` from its CBOR submodule under jsdom — so a
    // module-scope import makes component suites fail to *load* several files
    // away from anything to do with email. `adminReportAlert.ts` defers it
    // for the same reason.
    const { SendTemplatedEmailCommand } = await import("@aws-sdk/client-ses");

    prepared = {
      summary,
      windowLabel,
      recipientCount: 1,
      command: new SendTemplatedEmailCommand(
        generateAdminReportDigestEmailParams({
          recipientEmail: options.recipient,
          windowLabel,
          reasonBreakdown: formatReasonBreakdown(summary),
          reportCount: summary.reportCount,
          uniqueReportedUserCount: summary.uniqueReportedUserCount,
          repeatedReportedUserCount: summary.repeatedReportedUserCount,
          highestReportsAboutOneUser: summary.highestReportsAboutOneUser,
          criticalReportCount: summary.criticalReportCount,
        }),
      ),
    };
  } catch (error) {
    return releaseAfterFailure(prisma, window, token, error);
  }

  // Phase 2: the send.
  let messageId: string | undefined;
  try {
    const result = await ses.send(prepared.command);
    messageId = result?.MessageId;
  } catch (error) {
    if (isDefiniteSesRejection(error)) {
      return releaseAfterFailure(prisma, window, token, error);
    }

    console.error(
      "SES did not confirm whether it accepted the weekly admin report " +
        "digest. The claim is kept so no automatic retry can send this week " +
        "a second time.",
      { windowStart, error },
    );
    return { status: "failed", window, reason: "delivery_unknown" };
  }

  // Phase 3: SES has accepted; every admin has the mail from here on. Logged
  // before the `SENT` write so that a run which fails to record it still
  // leaves proof of delivery in the logs.
  console.log("Report digest accepted by SES", { windowStart, messageId });

  const recorded = await recordDelivery(
    prisma,
    window,
    token,
    {
      reportCount: prepared.summary.reportCount,
      recipientCount: prepared.recipientCount,
    },
    now,
    options.sleep ?? wait,
  );

  if (!recorded) {
    // Delivered and not recorded: either the `SENT` write kept failing, or
    // this run's lease expired and another run took the week over. Either
    // way the claim is not released and `SENT` is not forced — releasing
    // would invite a second copy, and forcing would overwrite whatever a new
    // owner is doing. Logged at error level because a human has to decide
    // what this week's row should say.
    console.error(
      "Report digest was sent but could not be recorded as delivered. Do " +
        "not resend this week.",
      { windowStart, messageId },
    );
    return { status: "failed", window, reason: "state_not_recorded" };
  }

  return {
    status: "sent",
    attempt: claim.attempt,
    window,
    windowLabel: prepared.windowLabel,
    summary: prepared.summary,
    recipientCount: prepared.recipientCount,
  };
};

// First, so a missing NEXT_PUBLIC_ENV refuses to start before anything else
// in the graph runs. See the file for why this is not left to `deployEnv.ts`.
import "./requireDeployEnv";
// Second, so a missing or invalid REPORT_DIGEST_RECIPIENT refuses to start
// before anything can be claimed or sent (SCRUM-818).
import { digestRecipient } from "./digestRecipient";
import { PrismaClient } from "@prisma/client";
import { SESClient } from "@aws-sdk/client-ses";
import {
  sendReportDigest,
  type DigestRunOutcome,
  type ReportDigestPrisma,
} from "../../src/server/reportDigestSend";
import {
  formatReportingWindow,
  formatWeekArgument,
  type ReportingWindow,
} from "../../src/server/reportDigestWindow";
import {
  parseDigestArgs,
  resolveDigestWindow,
} from "../../scripts/send-report-digest";

/**
 * The EventBridge Scheduler target for the weekly admin report digest.
 *
 * **This is an adapter and nothing else.** It decides which week to send by
 * calling the same `resolveDigestWindow` the script calls, and it sends by
 * calling the same `sendReportDigest`, so the window derivation and the
 * compare-and-swap delivery claim exist in exactly one place and are covered
 * by the tests that run against a real MySQL. The only logic that is new
 * here is the mapping from a `DigestRunOutcome` onto a Lambda invocation
 * result, which is the one thing a script's exit code could not express.
 *
 * ## Why the trigger is allowed to be unreliable
 *
 * EventBridge Scheduler invokes this asynchronously, Lambda retries an
 * invocation that throws, and a schedule can still be late, dropped or fired
 * twice. None of that threatens correctness: the window comes from the
 * calendar rather than from when this ran, and `claimDigestWindow` is a
 * compare-and-swap on one row, so a late run, a double run, a retry and two
 * concurrent runs all produce exactly one digest per week. A run that may
 * already have delivered keeps its claim (SCRUM-816), so a retry meets
 * `held_by_another_run` rather than sending again. That property is what
 * makes the trigger a replaceable choice rather than a design constraint.
 *
 * ## Why this does not import `src/server/ses.ts`
 *
 * That module reads its credentials from `serverEnv`, which `envsafe`
 * validates at import time — all fourteen variables, including the Azure,
 * Google and Pusher secrets this job has no use for. Importing it would mean
 * copying the application's entire secret set into a Lambda that sends one
 * email a week.
 *
 * A Lambda does not need copied credentials at all. The SES client below is
 * constructed with no `credentials` key, so the SDK resolves them from the
 * execution role, and the only AWS permission the role carries is
 * `ses:SendTemplatedEmail`. **That is the reason this ticket chose a Lambda:**
 * the credentials stay where the SES identity already lives, and nothing new
 * is handed to CI.
 *
 * ## The environment this does need
 *
 * `DATABASE_URL`, and `NEXT_PUBLIC_ENV`, which `emailParams.ts` reads to decide
 * whether staging's gmail-only recipient filter applies. It reads it through
 * `src/utils/env/deployEnv.ts`, which validates that one variable, rather
 * than through `browserEnv`, which would also require the app's Mapbox,
 * Mixpanel and Pusher values (SCRUM-739). `environment.test.ts` loads this
 * file under exactly that environment, so a new import that drags `browserEnv`
 * or `serverEnv` into the graph fails a test rather than the first run.
 *
 * A missing `NEXT_PUBLIC_ENV` refuses to start, through `requireDeployEnv.ts`,
 * rather than reading as `development`, which would turn staging's filter off.
 *
 * `REPORT_DIGEST_RECIPIENT` names the **one** address the digest goes to —
 * the shared inbox `NUCarpool@northeastern.edu` in production (SCRUM-818). It
 * replaces the admin roster entirely and has no fallback to it. A missing or
 * invalid value, a production value other than the shared inbox, or a staging
 * value the gmail.com rule would refuse (the shared inbox included) refuses
 * to start, through `digestRecipient.ts`.
 *
 * `REGION_AWS` is the repository's name for SES's region and is read here for
 * the same purpose, falling back to the `AWS_REGION` the Lambda runtime always
 * sets. The two differ whenever the function is deployed outside the region
 * holding the SES identity, which is why the fallback is not the only source.
 */

/**
 * What the schedule sends. `{}` in normal operation.
 *
 * `week` exists for a manual re-run from the console — the Lambda equivalent of
 * the script's `--week` and of a `workflow_dispatch` button. It is typed
 * `unknown` because this payload is **input, not trusted configuration**: a
 * hand-typed console invocation is exactly where a malformed date appears, and
 * a wrong week here would send a digest covering reports nobody asked about.
 */
export type ReportDigestEvent = {
  week?: unknown;
} | null;

/** The clients the job needs, injected so the tests supply fakes. */
export type ReportDigestDeps = {
  prisma: ReportDigestPrisma;
  ses: Pick<SESClient, "send">;
  /** The validated `REPORT_DIGEST_RECIPIENT`: the only address mailed. */
  recipient: string;
};

/**
 * Which week this invocation covers.
 *
 * A `week` in the payload is validated by handing it to the script's own
 * `parseDigestArgs`, rather than by a second copy of the date pattern here.
 * That function already rejects anything that is not `YYYY-MM-DD` and already
 * carries the reason it has to — and `resolveDigestWindow` then applies the
 * noon-UTC reading that stops a Monday from selecting the preceding week in
 * `America/New_York`. Both of those are decisions with a comment attached
 * somewhere else; neither is restated.
 */
export const resolveEventWindow = (event: ReportDigestEvent, now: Date) => {
  const week = event?.week;

  if (week === undefined || week === null) {
    return resolveDigestWindow({ apply: true }, now);
  }

  if (typeof week !== "string") {
    throw new Error(
      `the "week" field must be a string like 2026-09-28; received ${typeof week}.`,
    );
  }

  return resolveDigestWindow(parseDigestArgs(["--week", week]), now);
};

/**
 * Runs the digest and turns the outcome into a Lambda result.
 *
 * **A `failed` outcome throws.** That is the whole observability design: a
 * thrown error is what increments the function's `Errors` metric, which is
 * what the CloudWatch alarm in `template.yaml` watches and what sends the mail
 * saying the digest is broken. Returning a `{ status: "failed" }` object
 * instead would make a broken digest a *successful* invocation, and a safety
 * mechanism that fails silently looks exactly like a quiet week — the failure
 * mode `REPORT_DIGEST_SEND_WHEN_EMPTY` exists to keep the recipients from
 * having to guess at.
 *
 * Every `skipped` outcome returns normally, because each one is the mechanism
 * working rather than a fault: `already_sent` is the duplicate guard;
 * `held_by_another_run` is the claim protecting a week another run holds —
 * a live one, or one that already failed and alarmed, which the outcome's
 * `claimedAt` dates; and the other two released the claim so a later run
 * still sends the week.
 */
export const runReportDigest = async (
  deps: ReportDigestDeps,
  event: ReportDigestEvent = null,
  now: Date = new Date(),
): Promise<DigestRunOutcome> => {
  const window = resolveEventWindow(event, now);
  const windowLabel = formatReportingWindow(window);

  const outcome = await sendReportDigest(deps.prisma, deps.ses, now, {
    recipient: deps.recipient,
    window,
  });

  if (outcome.status === "sent") {
    // Counts only, matching what the digest itself carries. `reportDigest.ts`
    // keeps reporter text and conversation snapshots out of the summary type,
    // and a log line is just as readable by anyone with log access.
    console.log("Report digest sent", {
      window: windowLabel,
      attempt: outcome.attempt,
      reportCount: outcome.summary.reportCount,
      recipientCount: outcome.recipientCount,
    });
    return outcome;
  }

  if (outcome.status === "skipped") {
    console.log("Report digest skipped", {
      window: windowLabel,
      reason: outcome.reason,
    });
    return outcome;
  }

  // `reportDigestSend.ts` has already logged the underlying cause at error
  // level by this point, so this adds the week, the classification and what
  // to do about it rather than restating it.
  throw new Error(failureMessage(outcome.reason, window, windowLabel));
};

/**
 * What a thrown failure tells whoever reads the alarm.
 *
 * **No failure is retried by next Monday's run** (SCRUM-816). A scheduled run
 * always covers the week that just ended, so it sends a different week. The
 * only automatic retries are Lambda's own, minutes later; after those, a week
 * still unsent stays unsent until somebody invokes the function with the
 * payload named here. Each message says whether doing that is safe.
 */
const failureMessage = (
  reason: "send_failed" | "delivery_unknown" | "state_not_recorded",
  window: ReportingWindow,
  windowLabel: string,
): string => {
  const payload = JSON.stringify({ week: formatWeekArgument(window) });
  const row =
    `report_digest_delivery for window_start ` + window.start.toISOString();

  switch (reason) {
    case "send_failed":
      return (
        `The digest for ${windowLabel} was not sent: SES refused it, or the ` +
        `run failed before asking. The claim was released, so resending is ` +
        `safe. Next Monday's run covers a different week, so if a retry has ` +
        `not delivered this one (${row} is not SENT), invoke the function ` +
        `with ${payload}. If SES reported TemplateDoesNotExist, publish the ` +
        `template first with python3 scripts/emailtemplate.py --apply.`
      );
    case "delivery_unknown":
      return (
        `SES did not confirm whether it accepted the digest for ` +
        `${windowLabel}: the reply was lost or SES had a server error. The ` +
        `claim is kept, so no automatic retry will send it again. Check ` +
        `whether the digest arrived before doing anything. If it did not, ` +
        `invoke the function with ${payload} once the claim in ${row} has ` +
        `expired (15 minutes after claimed_at); resending one that did ` +
        `arrive mails every admin twice.`
      );
    case "state_not_recorded":
      return (
        `The digest for ${windowLabel} was sent but could not be recorded as ` +
        `delivered. Do not resend it: SES accepted the mail. Check ${row}; ` +
        `the logs carry SES's MessageId as proof of delivery.`
      );
  }
};

/**
 * The live clients, built once per execution environment rather than per
 * invocation, so a warm container reuses the database pool and the TLS
 * connection to SES — the same reasoning `src/server/ses.ts` gives for not
 * building a client per request.
 *
 * Memoised behind a function rather than constructed at module scope so that
 * importing this file has no side effects, which is what lets the test import
 * `runReportDigest` without opening a database connection.
 *
 * Deliberately never `$disconnect()`ed. A Lambda container is frozen between
 * invocations rather than exited, so disconnecting at the end of each run
 * would discard a pool the next invocation would otherwise reuse and buy
 * nothing.
 */
let cached: ReportDigestDeps | undefined;

/**
 * The SES client the Lambda sends with.
 *
 * **One attempt per send** (SCRUM-816). The SDK's default policy retries on
 * exactly the errors that leave delivery unknown — a timeout, a reset
 * connection, a 5xx — and `SendTemplatedEmail` is not idempotent, so each of
 * those retries could be a second email that the delivery claim never sees.
 * With one attempt, those errors reach `sendReportDigest`, which keeps the
 * claim rather than guessing. A transient refusal such as `Throttling` is
 * still retried, by Lambda re-invoking the function after the claim is
 * released.
 *
 * Exported so the test can check the configuration without opening a
 * connection.
 */
export const buildSesClient = (): SESClient =>
  new SESClient({
    region: process.env.REGION_AWS || process.env.AWS_REGION,
    maxAttempts: 1,
  });

const liveDeps = (): ReportDigestDeps => {
  if (!cached) {
    cached = {
      prisma: new PrismaClient(),
      ses: buildSesClient(),
      recipient: digestRecipient,
    };
  }

  return cached;
};

/** The Lambda entry point. `template.yaml` names this as the handler. */
export const handler = async (
  event: ReportDigestEvent = null,
): Promise<DigestRunOutcome> => runReportDigest(liveDeps(), event);

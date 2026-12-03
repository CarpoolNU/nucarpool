import type { DeployEnv } from "../utils/env/deployEnvValidator";

/**
 * Where the weekly admin report digest is sent (SCRUM-818).
 *
 * **One configured address, never the admin roster.** The digest used to go
 * to every `permission != USER` user, all in `To:`. It now goes to the shared
 * inbox alone, named by `REPORT_DIGEST_RECIPIENT`, and a missing or invalid
 * value is an error rather than a reason to fall back to the roster — a
 * fallback is exactly how individual admins would start receiving it again
 * without anybody deciding they should.
 *
 * The immediate SAFETY_CONCERN alert in `adminReportAlert.ts` is a separate
 * mechanism and still addresses the roster.
 *
 * ## Why the rules depend on the deployment
 *
 *  - **production** may send only to `REPORT_DIGEST_SHARED_INBOX`. The value
 *    is still required — so a deployment states where its mail goes — but a
 *    typo, an individual's address or a look-alike domain is refused rather
 *    than mailed.
 *  - **staging** and **development** may never send to that inbox. Both run
 *    against data that is not production's, and a digest from either landing
 *    in the real inbox would read as a real week's reports. Staging is also
 *    held to the gmail.com rule `isDeliverableRecipient` applies to all of
 *    its mail, so a staging stack configured with any address that rule would
 *    filter out refuses to start instead of skipping every week in silence.
 *
 * Callers validate before claiming anything: the Lambda at import time
 * (`infra/report-digest/digestRecipient.ts`), and the script in `main()`.
 */

/** The only address a production digest may go to. */
export const REPORT_DIGEST_SHARED_INBOX = "NUCarpool@northeastern.edu";

/** The variable that names it, for messages. */
const VARIABLE = "REPORT_DIGEST_RECIPIENT";

/**
 * One plain address: a local part with no whitespace, separators, quotes or
 * angle brackets, then a domain of at least two dot-separated labels.
 * Deliberately stricter than RFC 5322 — the value is typed by an operator,
 * and anything this refuses that is technically valid is still not what the
 * shared inbox looks like.
 */
const SINGLE_ADDRESS =
  /^[^\s@<>()[\],;:"]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/** RFC 5321's limit on a forward path, which SES also enforces. */
const MAX_ADDRESS_LENGTH = 254;

const isSharedInbox = (address: string) =>
  address.toLowerCase() === REPORT_DIGEST_SHARED_INBOX.toLowerCase();

/**
 * Returns the configured recipient, or throws naming what is wrong.
 *
 * The error never repeats a malformed value: what was pasted may hold more
 * than an address.
 */
export const parseDigestRecipient = (
  value: string | undefined,
  deployEnv: DeployEnv,
): string => {
  if (!value) {
    throw new Error(
      `${VARIABLE} is not set. The weekly report digest goes only to the ` +
        `address it names (${REPORT_DIGEST_SHARED_INBOX} in production) and ` +
        `never falls back to the admin roster.`,
    );
  }

  if (value.length > MAX_ADDRESS_LENGTH || !SINGLE_ADDRESS.test(value)) {
    throw new Error(
      `${VARIABLE} must be exactly one email address, with no display name, ` +
        `list separator or surrounding whitespace.`,
    );
  }

  if (deployEnv === "production") {
    if (!isSharedInbox(value)) {
      throw new Error(
        `${VARIABLE}: the production digest may only go to ` +
          `${REPORT_DIGEST_SHARED_INBOX}.`,
      );
    }
    return value;
  }

  if (isSharedInbox(value)) {
    throw new Error(
      `${VARIABLE}: ${deployEnv} must not send the digest to the production ` +
        `shared inbox ${REPORT_DIGEST_SHARED_INBOX}.`,
    );
  }

  if (deployEnv === "staging" && !value.toLowerCase().endsWith("@gmail.com")) {
    throw new Error(
      `${VARIABLE}: staging may only send to gmail.com addresses, the same ` +
        `rule isDeliverableRecipient applies to all staging mail.`,
    );
  }

  return value;
};

import { deployEnv } from "../../src/utils/env/deployEnv";
import { parseDigestRecipient } from "../../src/server/reportDigestRecipient";

/**
 * The digest's one recipient, validated when the Lambda starts (SCRUM-818).
 *
 * Evaluated at import time, like `requireDeployEnv.ts`, so a function with a
 * missing or invalid `REPORT_DIGEST_RECIPIENT` — or a staging function pointed
 * at the production shared inbox — fails its first invocation before anything
 * is claimed or sent, and that failure reaches the `Errors` alarm. There is no
 * fallback to the admin roster.
 *
 * Read after `requireDeployEnv.ts` has refused a missing `NEXT_PUBLIC_ENV`, so
 * `deployEnv` here is the deployment the template configured rather than a
 * `development` default.
 */
export const digestRecipient = parseDigestRecipient(
  process.env.REPORT_DIGEST_RECIPIENT,
  deployEnv.NEXT_PUBLIC_ENV,
);

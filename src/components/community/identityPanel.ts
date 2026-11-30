/**
 * View-state helper for the identify control on each report card in the admin
 * console's Community moderation queue — the component SCRUM-766 adds as
 * `src/components/Admin/CommunityModeration.tsx` — and for nothing else.
 */
import type { ReportedIdentity } from "../../server/community/moderation/public";

/** What the identify control on one report card is showing. */
export type IdentityPanelState =
  | { kind: "idle" }
  | { kind: "resolving" }
  | { kind: "account"; account: NonNullable<ReportedIdentity["account"]> }
  | { kind: "noAccount" }
  | { kind: "error"; message: string };

/**
 * Reads one shared mutation as the state of one card's control.
 *
 * **One mutation serves every card, so every branch here is about not showing
 * an answer on the wrong one.** The page holds a single
 * `moderation.identify` mutation and the queue renders many cards; without
 * this, React Query's `data` is global to the page and each card would render
 * whatever was resolved last. For a control whose output is a real name and a
 * real email, that is not a cosmetic bug — it is a moderator reading one
 * student's address under another student's handle and acting on it.
 *
 * **The answer is matched to the card twice**, by the request and again by the
 * response. `requestedReportId` comes from the mutation's variables and is
 * what the moderator last clicked; `result.reportId` is what the server says
 * it answered. The second check is the one that holds while a request is in
 * flight, when the variables have already moved to the new card and the data
 * still belongs to the old one. That the response names its own report is why
 * `ReportedIdentity` carries `reportId` at all.
 *
 * **Progress outranks a stale answer.** A second call on the same card would
 * otherwise leave the previous account on screen, indistinguishable from the
 * answer to the request now running.
 *
 * **A refusal is shown only on the card it was asked about**, following the
 * review control on the same page.
 *
 * Nothing here is sticky: a resolved identity disappears when the moderator
 * identifies another report. That suits a control whose whole purpose is a
 * deliberate, audited, one-at-a-time act — the record is in `AdminAuditLog`,
 * not in this page's memory.
 */
export const identityPanelState = ({
  reportId,
  requestedReportId,
  isPending,
  result,
  error,
}: {
  reportId: string;
  /** The report the moderator last asked about, from the mutation's variables. */
  requestedReportId: string | undefined;
  isPending: boolean;
  result: ReportedIdentity | undefined;
  error: string | null;
}): IdentityPanelState => {
  if (requestedReportId !== reportId) return { kind: "idle" };
  if (isPending) return { kind: "resolving" };
  if (error !== null) return { kind: "error", message: error };
  // The response names the report it answers; anything else is the previous
  // card's, still in the cache.
  if (result === undefined || result.reportId !== reportId) {
    return { kind: "resolving" };
  }
  return result.account === null
    ? { kind: "noAccount" }
    : { kind: "account", account: result.account };
};

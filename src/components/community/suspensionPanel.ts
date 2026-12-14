/**
 * View-state helper for the suspend control on each report card in the admin
 * console's Community moderation queue (SCRUM-844), and for nothing else.
 */
import type { SuspensionResult } from "../../server/community/moderation/public";

export type SuspensionAction = "suspend" | "unsuspend";

/** What the suspend control on one report card is showing. */
export type SuspensionPanelState = {
  /**
   * The last answer this page got about the reported member, from any card.
   * `null` until a moderator here has asked, because the queue does not say
   * whether a member is suspended.
   */
  known: SuspensionResult | null;
  /** This card's request, while it is in flight. */
  pending: SuspensionAction | null;
  /** This card's last refusal. */
  error: string | null;
};

/**
 * Reads the page's suspension state as the state of one card's control.
 *
 * **An answer is matched by handle; progress and refusals by report.** A
 * suspension belongs to the member, not to the report it was made from, so
 * once one card suspends a handle, every card about that handle can say so
 * and offer to lift it. That is what `SuspensionResult.handle` is for. A
 * request in flight, or a refusal, is about the button the moderator pressed,
 * and is shown on that card alone, as the review and identify controls do.
 *
 * **`known` survives a refusal and a new request.** A failed lift leaves the
 * member suspended, so the card should still say they are, with the refusal
 * above the control rather than in place of it.
 */
export const suspensionPanelState = ({
  reportId,
  handle,
  outcomes,
  request,
}: {
  reportId: string;
  handle: string;
  /** Every answer this page has had, by handle. */
  outcomes: ReadonlyMap<string, SuspensionResult>;
  /** The last suspend or lift asked for on this page, if any. */
  request: {
    reportId: string;
    action: SuspensionAction;
    isPending: boolean;
    error: string | null;
  } | null;
}): SuspensionPanelState => {
  const mine = request !== null && request.reportId === reportId;
  return {
    known: outcomes.get(handle) ?? null,
    pending: mine && request.isPending ? request.action : null,
    error: mine && !request.isPending ? request.error : null,
  };
};

/**
 * What a moderator is told after a suspend or a lift.
 *
 * **"Already" is said out loud.** `changed: false` means another moderator, or
 * an earlier visit, got there first. The state the moderator asked for holds,
 * so it is not an error, but "is suspended" alone would claim this click did
 * it.
 */
export const suspensionSentence = (result: SuspensionResult): string => {
  if (result.suspended) {
    return result.changed
      ? `${result.handle} is suspended.`
      : `${result.handle} was already suspended.`;
  }
  return result.changed
    ? `${result.handle}'s suspension is lifted.`
    : `${result.handle} was not suspended.`;
};

/**
 * Whether an in-progress edit can be submitted, and if not, why.
 *
 * **It mirrors the server's own rules rather than inventing a client one** —
 * and there are two of them, at two layers. The router's Zod schema is
 * `z.string().max(N)` on the value *as sent*, and runs first; the service's
 * `requireBoundedText` then trims and refuses empty. So emptiness is judged on
 * the trimmed value and length on the untrimmed one. "Empty" is the server's
 * own `hasVisibleText`, imported rather than restated, so a draft of only
 * zero-width spaces keeps the button off exactly as the server would refuse it
 * (SCRUM-864). Measuring length after trimming, as this once did, left the
 * button live on a draft padded past the limit, and the router answered it with
 * a raw issue list (SCRUM-783). A looser client hands back a `BAD_REQUEST`; a
 * stricter one would refuse text the server would have taken.
 *
 * **"Unchanged" is this module's own rule and has no server counterpart.** An
 * edit that writes the identical row is not an error — the service would take
 * it happily — but it would spend a `CONTENT_EDIT` charge and stamp `editedAt`,
 * which puts an "edited" marker on a post nobody edited. Refusing it here is
 * cheaper and more honest than a no-op write.
 *
 * Lives apart from the components that use it so it can be tested as a plain
 * function, without rendering a form to reach it — and this is the part of an
 * edit form worth pinning.
 */

import { hasVisibleText } from "../../server/community/shared/text";

export type NewDraftField = {
  /** What is in the input now. */
  value: string;
  /** The column's width, from `content/domain/textLimits`. */
  max: number;
};

export type DraftField = NewDraftField & {
  /** What is stored, as the server last returned it — already trimmed. */
  original: string;
};

export type DraftBlock = "empty" | "too-long" | "unchanged";

export type DraftState<Block extends DraftBlock = DraftBlock> = {
  canSubmit: boolean;
  /** `null` exactly when {@link DraftState.canSubmit} is true. */
  blockedBy: Block | null;
};

/**
 * The composers' gate: a new post or reply, which has no stored value to be
 * unchanged from. **Order is pinned by the tests**: empty, then too long.
 */
export const newDraftState = (
  fields: readonly NewDraftField[],
): DraftState<"empty" | "too-long"> => {
  if (fields.some((f) => !hasVisibleText(f.value))) {
    return { canSubmit: false, blockedBy: "empty" };
  }
  if (fields.some((f) => f.value.length > f.max)) {
    return { canSubmit: false, blockedBy: "too-long" };
  }
  return { canSubmit: true, blockedBy: null };
};

/**
 * **Order matters and is pinned by the tests beside this file**: empty, then
 * too long, then unchanged. Emptiness comes first because it is the fault the
 * person has just caused and can undo; "unchanged" comes last because it is the
 * only one that is not a fault at all.
 */
export const editDraftState = (fields: readonly DraftField[]): DraftState => {
  const fault = newDraftState(fields);
  if (!fault.canSubmit) return fault;

  if (fields.every((f) => f.value.trim() === f.original.trim())) {
    return { canSubmit: false, blockedBy: "unchanged" };
  }

  return { canSubmit: true, blockedBy: null };
};

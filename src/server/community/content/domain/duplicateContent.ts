import { withoutInvisible } from "../../shared/text";

/**
 * The duplicate-content guard's rule (spec §8.3, SCRUM-785): identical content
 * from the same author within a short window is refused.
 *
 * **Policy here, lookup in the repository, refusal in the service.** What
 * counts as "identical" and how long "short" is are both pure, so they live in
 * one place that is tested without a database. The repository's only job is
 * to hand back the author's recent texts. It does not compare them, because
 * MySQL's `_ci` collation would compare them by rules this module does not
 * state.
 *
 * **This guards against copies, not against volume.** The per-action budget
 * already caps how much one member can write in an hour. This catches the
 * shape the budget allows: the same text posted ten times. It also catches an
 * accidental double post, which is why its refusal reads as a nudge and not
 * as an accusation.
 */

/**
 * How far back a new post or comment is compared.
 *
 * **One hour, the same length as the `POST_CREATE` and `COMMENT_CREATE`
 * budget windows** (spec §8.2). That pairing bounds the lookup: an author can
 * have written at most a budget's worth of rows inside the window, plus the
 * boundary burst a fixed window allows. It also makes the guard a real limit.
 * A shorter window would let a flooder repost the same copy every few minutes
 * within their budget, and no legitimate post or reply needs the identical
 * text twice in an hour.
 */
export const DUPLICATE_CONTENT_WINDOW_MS = 60 * 60 * 1000;

/**
 * The exclusive lower bound of the window: a row is recent when its
 * `dateCreated` is strictly after this.
 */
export const duplicateWindowStart = (now: Date): Date =>
  new Date(now.getTime() - DUPLICATE_CONTENT_WINDOW_MS);

/**
 * The form two texts are compared in.
 *
 * **Case, whitespace and Unicode compatibility forms are folded, and nothing
 * else is.** Those three are the free ways to make a copy look new without
 * making it read differently. Punctuation is not folded: "Is it free?" and
 * "Is it free." say different things, and the guard is for copies, not for
 * paraphrase.
 *
 * The stored text is already trimmed by `requireBoundedText`, but this folds
 * whitespace anyway so that the rule does not depend on what the write path
 * happened to do.
 *
 * **Invisible characters are dropped before the fold (SCRUM-864).** They are
 * the fourth free way to make a copy look new: one zero-width space appended
 * to a post made it a different string and walked it past this guard, though
 * it read identically. NFKC does not remove them, and `\s` does not match
 * them. They are dropped rather than folded to a space, because they occupy
 * no space in the rendered text.
 */
const fingerprint = (text: string): string =>
  withoutInvisible(text.normalize("NFKC"))
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();

/** Whether `candidate` is a copy of any of `recent`. */
export const isDuplicateContent = (
  candidate: string,
  recent: readonly string[],
): boolean => {
  const wanted = fingerprint(candidate);
  return recent.some((text) => fingerprint(text) === wanted);
};

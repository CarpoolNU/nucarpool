import { TextEmptyError, TextTooLongError } from "./errors";

/**
 * Bounding rules for user-typed text.
 *
 * **This lives in `shared/` because the helper is not `content`'s.** It began
 * beside the post and comment limits, but `moderation` bounds a report message
 * and a review note with exactly the same rule: trim, refuse empty, refuse
 * over-long. A second copy in `moderation` would be a second answer to one
 * question, and the two would drift the first time somebody tightened one — a
 * report message would then be trimmed differently from the post it complains
 * about. The per-field maximums stay with the module that owns the column.
 *
 * The composers import {@link hasVisibleText} from here too, so the client
 * cannot disagree with the server about what counts as empty.
 */

/**
 * Characters that draw as nothing and are not white space (SCRUM-864).
 *
 * `trim()` removes only white space. A zero-width space (U+200B), a Hangul
 * filler (U+3164) or a Braille blank (U+2800) is not white space, so a title
 * made of three of them survived it and rendered as a post with no title — a
 * link 0px wide that nobody could click.
 *
 * - **`Cf`**: format characters. Zero-width spaces and joiners, the word
 *   joiner, the soft hyphen, bidi marks, embeddings and isolates, tag
 *   characters.
 * - **`Default_Ignorable_Code_Point`**: what a renderer may draw as nothing.
 *   The Hangul fillers and variation selectors, which are not `Cf`.
 * - **U+2800 by name**: the Braille pattern blank is neither, and renders as
 *   a blank cell in every font that has it.
 *
 * Combining marks are deliberately absent. A lone one draws as a visible mark
 * (often on a dotted circle), so it is not invisible.
 */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/**
 * {@link INVISIBLE}, plus white space anywhere in the string. `\p{White_Space}`
 * rather than `\s`, so it also catches U+0085 (next line), which `trim()` and
 * `\s` both leave.
 */
const BLANK = /[\p{White_Space}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/**
 * `text` with its invisible, non-space characters removed. White space is
 * kept, so the result still separates words.
 *
 * **For comparison only, never for storage.** It drops the joiner inside an
 * emoji sequence such as woman-technologist (U+1F469 U+200D U+1F4BB), which
 * changes how that text draws. Callers compare its result; they store the
 * author's text as typed.
 */
export const withoutInvisible = (text: string): string =>
  text.replace(INVISIBLE, "");

/**
 * Whether `text` would show anything at all: something left once white space
 * and invisible characters are removed. The emptiness rule for every
 * user-typed Community field, on the server and in the composers alike.
 */
export const hasVisibleText = (text: string): boolean =>
  text.replace(BLANK, "").length > 0;

/**
 * Trims and bounds a user-typed field, or throws.
 *
 * **Trimming happens before the emptiness check**, so a title of three spaces
 * is refused rather than stored as a blank that renders as an untitled post.
 *
 * **Emptiness means nothing visible, not zero length** (SCRUM-864). A field
 * made only of invisible characters is refused the same way. A field with
 * visible text in it is stored exactly as trimmed, invisible characters
 * included, because they carry meaning inside visible text: the joiner in an
 * emoji sequence, the direction mark in mixed Arabic and English.
 */
export const requireBoundedText = (
  label: string,
  raw: string,
  maxLength: number,
): string => {
  const trimmed = raw.trim();

  if (!hasVisibleText(trimmed)) {
    throw new TextEmptyError(`${label} can't be empty.`);
  }
  if (trimmed.length > maxLength) {
    throw new TextTooLongError(
      `${label} is too long — ${maxLength} characters at most.`,
    );
  }

  return trimmed;
};

import { HandleInvalidError } from "../../shared/errors";

/**
 * Handle parsing and normalization. Pure — no I/O, no database, no clock.
 *
 * A handle has two forms and they do different jobs:
 *
 *   - `display`     what the user typed, casing preserved. Shown on posts.
 *   - `normalized`  lowercased. Carries the uniqueness constraint.
 *
 * **Uniqueness lives on the normalized column, not on `display`.** MySQL's
 * default collation is case-insensitive, so a `@unique` on the display column
 * alone would *appear* to stop `Husky` colliding with `husky`. But that is an
 * implicit property of the column's charset, which a later migration can
 * change without anyone noticing the invariant moved. An explicit column
 * states it and a test can pin it.
 */

export const HANDLE_MIN_LENGTH = 3;

/** Matches the `VarChar(24)` width of both handle columns. */
export const HANDLE_MAX_LENGTH = 24;

/**
 * **ASCII only, deliberately.**
 *
 * Restricting to this set after Unicode normalization is what prevents
 * homoglyph impersonation: Cyrillic `а` (U+0430) and Latin `a` are different
 * code points that NFKC does not fold together, so without this a user could
 * register a handle that renders identically to someone else's. Rejecting
 * non-ASCII outright is blunt, and it is the only defence here that does not
 * require maintaining a confusables table.
 */
const ALLOWED = /^[A-Za-z0-9_]+$/;

/**
 * The label shown wherever a handle is needed and the profile row is missing:
 * a post's author, a reply's author, a report's subject.
 *
 * **Defined here, and reserved below, so the two cannot drift.** If a real
 * user could claim it, a moderator reading "unknown" in the queue could not
 * tell a missing profile from that person, and a report could be pinned on
 * the wrong account (SCRUM-799). Every fallback imports this rather than
 * spelling the string.
 */
export const MISSING_PROFILE_HANDLE = "unknown";

/**
 * Handles nobody may claim, compared whole.
 *
 * These would let a user impersonate the platform or a role. Compared against
 * the normalized form, so `Admin` and `ADMIN` are caught with `admin`.
 */
const RESERVED = new Set([
  "admin",
  "administrator",
  "moderator",
  "mod",
  "staff",
  "official",
  "support",
  "help",
  "system",
  "nucarpool",
  "northeastern",
  "neu",
  "deleted",
  "removed",
  "anonymous",
  MISSING_PROFILE_HANDLE,
]);

/**
 * Words no handle may contain as a token, wherever they sit in it.
 *
 * The whole-name list above stops `admin` but not `Moderator1`,
 * `admin_official` or `NUCarpool_Team`, each of which reads as staff to a
 * student scanning a thread. **A token, not a substring:** `modern_art` and
 * `staffordshire` contain `mod` and `staff` and are nobody's impersonation,
 * so the handle is split first and each piece compared whole.
 *
 * Shorter than `RESERVED` on purpose. `help_me` and `neu_2027` are ordinary
 * handles; only the words that name a role or the platform belong here.
 */
const ROLE_WORDS = new Set([
  "admin",
  "administrator",
  "mod",
  "moderator",
  "staff",
  "official",
  "support",
  "nucarpool",
  "northeastern",
]);

/**
 * Splits a normalized handle on underscores and on every letter–digit
 * boundary: `moderator1` → `moderator`, `1`; `nucarpool_team2` →
 * `nucarpool`, `team`, `2`.
 *
 * Underscore is the only separator the allowed set admits, so hyphens and dots
 * never reach here. **Case boundaries are not split**: the normalized form has
 * none, and splitting the display form would cut `NUCarpool` into `nu` and
 * `carpool` and miss the very word it is meant to find.
 */
const tokensOf = (normalized: string): string[] =>
  normalized.match(/[a-z]+|[0-9]+/g) ?? [];

export type ParsedHandle = {
  display: string;
  normalized: string;
};

/**
 * Validates a handle's shape and normalizes it, or throws
 * `HandleInvalidError`. **Does not apply the reservation policy.**
 *
 * This is what a *lookup* uses. The reserved lists only ever grow, and a
 * handle claimed before a word joined them is still stored and still belongs
 * to someone; resolving lookups through the claim rules would make that
 * person's profile unreachable the day the list changed. A reserved name
 * nobody holds still resolves to nothing, so nothing is disclosed by letting
 * it through to the repository.
 */
export const normalizeHandle = (raw: string): ParsedHandle => {
  // NFKC first: it folds fullwidth and other compatibility forms onto their
  // ASCII equivalents, so `ｈｕｓｋｙ` becomes `husky` and is accepted, rather
  // than being rejected as non-ASCII and leaving the user with no idea why.
  const display = raw.normalize("NFKC").trim();

  if (display.length === 0) {
    throw new HandleInvalidError("Enter a handle.");
  }
  if (display.length < HANDLE_MIN_LENGTH) {
    throw new HandleInvalidError(
      `Handles are at least ${HANDLE_MIN_LENGTH} characters.`,
    );
  }
  if (display.length > HANDLE_MAX_LENGTH) {
    throw new HandleInvalidError(
      `Handles are at most ${HANDLE_MAX_LENGTH} characters.`,
    );
  }
  if (!ALLOWED.test(display)) {
    throw new HandleInvalidError(
      "Handles use letters, numbers and underscores only.",
    );
  }
  if (display.startsWith("_") || display.endsWith("_")) {
    throw new HandleInvalidError(
      "Handles can't start or end with an underscore.",
    );
  }

  return { display, normalized: display.toLowerCase() };
};

/**
 * Validates and normalizes a handle someone is trying to **claim**, or throws
 * `HandleInvalidError`: the shape rules of {@link normalizeHandle}, then the
 * reservation policy.
 *
 * Messages name what to fix rather than restating the rule, because this is
 * the first thing a new community member interacts with and a refusal they
 * cannot act on just means they try again blind.
 */
export const parseHandle = (raw: string): ParsedHandle => {
  const parsed = normalizeHandle(raw);

  if (RESERVED.has(parsed.normalized)) {
    throw new HandleInvalidError("That handle is reserved.");
  }
  const roleWord = tokensOf(parsed.normalized).find((token) =>
    ROLE_WORDS.has(token),
  );
  if (roleWord !== undefined) {
    throw new HandleInvalidError(
      `Handles can't include "${roleWord}": it's kept for staff.`,
    );
  }

  return parsed;
};

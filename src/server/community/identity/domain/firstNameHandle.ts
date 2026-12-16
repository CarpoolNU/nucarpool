import { HandleInvalidError } from "../../shared/errors";
import { HANDLE_MAX_LENGTH, parseHandle, type ParsedHandle } from "./handle";

/**
 * The "use my first name" handle (SCRUM-867). Pure — no I/O, no database.
 *
 * **The server derives it, and the client never sends it.** The claim carries
 * only `{ kind: "firstName" }`, and the name is read from the platform's own
 * `User` row through `CommunityHostPort.getOwnNames`. So this option cannot be
 * used to store any handle other than the one these functions produce.
 *
 * The steps, in order:
 *
 *   1. {@link firstNameOf} picks the word to use.
 *   2. {@link firstNameBase} turns it into handle characters.
 *   3. {@link firstNameCandidate} numbers it: `Jonathan`, `Jonathan2`, …
 *
 * The service then claims the lowest candidate nobody holds.
 */

/**
 * The first word a student is known by.
 *
 * **`preferredName` when set, else `name`.** `preferredName` is what the
 * student typed during onboarding and is what the rest of the platform greets
 * them by. `name` is the Azure AD display name, which they did not choose.
 *
 * **The first word of either, never the whole field.** The ticket's source is
 * "the first word of `name`", but `preferredName` is free text and is often a
 * full name. Joining its words would publish `JonathanCho`, and a first-name
 * option must not show a surname.
 *
 * **A comma means the given name comes after it.** Directory display names
 * are sometimes written `Cho, Jonathan`; the first word there is the surname.
 */
export const firstNameOf = (names: {
  preferredName: string;
  name: string | null;
}): string => {
  const firstWord = (text: string): string => text.trim().split(/\s+/)[0] ?? "";

  const preferred = firstWord(names.preferredName);
  if (preferred.length > 0) {
    return preferred;
  }

  const name = names.name ?? "";
  const comma = name.indexOf(",");
  return firstWord(comma === -1 ? name : name.slice(comma + 1));
};

/**
 * Latin letters that NFKD leaves whole, spelled the way their languages
 * transliterate them. Without this, `Łukasz` would lose its first letter and
 * become `ukasz`.
 */
const TRANSLITERATIONS: Readonly<Record<string, string>> = {
  ß: "ss",
  Æ: "Ae",
  æ: "ae",
  Ø: "O",
  ø: "o",
  Œ: "Oe",
  œ: "oe",
  Ł: "L",
  ł: "l",
  Đ: "D",
  đ: "d",
  Ð: "D",
  ð: "d",
  Þ: "Th",
  þ: "th",
  ı: "i",
};

/**
 * A first name in handle characters, or `null` when none survive.
 *
 * NFKD splits an accented letter into its base and a combining mark, so
 * dropping everything outside `A–Z a–z` keeps the base (`José` → `Jose`).
 * Letters in other scripts are dropped with the rest: handles are ASCII only,
 * as a homoglyph defence (see `handle.ts`), so a name written entirely in
 * another script yields `null`, and the gate offers only the pseudonym.
 *
 * Casing is kept as the student wrote it.
 */
export const firstNameBase = (firstName: string): string | null => {
  const letters = Array.from(firstName.normalize("NFKD"))
    .map((char) => TRANSLITERATIONS[char] ?? char)
    .join("")
    .replace(/[^A-Za-z]/g, "");
  return letters.length > 0 ? letters : null;
};

/**
 * The `n`th way of writing a first name as a handle, or `null` when that one
 * breaks a handle rule.
 *
 * `1` is the name alone and every later number is a suffix: `Jonathan`,
 * `Jonathan2`, `Jonathan3`. The name is cut short to make room for the digits
 * rather than pushing the handle past its length limit.
 *
 * `null` covers a name too short to stand alone (`Al`, but `Al2` is fine) and
 * a reserved one (`Help`, but `Help2` is fine). A name that is a staff word
 * (`Staff`) fails at every number, because the suffix is split off as its own
 * token. {@link isFirstNameUsable} detects that case.
 */
export const firstNameCandidate = (
  base: string,
  n: number,
): ParsedHandle | null => {
  const suffix = n === 1 ? "" : String(n);
  const candidate = base.slice(0, HANDLE_MAX_LENGTH - suffix.length) + suffix;
  try {
    return parseHandle(candidate);
  } catch (error) {
    if (error instanceof HandleInvalidError) {
      return null;
    }
    throw error;
  }
};

/**
 * Whether any number makes this base a valid handle.
 *
 * Checked at two digits because a two-digit suffix makes every base at least
 * three characters long. The suffix is a token of its own, and no reserved
 * word contains digits, so a base that fails here fails at every number.
 */
export const isFirstNameUsable = (base: string | null): base is string =>
  base !== null && firstNameCandidate(base, 10) !== null;

/**
 * Server-generated pseudonyms (SCRUM-867). Pure — the randomness is passed in.
 *
 * A pseudonym is one adjective, one noun and a two-digit number, each word
 * capitalized: `QuietHusky42`. The lists are fixed, so the set of possible
 * pseudonyms is fixed too, and {@link isPseudonym} can recognise one.
 *
 * **Why recognising one matters.** The claim's pseudonym option carries the
 * handle the gate showed. The server checks that handle against this grammar,
 * so the option cannot be used to claim a handle typed by hand. Any
 * adjective, noun and number from these lists is accepted, whether or not
 * this student was shown it. The lists are not secret and the grammar is the
 * whole rule.
 *
 * **Every combination passes `parseHandle`.** `pseudonym.test.ts` checks the
 * whole product, so a word added here that is too long, or that is a staff
 * word, fails a test rather than a student's claim.
 *
 * The words are plain and neutral on purpose: no word in either list should
 * make an unfortunate pair with any word in the other.
 */

export const PSEUDONYM_ADJECTIVES = [
  "Amber",
  "Bold",
  "Brave",
  "Breezy",
  "Bright",
  "Calm",
  "Cheerful",
  "Clever",
  "Cozy",
  "Daring",
  "Eager",
  "Friendly",
  "Gentle",
  "Golden",
  "Happy",
  "Humble",
  "Jolly",
  "Kind",
  "Lively",
  "Lucky",
  "Mellow",
  "Merry",
  "Misty",
  "Nimble",
  "Noble",
  "Patient",
  "Polite",
  "Quiet",
  "Rapid",
  "Silver",
  "Sleepy",
  "Snowy",
  "Steady",
  "Sturdy",
  "Sunny",
  "Swift",
  "Vivid",
  "Witty",
] as const;

export const PSEUDONYM_NOUNS = [
  "Acorn",
  "Badger",
  "Beacon",
  "Bison",
  "Canyon",
  "Cedar",
  "Comet",
  "Compass",
  "Dolphin",
  "Falcon",
  "Ferry",
  "Fox",
  "Glacier",
  "Harbor",
  "Heron",
  "Husky",
  "Koala",
  "Lantern",
  "Maple",
  "Meadow",
  "Moose",
  "Otter",
  "Owl",
  "Panda",
  "Pebble",
  "Penguin",
  "Pine",
  "Puffin",
  "Raven",
  "River",
  "Robin",
  "Sparrow",
  "Summit",
  "Tiger",
  "Trolley",
  "Turtle",
  "Walrus",
  "Willow",
] as const;

/** The number is always two digits, so it never reads as a year or an age. */
export const PSEUDONYM_NUMBER_MIN = 10;
export const PSEUDONYM_NUMBER_MAX = 99;

/**
 * A uniform random integer in `[0, bound)`. On the server this is
 * `crypto.randomInt`; a test passes a fixed sequence.
 */
export type RandomIndex = (bound: number) => number;

export const generatePseudonym = (random: RandomIndex): string => {
  const adjective = PSEUDONYM_ADJECTIVES[random(PSEUDONYM_ADJECTIVES.length)];
  const noun = PSEUDONYM_NOUNS[random(PSEUDONYM_NOUNS.length)];
  const number =
    PSEUDONYM_NUMBER_MIN +
    random(PSEUDONYM_NUMBER_MAX - PSEUDONYM_NUMBER_MIN + 1);
  return `${adjective}${noun}${number}`;
};

const ADJECTIVES: ReadonlySet<string> = new Set(PSEUDONYM_ADJECTIVES);
const NOUNS: ReadonlySet<string> = new Set(PSEUDONYM_NOUNS);

/**
 * Whether `handle` is exactly a generated pseudonym: an adjective from the
 * list, then a noun from the list, then a number in range, with the casing
 * the generator writes.
 *
 * **Exact, not normalized.** The handle the gate sends back is the one the
 * server produced, so there is no casing or spacing for a person to get
 * wrong, and accepting variants would only widen what the option can store.
 */
export const isPseudonym = (handle: string): boolean => {
  const match = /^([A-Z][a-z]+)([A-Z][a-z]+)([1-9][0-9])$/.exec(handle);
  if (!match) {
    return false;
  }
  const [, adjective, noun, digits] = match;
  const number = Number(digits);
  return (
    ADJECTIVES.has(adjective) &&
    NOUNS.has(noun) &&
    number >= PSEUDONYM_NUMBER_MIN &&
    number <= PSEUDONYM_NUMBER_MAX
  );
};

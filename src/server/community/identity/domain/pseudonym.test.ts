import { parseHandle } from "./handle";
import {
  PSEUDONYM_ADJECTIVES,
  PSEUDONYM_NOUNS,
  PSEUDONYM_NUMBER_MAX,
  PSEUDONYM_NUMBER_MIN,
  generatePseudonym,
  isPseudonym,
  type RandomIndex,
} from "./pseudonym";

/** Every draw is the bound minus one: the last word of each list, and 99. */
const highest: RandomIndex = (bound) => bound - 1;
/** Every draw is zero: the first word of each list, and 10. */
const lowest: RandomIndex = () => 0;

describe("generatePseudonym", () => {
  it("writes an adjective, a noun and a two-digit number", () => {
    expect(generatePseudonym(lowest)).toBe(
      `${PSEUDONYM_ADJECTIVES[0]}${PSEUDONYM_NOUNS[0]}${PSEUDONYM_NUMBER_MIN}`,
    );
    expect(generatePseudonym(highest)).toBe(
      `${PSEUDONYM_ADJECTIVES.at(-1)}${PSEUDONYM_NOUNS.at(-1)}${PSEUDONYM_NUMBER_MAX}`,
    );
  });

  it("asks for exactly the bound of each list, so every word can be drawn", () => {
    const bounds: number[] = [];
    generatePseudonym((bound) => {
      bounds.push(bound);
      return 0;
    });

    expect(bounds).toEqual([
      PSEUDONYM_ADJECTIVES.length,
      PSEUDONYM_NOUNS.length,
      PSEUDONYM_NUMBER_MAX - PSEUDONYM_NUMBER_MIN + 1,
    ]);
  });
});

describe("the word lists", () => {
  /**
   * The whole product, checked at the longest number. Digits are their own
   * token and no reserved word has digits, so the number cannot change the
   * verdict; only the length grows with it, and every number has two digits.
   */
  it("make a valid handle from every adjective and noun", () => {
    const refused: string[] = [];
    for (const adjective of PSEUDONYM_ADJECTIVES) {
      for (const noun of PSEUDONYM_NOUNS) {
        const handle = `${adjective}${noun}${PSEUDONYM_NUMBER_MAX}`;
        try {
          parseHandle(handle);
        } catch {
          refused.push(handle);
        }
      }
    }

    expect(refused).toEqual([]);
  });

  it.each([
    ["adjectives", PSEUDONYM_ADJECTIVES],
    ["nouns", PSEUDONYM_NOUNS],
  ])("hold no duplicate %s", (_label, words) => {
    expect(new Set(words).size).toBe(words.length);
  });

  // `isPseudonym` splits on the capital, so a word with a second capital, or
  // none, would make a pseudonym it cannot recognise.
  it.each([
    ["adjectives", PSEUDONYM_ADJECTIVES],
    ["nouns", PSEUDONYM_NOUNS],
  ])("write each of the %s as one capital and lowercase", (_label, words) => {
    for (const word of words) {
      expect(word).toMatch(/^[A-Z][a-z]+$/);
    }
  });
});

describe("isPseudonym", () => {
  it("recognises every pseudonym the generator can write", () => {
    const unrecognised: string[] = [];
    for (let a = 0; a < PSEUDONYM_ADJECTIVES.length; a++) {
      for (let n = 0; n < PSEUDONYM_NOUNS.length; n++) {
        for (const number of [PSEUDONYM_NUMBER_MIN, PSEUDONYM_NUMBER_MAX]) {
          const draws = [a, n, number - PSEUDONYM_NUMBER_MIN];
          const handle = generatePseudonym(() => draws.shift() as number);
          if (!isPseudonym(handle)) {
            unrecognised.push(handle);
          }
        }
      }
    }

    expect(unrecognised).toEqual([]);
  });

  it.each([
    ["a handle typed by hand", "husky_commuter"],
    ["a first name", "Jonathan"],
    ["another casing", "quiethusky42"],
    ["shouting", "QUIETHUSKY42"],
    ["an adjective outside the list", "LoudHusky42"],
    ["a noun outside the list", "QuietBanana42"],
    ["the words reversed", "HuskyQuiet42"],
    ["no number", "QuietHusky"],
    ["one digit", "QuietHusky7"],
    ["three digits", "QuietHusky420"],
    ["a leading zero", "QuietHusky07"],
    ["an underscore", "Quiet_Husky42"],
    ["an extra word", "QuietQuietHusky42"],
    ["trailing space", "QuietHusky42 "],
    ["nothing", ""],
  ])("refuses %s", (_label, handle) => {
    expect(isPseudonym(handle)).toBe(false);
  });
});

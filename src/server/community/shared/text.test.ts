import { TextEmptyError, TextTooLongError } from "./errors";
import { hasVisibleText, requireBoundedText, withoutInvisible } from "./text";

/**
 * The emptiness rule for user-typed Community text (SCRUM-864).
 *
 * Each character below is written as an escape, because written literally it
 * is invisible in this file too and a reviewer could not tell the cases apart.
 * The named list is the point of the suite: every one of them survived the old
 * `trim()` check, and a post made of them rendered as a 0px title link.
 */
const INVISIBLE_ONLY: ReadonlyArray<[name: string, text: string]> = [
  ["zero-width space U+200B", "\u200B"],
  ["zero-width non-joiner U+200C", "\u200C"],
  ["zero-width joiner U+200D", "\u200D"],
  ["word joiner U+2060", "\u2060"],
  ["Hangul filler U+3164", "\u3164"],
  ["halfwidth Hangul filler U+FFA0", "\uFFA0"],
  ["Braille pattern blank U+2800", "\u2800"],
  ["right-to-left override U+202E", "\u202E"],
  ["soft hyphen U+00AD", "\u00AD"],
  ["variation selector-16 U+FE0F", "\uFE0F"],
  ["next line U+0085", "\u0085"],
  ["a mix, padded with ordinary spaces", " \u200B\u3164 \u2800\u200D "],
];

describe("hasVisibleText", () => {
  it.each(INVISIBLE_ONLY)("is false for %s", (_name, text) => {
    expect(hasVisibleText(text)).toBe(false);
    expect(hasVisibleText(text.repeat(3))).toBe(false);
  });

  it("is false for the empty string and for ordinary white space", () => {
    expect(hasVisibleText("")).toBe(false);
    expect(hasVisibleText(" \t\n\u3000")).toBe(false);
  });

  it.each([
    ["plain text", "Parking"],
    ["one visible character among invisible ones", "\u200Ba\u200B"],
    ["an emoji ZWJ sequence", "\u{1F469}\u200D\u{1F4BB}"],
    ["Arabic", "\u0645\u0631\u062D\u0628\u0627"],
    ["a lone combining mark, which draws as a mark", "\u0301"],
  ])("is true for %s", (_name, text) => {
    expect(hasVisibleText(text)).toBe(true);
  });
});

describe("withoutInvisible", () => {
  it("drops invisible characters and keeps the white space between words", () => {
    expect(withoutInvisible("Cheap\u200B garage\u2060 on Ruggles\u200B")).toBe(
      "Cheap garage on Ruggles",
    );
  });

  it("leaves text with nothing invisible unchanged", () => {
    expect(withoutInvisible("Is it free?")).toBe("Is it free?");
  });
});

describe("requireBoundedText", () => {
  it.each(INVISIBLE_ONLY)(
    "refuses a field made only of %s as empty",
    (_name, text) => {
      expect(() => requireBoundedText("Title", text, 150)).toThrow(
        TextEmptyError,
      );
      expect(() => requireBoundedText("Title", text, 150)).toThrow(
        "Title can't be empty.",
      );
    },
  );

  it("still refuses ordinary white space as empty", () => {
    expect(() => requireBoundedText("Post", "   ", 5000)).toThrow(
      "Post can't be empty.",
    );
  });

  it("returns visible text trimmed, with the invisible characters inside it kept", () => {
    // The joiner is what makes the two emoji one glyph, so storing a copy
    // without it would change what the author wrote.
    const typed = "  Coding on the commuter rail \u{1F469}\u200D\u{1F4BB}  ";

    expect(requireBoundedText("Post", typed, 5000)).toBe(
      "Coding on the commuter rail \u{1F469}\u200D\u{1F4BB}",
    );
  });

  it("counts invisible characters towards the length limit", () => {
    // Literal limit, not derived from a constant: the bound is the caller's.
    expect(() =>
      requireBoundedText("Title", "a" + "\u200B".repeat(10), 10),
    ).toThrow(TextTooLongError);
  });
});

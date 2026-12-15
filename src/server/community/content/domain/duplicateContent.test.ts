import {
  DUPLICATE_CONTENT_WINDOW_MS,
  duplicateWindowStart,
  isDuplicateContent,
} from "./duplicateContent";

describe("DUPLICATE_CONTENT_WINDOW_MS", () => {
  it("is one hour, the same length as the post and comment budget windows", () => {
    expect(DUPLICATE_CONTENT_WINDOW_MS).toBe(60 * 60 * 1000);
  });
});

describe("duplicateWindowStart", () => {
  it("is one window before now", () => {
    expect(
      duplicateWindowStart(new Date("2026-12-03T12:00:00.000Z")).toISOString(),
    ).toBe("2026-12-03T11:00:00.000Z");
  });
});

describe("isDuplicateContent", () => {
  it("matches identical text", () => {
    expect(isDuplicateContent("Free parking?", ["Free parking?"])).toBe(true);
  });

  it("does not match different text", () => {
    expect(isDuplicateContent("Free parking?", ["Cheap parking?"])).toBe(false);
  });

  it("does not match when there is nothing recent", () => {
    expect(isDuplicateContent("Free parking?", [])).toBe(false);
  });

  it("ignores case, because flipping it is the cheapest way round an exact match", () => {
    expect(isDuplicateContent("FREE PARKING?", ["free parking?"])).toBe(true);
  });

  it("ignores how much whitespace there is and where", () => {
    expect(
      isDuplicateContent("Free   parking\n\nnear ISEC ", [
        " Free parking near\tISEC",
      ]),
    ).toBe(true);
  });

  it("treats compatibility forms as the same text", () => {
    // Fullwidth letters render almost exactly like ASCII; NFKC folds them.
    expect(isDuplicateContent("ＦＲＥＥ parking", ["free parking"])).toBe(true);
  });

  it("does not treat punctuation as noise", () => {
    // Stripping it would refuse "Is it free?" after "Is it free." — two
    // different things to say, and the guard is for copies, not paraphrase.
    expect(isDuplicateContent("Is it free?", ["Is it free."])).toBe(false);
  });

  it("ignores invisible characters, so a copy salted with them is still a copy (SCRUM-864)", () => {
    // Escapes, not literals: written literally these would be invisible here too.
    expect(
      isDuplicateContent("Cheap garage on Ruggles\u200B", [
        "Cheap garage on Ruggles",
      ]),
    ).toBe(true);
    expect(
      isDuplicateContent("Cheap\u2060 garage\u3164 on\u2800 Ruggles", [
        "Cheap garage on Ruggles",
      ]),
    ).toBe(true);
  });

  it("drops a zero-width space rather than reading it as a word break", () => {
    expect(isDuplicateContent("park\u200Bing", ["parking"])).toBe(true);
    expect(isDuplicateContent("parking", ["park ing"])).toBe(false);
  });

  it("matches against any of the recent texts", () => {
    expect(
      isDuplicateContent("third", ["first", "second", "third", "fourth"]),
    ).toBe(true);
  });
});

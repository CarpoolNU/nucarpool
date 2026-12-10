import { HandleInvalidError } from "../../shared/errors";
import {
  HANDLE_MAX_LENGTH,
  MISSING_PROFILE_HANDLE,
  normalizeHandle,
  parseHandle,
} from "./handle";

describe("parseHandle", () => {
  it("preserves display casing and lowercases the normalized form", () => {
    expect(parseHandle("HuskyCommuter")).toEqual({
      display: "HuskyCommuter",
      normalized: "huskycommuter",
    });
  });

  it("collides casings onto one normalized form", () => {
    // This is the whole reason the normalized column exists.
    expect(parseHandle("Husky").normalized).toBe(
      parseHandle("HUSKY").normalized,
    );
  });

  it("trims surrounding whitespace", () => {
    expect(parseHandle("  husky  ").display).toBe("husky");
  });

  it("folds fullwidth characters onto ASCII rather than rejecting them", () => {
    expect(parseHandle("ｈｕｓｋｙ").normalized).toBe("husky");
  });

  it("rejects a Cyrillic homoglyph that would render as a Latin handle", () => {
    // U+0430 CYRILLIC SMALL LETTER A renders identically to "a". NFKC does not
    // fold it, so the ASCII-only rule is what stops the impersonation.
    expect(() => parseHandle("pаrking")).toThrow(HandleInvalidError);
  });

  it.each([
    ["empty", ""],
    ["whitespace only", "   "],
    ["too short", "ab"],
    ["too long", "a".repeat(HANDLE_MAX_LENGTH + 1)],
    ["a space inside", "husky commuter"],
    ["punctuation", "husky!"],
    ["a hyphen", "husky-commuter"],
    ["leading underscore", "_husky"],
    ["trailing underscore", "husky_"],
  ])("rejects %s", (_label, input) => {
    expect(() => parseHandle(input)).toThrow(HandleInvalidError);
  });

  it.each(["admin", "Admin", "MODERATOR", "nucarpool", "northeastern"])(
    "rejects the reserved handle %s whatever its casing",
    (input) => {
      expect(() => parseHandle(input)).toThrow(/reserved/i);
    },
  );

  it("accepts an interior underscore and digits", () => {
    expect(parseHandle("husky_42").normalized).toBe("husky_42");
  });

  it("reserves the label the UI shows for a missing profile", () => {
    // SCRUM-799: if a member could hold this, a report the queue labels
    // "unknown" could be pinned on them.
    expect(MISSING_PROFILE_HANDLE).toBe("unknown");
    expect(() => parseHandle("unknown")).toThrow(/reserved/i);
    expect(() => parseHandle("Unknown")).toThrow(/reserved/i);
  });

  describe("role words inside a handle", () => {
    it.each([
      ["a trailing digit", "Moderator1", "moderator"],
      ["two role words", "admin_official", "admin"],
      ["the platform name and a suffix", "NUCarpool_Team", "nucarpool"],
      ["a role word at the end", "campus_staff", "staff"],
      ["a role word between digits", "2mod4u", "mod"],
      ["the university name", "Northeastern_Rides", "northeastern"],
      ["a support account", "support_desk", "support"],
      ["a full title", "Administrator_99", "administrator"],
    ])("refuses %s (%s), naming the word", (_label, input, word) => {
      expect(() => parseHandle(input)).toThrow(HandleInvalidError);
      expect(() => parseHandle(input)).toThrow(`"${word}"`);
    });

    it.each([
      // `mod` and `staff` as substrings of ordinary words: a token rule, not a
      // substring rule, is what lets these through.
      "modern_art",
      "Staffordshire",
      "admiral_42",
      "officially_late",
      // Words that are reserved whole but are not role words, so a handle
      // merely containing one is fine.
      "help_me",
      "neu_2027",
      "system_of_a_carpool",
    ])("accepts %s", (input) => {
      expect(() => parseHandle(input)).not.toThrow();
    });
  });
});

describe("normalizeHandle", () => {
  it("normalizes exactly as parseHandle does", () => {
    expect(normalizeHandle("HuskyCommuter")).toEqual(
      parseHandle("HuskyCommuter"),
    );
  });

  it("applies the shape rules", () => {
    expect(() => normalizeHandle("no spaces")).toThrow(HandleInvalidError);
  });

  it.each(["Moderator1", "admin", MISSING_PROFILE_HANDLE])(
    "does not apply the reservation policy to %s",
    (input) => {
      // The lookup path. A handle claimed before its word was reserved still
      // belongs to someone, so looking it up must not refuse it.
      expect(normalizeHandle(input).normalized).toBe(input.toLowerCase());
    },
  );
});

import { HANDLE_MAX_LENGTH, parseHandle } from "./handle";
import {
  firstNameBase,
  firstNameCandidate,
  firstNameOf,
  isFirstNameUsable,
} from "./firstNameHandle";

describe("firstNameOf", () => {
  it("prefers the name the student chose at onboarding", () => {
    expect(firstNameOf({ preferredName: "Jo", name: "Jonathan Cho" })).toBe(
      "Jo",
    );
  });

  it("falls back to the first word of the directory name", () => {
    expect(firstNameOf({ preferredName: "", name: "Jonathan Cho" })).toBe(
      "Jonathan",
    );
  });

  it("treats a blank preferred name as unset", () => {
    expect(firstNameOf({ preferredName: "   ", name: "Avery Lee" })).toBe(
      "Avery",
    );
  });

  // A first-name option must not publish a surname: `preferredName` is free
  // text and is often a full name.
  it("takes only the first word of a preferred name", () => {
    expect(
      firstNameOf({ preferredName: "  Mary   Ann Smith ", name: null }),
    ).toBe("Mary");
  });

  it("reads a directory name written surname first, after the comma", () => {
    expect(firstNameOf({ preferredName: "", name: "Cho, Jonathan" })).toBe(
      "Jonathan",
    );
  });

  it("returns an empty string when there is no name at all", () => {
    expect(firstNameOf({ preferredName: "", name: null })).toBe("");
    expect(firstNameOf({ preferredName: "", name: "  " })).toBe("");
  });
});

describe("firstNameBase", () => {
  it.each([
    ["an unaccented name, casing kept", "Jonathan", "Jonathan"],
    ["accents, by dropping the mark", "José", "Jose"],
    ["several accents", "Zoë-Renée", "ZoeRenee"],
    ["a precomposed and a decomposed accent alike", "José", "Jose"],
    ["letters NFKD leaves whole", "Łukasz", "Lukasz"],
    ["a sharp s", "Strauß", "Strauss"],
    ["an apostrophe and digits", "O'Brien2", "OBrien"],
    ["fullwidth letters", "ｊｏ", "jo"],
  ])("handles %s", (_label, input, expected) => {
    expect(firstNameBase(input)).toBe(expected);
  });

  it.each([
    ["a name in another script", "小明"],
    ["Cyrillic, whose letters look Latin", "Аня"],
    ["nothing", ""],
    ["punctuation only", "-'."],
  ])("returns null for %s", (_label, input) => {
    expect(firstNameBase(input)).toBeNull();
  });
});

describe("firstNameCandidate", () => {
  it("is the name alone at 1 and suffixed after", () => {
    expect(firstNameCandidate("Jonathan", 1)?.display).toBe("Jonathan");
    expect(firstNameCandidate("Jonathan", 2)?.display).toBe("Jonathan2");
    expect(firstNameCandidate("Jonathan", 17)?.display).toBe("Jonathan17");
  });

  it("normalizes the same way a claim does", () => {
    expect(firstNameCandidate("Jonathan", 2)).toEqual(parseHandle("Jonathan2"));
  });

  it("refuses a name too short to stand alone, and accepts it numbered", () => {
    expect(firstNameCandidate("Al", 1)).toBeNull();
    expect(firstNameCandidate("Al", 2)?.display).toBe("Al2");
  });

  it("refuses a reserved name alone, and accepts it numbered", () => {
    expect(firstNameCandidate("Help", 1)).toBeNull();
    expect(firstNameCandidate("Help", 2)?.display).toBe("Help2");
  });

  it("refuses a staff word at every number", () => {
    expect(firstNameCandidate("Staff", 1)).toBeNull();
    expect(firstNameCandidate("Staff", 2)).toBeNull();
    expect(firstNameCandidate("Staff", 99)).toBeNull();
  });

  it("cuts a long name short to fit its suffix within the length limit", () => {
    const long = "A".repeat(30);

    expect(firstNameCandidate(long, 1)?.display).toBe(
      "A".repeat(HANDLE_MAX_LENGTH),
    );
    expect(firstNameCandidate(long, 2)?.display).toBe(
      `${"A".repeat(HANDLE_MAX_LENGTH - 1)}2`,
    );
    expect(firstNameCandidate(long, 123)?.display).toBe(
      `${"A".repeat(HANDLE_MAX_LENGTH - 3)}123`,
    );
  });
});

describe("isFirstNameUsable", () => {
  it.each(["Jonathan", "Al", "J", "Help", "A".repeat(40)])(
    "accepts %s, which some number makes valid",
    (base) => {
      expect(isFirstNameUsable(base)).toBe(true);
    },
  );

  it.each([null, "Staff", "Admin", "Moderator", "Support"])(
    "refuses %s",
    (base) => {
      expect(isFirstNameUsable(base)).toBe(false);
    },
  );
});

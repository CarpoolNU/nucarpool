/**
 * `safeReturnPath` and `signInPathFor` (SCRUM-812).
 *
 * The rejections matter more than the acceptances. Every value in the refused
 * table is one a hostile `/sign-in?callbackUrl=...` link could carry, and each
 * would send a freshly signed-in student off this origin if it got through.
 * Several are spelled the way browsers and the WHATWG URL parser treat them
 * rather than the way they look: a backslash reads as a slash, and a tab or
 * newline is stripped instead of rejected.
 */
import {
  RETURN_PATH_PARAM,
  safeReturnPath,
  signInPathFor,
} from "./signInReturnPath";

describe("safeReturnPath", () => {
  it.each([
    ["a Community post", "/community/clx123abc", "/community/clx123abc"],
    ["the Community feed", "/community", "/community"],
    [
      "a path with a query",
      "/community/search?q=ride",
      "/community/search?q=ride",
    ],
    [
      "a path with a hash",
      "/community/abc#comment-1",
      "/community/abc#comment-1",
    ],
    ["the root", "/", "/"],
    ["a dot segment, normalised", "/community/../profile", "/profile"],
  ])("keeps %s", (_what, value, expected) => {
    expect(safeReturnPath(value)).toBe(expected);
  });

  it.each([
    ["an absolute https URL", "https://evil.example/community/abc"],
    ["an absolute http URL", "http://evil.example"],
    ["a protocol-relative URL", "//evil.example/community"],
    ["a backslash read as a slash", "/\\evil.example"],
    ["a backslash anywhere", "/community\\..\\x"],
    ["a tab the parser would strip", "/\t/evil.example"],
    ["a newline the parser would strip", "/\n/evil.example"],
    ["a javascript: URL", "javascript:alert(1)"],
    ["a data: URL", "data:text/html,hi"],
    ["a relative path without a leading slash", "community/abc"],
    ["a leading space", " /community"],
    ["the empty string", ""],
    ["the sign-in page itself", "/sign-in"],
    ["the sign-in page with its own callback", "/sign-in?callbackUrl=%2F"],
    ["anything over the length cap", `/${"a".repeat(2048)}`],
  ])("refuses %s", (_what, value) => {
    expect(safeReturnPath(value)).toBeNull();
  });

  it.each([
    ["undefined (no parameter)", undefined],
    ["an array (the parameter repeated)", ["/community/a", "/community/b"]],
    ["a number", 42],
    ["null", null],
  ])("refuses %s", (_what, value) => {
    expect(safeReturnPath(value)).toBeNull();
  });
});

describe("signInPathFor", () => {
  it("carries the requested path as callbackUrl", () => {
    const link = signInPathFor("/community/clx123abc");
    const url = new URL(link, "http://localhost");

    expect(url.pathname).toBe("/sign-in");
    expect(url.searchParams.get(RETURN_PATH_PARAM)).toBe(
      "/community/clx123abc",
    );
  });

  it("encodes the requested path's own query rather than merging it", () => {
    const link = signInPathFor("/community/search?q=ride&sort=new");
    const url = new URL(link, "http://localhost");

    expect([...url.searchParams.keys()]).toEqual([RETURN_PATH_PARAM]);
    expect(url.searchParams.get(RETURN_PATH_PARAM)).toBe(
      "/community/search?q=ride&sort=new",
    );
  });

  it("round-trips: what it builds, safeReturnPath accepts unchanged", () => {
    const requested = "/community/abc?from=share";
    const url = new URL(signInPathFor(requested), "http://localhost");

    expect(safeReturnPath(url.searchParams.get(RETURN_PATH_PARAM))).toBe(
      requested,
    );
  });

  it("is a bare /sign-in for the root, which is the default anyway", () => {
    expect(signInPathFor("/")).toBe("/sign-in");
  });

  it("is a bare /sign-in for a path the sign-in page would discard", () => {
    expect(signInPathFor("//evil.example")).toBe("/sign-in");
  });
});

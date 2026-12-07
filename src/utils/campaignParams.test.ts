/**
 * `campaignParamsFrom` and `withCampaignParams` (SCRUM-823).
 *
 * The rejections matter as much as the acceptances. A guard's redirect is a
 * `Location` header built from a request anybody can craft, so every refused
 * value below is one that must never be reflected into it. The query objects
 * are shaped the way Next hands `context.query` to a guard: already
 * percent-decoded, with a repeated key as an array.
 *
 * How each guard wires this in is pinned in the guards' own tests:
 * `components/campaignGuardRedirects.test.tsx`, `components/signInPage.test.tsx`
 * and `utils/community/pageGuard.test.ts`.
 */
import type { ParsedUrlQuery } from "querystring";
import {
  CAMPAIGN_PARAM_KEYS,
  MAX_CAMPAIGN_VALUE_LENGTH,
  campaignParamsFrom,
  withCampaignParams,
} from "./campaignParams";
import { safeReturnPath, signInPathFor } from "./signInReturnPath";

describe("campaignParamsFrom", () => {
  it("keeps all five standard keys", () => {
    expect(
      campaignParamsFrom({
        utm_source: "flyer",
        utm_medium: "print",
        utm_campaign: "s27",
        utm_content: "poster-a",
        utm_term: "carpool",
      }),
    ).toEqual([
      ["utm_source", "flyer"],
      ["utm_medium", "print"],
      ["utm_campaign", "s27"],
      ["utm_content", "poster-a"],
      ["utm_term", "carpool"],
    ]);
  });

  it("allows exactly the five keys, in that order", () => {
    expect([...CAMPAIGN_PARAM_KEYS]).toEqual([
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_content",
      "utm_term",
    ]);
  });

  it("orders by the allow-list, not by the request", () => {
    expect(
      campaignParamsFrom({
        utm_term: "t",
        utm_campaign: "c",
        utm_source: "s",
      }),
    ).toEqual([
      ["utm_source", "s"],
      ["utm_campaign", "c"],
      ["utm_term", "t"],
    ]);
  });

  it.each([
    ["utm_id, which Mixpanel reads but no link here uses", "utm_id"],
    ["a vendor key Mixpanel reads", "utm_source_platform"],
    ["a click id", "gclid"],
    ["the return path", "callbackUrl"],
    ["a route parameter Next merges into the query", "postId"],
    ["a key differing only in case", "UTM_SOURCE"],
    ["a key with a trailing space", "utm_source "],
    ["a bracketed key", "utm_source[]"],
  ])("drops %s", (_what, key) => {
    expect(campaignParamsFrom({ [key]: "flyer" })).toEqual([]);
  });

  it("carries the allowed keys out of a query that also has others", () => {
    expect(
      campaignParamsFrom({
        callbackUrl: "/community/abc",
        postId: "abc",
        utm_source: "flyer",
        tab: "account",
      }),
    ).toEqual([["utm_source", "flyer"]]);
  });

  it(`keeps a value of exactly ${MAX_CAMPAIGN_VALUE_LENGTH} characters`, () => {
    const value = "a".repeat(MAX_CAMPAIGN_VALUE_LENGTH);
    expect(campaignParamsFrom({ utm_source: value })).toEqual([
      ["utm_source", value],
    ]);
  });

  it(`drops a value of ${MAX_CAMPAIGN_VALUE_LENGTH + 1} characters`, () => {
    expect(
      campaignParamsFrom({
        utm_source: "a".repeat(MAX_CAMPAIGN_VALUE_LENGTH + 1),
      }),
    ).toEqual([]);
  });

  it("keeps a one-character value", () => {
    expect(campaignParamsFrom({ utm_source: "a" })).toEqual([
      ["utm_source", "a"],
    ]);
  });

  it.each([
    ["letters and digits", "Flyer2027"],
    ["a dot", "s27.v2"],
    ["an underscore", "spring_27"],
    ["a tilde", "s27~a"],
    ["a hyphen", "poster-a"],
    ["only punctuation from the set", "._~-"],
  ])("keeps %s", (_what, value) => {
    expect(campaignParamsFrom({ utm_source: value })).toEqual([
      ["utm_source", value],
    ]);
  });

  it.each([
    ["the empty string", ""],
    ["an absolute URL", "https://evil.example"],
    ["a protocol-relative URL", "//evil.example"],
    ["a path", "/sign-in"],
    ["a colon", "a:b"],
    ["a CRLF, as Next decodes %0D%0A", "flyer\r\nSet-Cookie: x=1"],
    ["a bare LF", "flyer\nx"],
    ["a NUL", "flyer\u0000"],
    ["a tab", "fly\ter"],
    ["a space", "spring 27"],
    ["a plus, which form-decoding would read as a space", "a+b"],
    ["a query delimiter", "a&utm_medium=x"],
    ["an equals sign", "a=b"],
    ["a fragment", "a#b"],
    ["a question mark", "a?b"],
    ["a percent sign, which would re-decode", "%2F"],
    ["a backslash", "a\\b"],
    ["angle brackets", "<script>"],
    ["a quote", 'a"b'],
    ["non-ASCII", "café"],
    ["an emoji", "flyer\u{1F697}"],
    ["a right-to-left override", "a‮b"],
  ])("drops %s", (_what, value) => {
    expect(campaignParamsFrom({ utm_source: value })).toEqual([]);
  });

  it("drops a repeated key rather than picking one copy", () => {
    expect(campaignParamsFrom({ utm_source: ["flyer", "qr"] })).toEqual([]);
  });

  it("drops a repeated key even when both copies agree", () => {
    expect(campaignParamsFrom({ utm_source: ["flyer", "flyer"] })).toEqual([]);
  });

  it("drops one bad key without dropping its good neighbours", () => {
    expect(
      campaignParamsFrom({
        utm_source: "https://evil.example",
        utm_medium: ["a", "b"],
        utm_campaign: "s27",
      }),
    ).toEqual([["utm_campaign", "s27"]]);
  });

  it.each([
    ["undefined (a context with no query)", undefined],
    ["an empty query", {}],
  ])("is empty for %s", (_what, query) => {
    expect(campaignParamsFrom(query)).toEqual([]);
  });

  it("ignores a value that is not a string at all", () => {
    expect(
      campaignParamsFrom({ utm_source: 42 } as unknown as ParsedUrlQuery),
    ).toEqual([]);
  });
});

describe("withCampaignParams", () => {
  it("appends the tags as top-level parameters", () => {
    expect(
      withCampaignParams("/sign-in", {
        utm_source: "flyer",
        utm_campaign: "s27",
      }),
    ).toBe("/sign-in?utm_source=flyer&utm_campaign=s27");
  });

  it("writes the tags in allow-list order whatever the request's", () => {
    expect(
      withCampaignParams("/profile/setup", {
        utm_campaign: "s27",
        utm_source: "flyer",
      }),
    ).toBe("/profile/setup?utm_source=flyer&utm_campaign=s27");
  });

  it("writes an allowed value as it is, with no percent-encoding", () => {
    // `URLSearchParams` would write `~` as `%7E`; the allowed set is RFC
    // 3986 unreserved, so nothing in it needs escaping.
    expect(withCampaignParams("/sign-in", { utm_source: "a.b_c~d-e" })).toBe(
      "/sign-in?utm_source=a.b_c~d-e",
    );
  });

  it.each([
    ["no query at all", undefined],
    ["an empty query", {}],
    ["only non-campaign keys", { tab: "account", postId: "abc" }],
    ["only refused campaign values", { utm_source: "https://evil.example" }],
    ["only a repeated campaign key", { utm_source: ["a", "b"] }],
  ])(
    "returns the destination unchanged for %s",
    (_what, query: ParsedUrlQuery | undefined) => {
      for (const destination of [
        "/sign-in",
        "/profile/setup",
        "/sign-in?callbackUrl=%2Fcommunity%2Fabc",
        "/community/abc?utm_source=old#comment-1",
        // Not something a guard builds, and returned as is all the same.
        "/a?b=c&&d=e",
      ]) {
        expect(withCampaignParams(destination, query)).toBe(destination);
      }
    },
  );

  it("adds the tags beside callbackUrl, not inside it", () => {
    const link = withCampaignParams(signInPathFor("/community/abc"), {
      utm_source: "flyer",
    });

    expect(link).toBe(
      "/sign-in?callbackUrl=%2Fcommunity%2Fabc&utm_source=flyer",
    );

    const url = new URL(link, "http://localhost");
    expect([...url.searchParams.keys()]).toEqual(["callbackUrl", "utm_source"]);
    // The return path is exactly what `signInPathFor` put there.
    expect(safeReturnPath(url.searchParams.get("callbackUrl"))).toBe(
      "/community/abc",
    );
  });

  it("keeps the destination's own query byte for byte", () => {
    expect(
      withCampaignParams("/community/search?q=a%20b&sort=new", {
        utm_source: "flyer",
      }),
    ).toBe("/community/search?q=a%20b&sort=new&utm_source=flyer");
  });

  it("puts the tags before a fragment, not after it", () => {
    expect(
      withCampaignParams("/community/abc#comment-1", { utm_source: "flyer" }),
    ).toBe("/community/abc?utm_source=flyer#comment-1");
    expect(
      withCampaignParams("/community/abc?x=1#comment-1", {
        utm_source: "flyer",
      }),
    ).toBe("/community/abc?x=1&utm_source=flyer#comment-1");
  });

  it("replaces a tag the destination already names, rather than repeating it", () => {
    // The honest path: a signed-in student opening a Community link from a
    // flyer, whose validated callback already carries the same tag.
    expect(
      withCampaignParams("/community/abc?utm_source=flyer", {
        utm_source: "flyer",
      }),
    ).toBe("/community/abc?utm_source=flyer");

    // And the request's value wins over the destination's, because Mixpanel
    // reads the first match.
    expect(
      withCampaignParams("/community/abc?utm_source=old&x=1&utm_campaign=c", {
        utm_source: "new",
      }),
    ).toBe("/community/abc?x=1&utm_campaign=c&utm_source=new");
  });

  it("recognises a destination's tag however its key is encoded", () => {
    expect(
      withCampaignParams("/community/abc?utm%5Fsource=old", {
        utm_source: "new",
      }),
    ).toBe("/community/abc?utm_source=new");
  });

  it("survives a destination key that is not valid percent-encoding", () => {
    expect(
      withCampaignParams("/community/abc?%E0%A4%A=1", { utm_source: "flyer" }),
    ).toBe("/community/abc?%E0%A4%A=1&utm_source=flyer");
  });

  it("carries none of the other parameters on the request", () => {
    expect(
      withCampaignParams("/sign-in", {
        callbackUrl: "https://evil.example",
        next: "/admin",
        utm_source: "flyer",
        utm_medium: "https://evil.example",
        utm_id: "123",
      }),
    ).toBe("/sign-in?utm_source=flyer");
  });

  it("cannot produce a foreign or protocol-relative Location", () => {
    for (const value of [
      "//evil.example",
      "https://evil.example",
      "/\\evil.example",
      "\r\nLocation: https://evil.example",
    ]) {
      const result = withCampaignParams("/sign-in", { utm_source: value });
      expect(result).toBe("/sign-in");
    }
  });
});

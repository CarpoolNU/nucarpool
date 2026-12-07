import type { ParsedUrlQuery } from "querystring";

/**
 * Campaign tags carried across a page-guard redirect (SCRUM-823).
 *
 * Flyer and QR links into the app carry `utm_*` parameters, and the first page
 * to load Mixpanel is `/sign-in`: `pages/sign-in.tsx` imports `utils/mixpanel`
 * statically, and `track_pageview: true` records whatever `utm_*` the URL has
 * at that moment, then persists it as super properties for every later event.
 * Mixpanel reads the tags from the URL and nowhere else, so a guard that
 * redirects to a bare `/sign-in` loses the campaign for good, and the signup
 * counts as organic.
 *
 * **What is copied is a closed allow-list, not the query.** A guard's redirect
 * is a `Location` header built from a request anybody can craft, so copying
 * the query wholesale would reflect arbitrary input into it. Only the five
 * standard keys below are carried, and only a value that is plainly a tag:
 * one string, 1 to {@link MAX_CAMPAIGN_VALUE_LENGTH} characters, from the
 * URL-unreserved set. Anything else (a repeated key, an empty value, a URL, a
 * CRLF, a value that would need percent-encoding) is dropped rather than
 * cleaned up, because a tag that needed cleaning was not printed on a flyer.
 * Mixpanel also understands `utm_id` and a few vendor keys; no campaign link
 * this app hands out uses them, so they stay out until one does.
 *
 * **The tags go beside the destination's own query, never inside it.**
 * Mixpanel matches `[?&]utm_source=` against the raw URL, so a tag encoded into
 * `callbackUrl` (SCRUM-812) is invisible to it. `signInPathFor` and
 * `safeReturnPath` keep their contracts; this is applied to what they return.
 */

/** The keys carried, in the order they are written to a destination. */
export const CAMPAIGN_PARAM_KEYS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
] as const;

export type CampaignParamKey = (typeof CAMPAIGN_PARAM_KEYS)[number];

/**
 * Longer than any tag a campaign would print, and short enough that a hostile
 * link cannot make the redirect header absurd: five keys at this cap stay far
 * below any server's header limit.
 */
export const MAX_CAMPAIGN_VALUE_LENGTH = 100;

/**
 * RFC 3986's unreserved characters. A value made only of these needs no
 * percent-encoding, so what is written into the `Location` header is the
 * value itself, byte for byte, and cannot carry a delimiter (`&`, `#`, `/`,
 * `:`), a space or a control character.
 */
const CAMPAIGN_VALUE = /^[A-Za-z0-9._~-]+$/;

/**
 * The allowed campaign parameters in `query`, as ordered `[key, value]` pairs.
 *
 * Order is {@link CAMPAIGN_PARAM_KEYS}, not the request's, so the same tags
 * always produce the same `Location` header however the link spelled them.
 *
 * `query` is Next's `context.query`, whose values Next has already
 * percent-decoded: `utm_source=https%3A%2F%2Fevil` arrives here as
 * `https://evil`, and is refused on its decoded form.
 */
export function campaignParamsFrom(
  query: ParsedUrlQuery | undefined,
): Array<[CampaignParamKey, string]> {
  if (!query) return [];

  const kept: Array<[CampaignParamKey, string]> = [];
  for (const key of CAMPAIGN_PARAM_KEYS) {
    const value = query[key];
    // An array is the key repeated. Picking one of the copies would be a
    // guess about which the link meant, so neither is carried.
    if (typeof value !== "string") continue;
    if (value.length === 0 || value.length > MAX_CAMPAIGN_VALUE_LENGTH) {
      continue;
    }
    if (!CAMPAIGN_VALUE.test(value)) continue;
    kept.push([key, value]);
  }
  return kept;
}

/** A query segment's key, decoded the way a form-encoded query is. */
const segmentKey = (segment: string): string => {
  const raw = segment.split("=", 1)[0].replace(/\+/g, " ");
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

/**
 * `destination` with the allowed campaign parameters from `query` appended as
 * top-level parameters.
 *
 * `destination` is a same-origin path the guard already chose (`/sign-in`,
 * `/profile/setup`, `signInPathFor(...)`, or the validated `callbackUrl`), and
 * may carry a query and a fragment of its own. Its existing parameters are
 * kept exactly as written, and the tags go after them and before any `#`.
 *
 * **With nothing to carry, `destination` comes back unchanged**, the same
 * string, so every redirect that has no campaign on it is byte-identical to
 * what the guard built before this existed.
 *
 * A tag the destination already names is replaced, not repeated. That happens
 * on an honest path: an already signed-in student who opens a Community link
 * from a flyer reaches `/sign-in?callbackUrl=%2Fcommunity%2Fx%3Futm_source%3Dflyer&utm_source=flyer`,
 * and the validated callback already says `utm_source=flyer`. Mixpanel takes
 * the first match, so the value from this request is the one that should be
 * there, once.
 */
export function withCampaignParams(
  destination: string,
  query: ParsedUrlQuery | undefined,
): string {
  const params = campaignParamsFrom(query);
  if (params.length === 0) return destination;

  const hashAt = destination.indexOf("#");
  const beforeHash = hashAt === -1 ? destination : destination.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : destination.slice(hashAt);

  const queryAt = beforeHash.indexOf("?");
  const path = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);
  const search = queryAt === -1 ? "" : beforeHash.slice(queryAt + 1);

  const replaced = new Set<string>(params.map(([key]) => key));
  const kept = search
    .split("&")
    .filter((segment) => segment !== "" && !replaced.has(segmentKey(segment)));

  // `encodeURIComponent` is the identity on the allowed character set, so
  // this writes the value as it was validated. It is here so that a future
  // widening of `CAMPAIGN_VALUE` cannot write a raw delimiter.
  const added = params.map(
    ([key, value]) => `${key}=${encodeURIComponent(value)}`,
  );

  return `${path}?${[...kept, ...added].join("&")}${hash}`;
}

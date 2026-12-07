/**
 * What a failed query should say to the reader.
 *
 * **Because `error.message` is not always written for one.** The services
 * write their refusals as sentences — "No such category: bogus" — and those go
 * through untouched; that message is the only part of a failure that tells the
 * reader what they did. But a request that the procedure's Zod schema rejects
 * never reaches a service, and tRPC puts the serialized issue list in
 * `message`, so rendering it verbatim prints `"code": "too_big"` and a JSON
 * path into a reading column. That is reachable without a crafted request:
 * `/community/search?q=<101 characters>` is a pasted URL, since the box caps
 * what can be typed and nothing caps what can be pasted (SCRUM-692).
 *
 * **It sniffs the message rather than the error code**, because the code does
 * not separate the two. `TEXT_TOO_LONG` and `TEXT_EMPTY` are BAD_REQUEST and
 * are sentences; the validator's dump is BAD_REQUEST and is not.
 */
const FALLBACK = {
  /** A query's input came from a URL, which is the only way to get it wrong. */
  request: "That link asked for something this page can't request.",
  /**
   * A mutation's input came from a form the person just filled in, so blaming
   * a link would be wrong. The composers gate submit on the same limits the
   * router checks (SCRUM-783), so reaching this means a rule the client does
   * not mirror — and "check what you entered" is still the honest advice.
   */
  submission:
    "That couldn't be sent as written. Check what you entered and try again.",
} as const;

export type ErrorSource = keyof typeof FALLBACK;

/**
 * A request that never reached the server, whichever kind of request it was.
 *
 * **One sentence for both sources**, because neither fallback above is true
 * of it: the link was fine and so was what the person entered.
 */
const UNREACHABLE =
  "Couldn't reach CarpoolNU — check your connection and try again.";

/**
 * What each engine's `fetch` rejects with when the request does not get out —
 * Chromium, WebKit, Gecko. tRPC's client error takes its message from that
 * `TypeError` unchanged, so this is what a dropped connection put on screen
 * (SCRUM-810).
 *
 * **Matched whole rather than by substring**, so a sentence a service wrote is
 * never mistaken for one of these. The cost is that an engine rewording its
 * message falls through to showing the browser's text again — the behaviour
 * before this existed, rather than a wrong sentence.
 */
const NETWORK_FAILURE_MESSAGES: ReadonlySet<string> = new Set([
  "Failed to fetch",
  "Load failed",
  "NetworkError when attempting to fetch resource.",
]);

/**
 * Whether a message is serialized JSON rather than prose.
 *
 * **Any JSON array or object counts, not only a list of Zod issues.** The bar
 * SCRUM-783 sets is that no Community page shows an error opening with `[` or
 * `{`, and a JSON value is never a sentence whatever its shape. Parsing is
 * still what decides it, so prose that merely opens with a bracket — "[Parking]
 * posts are closed" — fails the parse and is left alone.
 */
const isSerialized = (message: string): boolean => {
  const opening = message.trimStart()[0];
  if (opening !== "[" && opening !== "{") return false;

  try {
    const parsed: unknown = JSON.parse(message);
    return typeof parsed === "object" && parsed !== null;
  } catch {
    return false;
  }
};

/**
 * Whether a query failed because the thing it asked for is not there.
 *
 * **The only failure a page may render as "gone".** The service answers a
 * deleted, hidden or blocked target with NOT_FOUND on purpose, so that copy is
 * right for it — but a dropped connection arrives with no `data` at all, and a
 * 500 with a code that says nothing about the content. Calling either of those
 * a removal tells a reader on a flaky phone that a post they can still reach
 * was deleted (SCRUM-792).
 */
export const isNotFound = (
  error: { data?: { code?: string } | null } | null | undefined,
): boolean => error?.data?.code === "NOT_FOUND";

export const readableError = (
  message: string | null | undefined,
  source: ErrorSource = "request",
): string | null => {
  if (message === null || message === undefined) return null;
  if (NETWORK_FAILURE_MESSAGES.has(message.trim())) return UNREACHABLE;
  return isSerialized(message) ? FALLBACK[source] : message;
};

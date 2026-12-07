/**
 * Where a visitor goes after signing in, carried through `/sign-in` as a query
 * parameter (SCRUM-812).
 *
 * A page guard that sends a signed-out visitor to sign in builds the link with
 * `signInPathFor(context.resolvedUrl)`. `pages/sign-in.tsx` reads the parameter
 * back through `safeReturnPath` and hands the result to NextAuth's `signIn` as
 * `callbackUrl`, so a shared `/community/<postId>` link survives the round trip
 * through Northeastern SSO instead of ending on `/`.
 *
 * **The parameter is attacker-controlled.** Anyone can send a student a
 * `/sign-in?callbackUrl=...` link, so whatever it names is where a freshly
 * signed-in session would be sent. `safeReturnPath` therefore admits only a
 * path on this origin and returns `null` for everything else, which the caller
 * replaces with `/`. NextAuth's default `redirect` callback also refuses a
 * foreign origin, but that is its default, not a contract this app configures,
 * and the signed-in branch of `sign-in.tsx` redirects without going through
 * NextAuth at all. So this check is the one the app relies on.
 *
 * It is named `callbackUrl` because that is the name NextAuth's own sign-in
 * page uses for the same thing.
 */

/** The query parameter `/sign-in` reads its return path from. */
export const RETURN_PATH_PARAM = "callbackUrl";

/** The sign-in page itself, which is never a useful place to return to. */
const SIGN_IN_PATH = "/sign-in";

/**
 * Longer than any real link into this app, and short enough that a hostile
 * one cannot make the redirect header absurd.
 */
const MAX_RETURN_PATH_LENGTH = 2048;

/**
 * A placeholder origin for resolving the candidate. `.invalid` is reserved
 * (RFC 2606), so it can never collide with a real host. If resolving against
 * it produces any other origin, the candidate named a host of its own.
 */
const PROBE_ORIGIN = "http://return-path.invalid";

/**
 * Space, the C0 controls and DEL. The URL parser **strips** tab and newline
 * rather than rejecting them, so `/\t/evil.example` resolves as
 * `//evil.example`, a foreign host. Rejecting them outright is simpler than
 * reasoning about what the parser keeps.
 */
// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE = /[\u0000- \u007f]/;

/**
 * The value as a same-origin path (`/community/abc?x=1`), or `null` if it is
 * anything else: missing, repeated (an array), absolute (`https://...`),
 * protocol-relative (`//host`), backslashed (`/\host`, which browsers read as
 * `//host`), carrying control characters, too long, or the sign-in page.
 *
 * The result is the parser's normalised form rather than the input string, so
 * what is returned is exactly what was checked.
 */
export function safeReturnPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > MAX_RETURN_PATH_LENGTH) return null;

  // A path, and not a protocol-relative URL. Checked on the raw string, before
  // the parser has a chance to reinterpret it.
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  if (value.includes("\\") || CONTROL_OR_SPACE.test(value)) return null;

  let resolved: URL;
  try {
    resolved = new URL(value, PROBE_ORIGIN);
  } catch {
    return null;
  }
  if (resolved.origin !== PROBE_ORIGIN) return null;

  // Returning to `/sign-in` would only bounce again: a signed-in visitor there
  // is redirected straight back out.
  if (resolved.pathname === SIGN_IN_PATH) return null;

  return `${resolved.pathname}${resolved.search}${resolved.hash}`;
}

/**
 * The sign-in link for a visitor who asked for `requestedPath`. Falls back to a
 * bare `/sign-in` when the path would not survive `safeReturnPath` on the way
 * back, so a guard never builds a link the sign-in page will discard.
 */
export function signInPathFor(requestedPath: string): string {
  const returnPath = safeReturnPath(requestedPath);
  if (returnPath === null || returnPath === "/") return SIGN_IN_PATH;

  const query = new URLSearchParams({ [RETURN_PATH_PARAM]: returnPath });
  return `${SIGN_IN_PATH}?${query.toString()}`;
}

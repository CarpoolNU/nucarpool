/**
 * Staff display names, put in the order a person reads them (SCRUM-870).
 *
 * Northeastern's directory writes staff names surname first — `Cho, Jonathan`
 * — and the Azure AD provider copies the token's `name` claim into `User.name`
 * unchanged. Student accounts are written `Jonathan Cho` and are untouched.
 * Every ADMIN and MANAGER signs in with a staff account, so every one of them
 * saw their own name backwards in the account menu.
 *
 * The rule is deliberately narrow: exactly one comma, a non-empty side either
 * way, and nothing after the comma that is a suffix. `John Smith, Jr.` is
 * already in reading order, and a name with two commas is left alone rather
 * than guessed at. Case is never changed — this reorders, it does not rewrite.
 */

/** Compared with full stops removed and case ignored, so `Jr.` matches `jr`. */
const NAME_SUFFIXES = new Set([
  "jr",
  "sr",
  "ii",
  "iii",
  "iv",
  "v",
  "phd",
  "md",
  "esq",
]);

const reorder = (name: string): string => {
  const parts = name.split(",");
  if (parts.length !== 2) return name;

  const surname = parts[0]!.trim();
  const given = parts[1]!.trim();
  if (surname.length === 0 || given.length === 0) return name;
  if (NAME_SUFFIXES.has(given.replace(/\./g, "").toLowerCase())) return name;

  return `${given} ${surname}`;
};

/**
 * `Cho, Jonathan` → `Jonathan Cho`; anything else comes back as it was.
 * `null` and `undefined` pass through, so the column's and the session's
 * nullable types survive the call.
 */
export function fromDirectoryOrder<T extends string | null | undefined>(
  name: T,
): T {
  return (typeof name === "string" ? reorder(name) : name) as T;
}

type UserNameClient = {
  user: {
    update: (args: {
      where: { id: string };
      data: { name: string };
    }) => Promise<unknown>;
  };
};

/**
 * Rewrite the signing-in user's own stored name if it is surname-first.
 *
 * NextAuth writes `name` only when it creates the user, so an account created
 * before this fix would otherwise keep the comma form for good. Run from the
 * `signIn` event, this corrects each such row the next time its owner signs
 * in, and costs nothing — no write at all — for a name already in order.
 */
export const correctStoredDirectoryName = async (
  client: UserNameClient,
  user: { id: string; name?: string | null },
): Promise<void> => {
  if (!user.name) return;

  const corrected = fromDirectoryOrder(user.name);
  if (corrected === user.name) return;

  await client.user.update({
    where: { id: user.id },
    data: { name: corrected },
  });
};

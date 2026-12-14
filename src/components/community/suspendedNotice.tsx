/**
 * What a suspended member is told, and the one rule every page uses to decide
 * whether the reader may write (SCRUM-844).
 *
 * **Before SCRUM-844 a suspension was only ever a refusal.** `profiles.me`
 * said nothing about it, so every page drew the composer, the vote and save
 * buttons and Report for a suspended member exactly as for anyone else, and
 * each one answered "Your community account is suspended." only once it was
 * used. `me` now carries the caller's own `suspended`, and this is where the
 * pages read it.
 *
 * **`canWrite` replaces `me.data !== null && me.data !== undefined`.** That
 * test meant "has a handle", which was the same as "may write" until a handle
 * could be suspended. Every page that used it to enable a control now asks
 * this instead, so there is one place that knows the two came apart.
 *
 * **The notice says what is left, not why.** The server's refusal names no
 * moderator and no report, because either would tell the member who
 * complained about them (`SuspendedError`), and this says no more than it.
 *
 * Product UI — merges into NUCarpool.
 */
import type { ReactNode } from "react";

/** `profiles.me` as a page holds it: loading, no handle, or the caller's own. */
type Me = { suspended: boolean } | null | undefined;

/** Whether the reader has a handle a moderator has suspended. */
export const isSuspended = (me: Me): boolean => me?.suspended === true;

/**
 * Whether the reader may post, reply, vote, save, report, and use the
 * member-only reads. `false` while `me` is loading or failed, as before.
 */
export const canWrite = (me: Me): boolean =>
  me !== null && me !== undefined && !me.suspended;

/**
 * The notice's headline, and the tooltip a write control carries while it is
 * off for this reason (SCRUM-845). One string, so the control never says
 * something different from the notice above it.
 */
export const SUSPENDED = "Your community account is suspended.";

/** The sentence every page shows, unless it has something narrower to say. */
const WHAT_IS_LEFT =
  "You can still read posts and replies, but you can't post, reply, vote, save or report.";

/**
 * Drawn above the page's content when the reader is suspended, and nothing
 * otherwise, so a page can render it unconditionally beside `HandlePrompt`.
 *
 * `children` replaces the second sentence on a page whose whole purpose is a
 * member-only read — Saved, a profile — where "you can still read" would be
 * true of the board and false of the page the member is on.
 */
export const SuspendedNotice = ({
  member,
  children,
}: {
  member: Me;
  children?: ReactNode;
}) => {
  if (!isSuspended(member)) return null;

  return (
    <div
      role="status"
      className="mt-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm"
    >
      <p className="font-bold text-amber-900">{SUSPENDED}</p>
      <p className="mt-1 text-gray-700">{children ?? WHAT_IS_LEFT}</p>
    </div>
  );
};

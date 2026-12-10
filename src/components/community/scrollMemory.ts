/**
 * Where a Community page was scrolled to, kept per history entry so Back can
 * put the reader there again (SCRUM-798).
 *
 * **Why Community needs its own.** `CommunityShell` scrolls an inner column,
 * not the window, so the browser's scroll restoration and Next's both have
 * nothing to restore: the window never moved. Reading three pages into the
 * feed, opening a post and pressing Back landed at the top of the feed, with
 * the pages still cached and the reader's place gone.
 *
 * **Keyed by Next's history-entry key and the URL, not the URL alone.** The
 * ticket proposed `asPath` plus a "was this a popstate?" flag. The entry key
 * that Next's router writes into `history.state` already answers that
 * question. A push makes a new key, so arriving at the feed by link finds
 * nothing saved and starts at the top, which is what a fresh visit should
 * do. Back and Forward return to an entry whose key is unchanged, so they
 * find what was saved when the reader left it. No popstate listener and no
 * module-level flag that a non-Community destination would leave set.
 *
 * The URL is in the key as well because `router.replace` keeps the entry's
 * key (`router.js`, `changeState`). The thread's delete flow replaces
 * `/community/45` with `/community`, and on the key alone the feed would be
 * scrolled to wherever the reader was in the thread they just deleted.
 *
 * **Saved on `routeChangeStart`, restored once per entry when the page says its
 * content is on screen.** See `useScrollMemory`.
 *
 * The helpers take `history.state` and a `Storage` as arguments rather than
 * reaching for the globals, so the node project can test them without a DOM.
 */
import { useRouter } from "next/router";
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/** A history entry as this module identifies one. */
export type ScrollEntry = { key: string; asPath: string };

const STORAGE_PREFIX = "community-scroll";

/**
 * The key Next's Pages Router stored on the current history entry, or `null`.
 *
 * `null` covers a state Next did not write: a hash change, a browser that
 * hands back no state, or the moment before the router's initial
 * `replaceState` lands. None of those can be matched again later, so this
 * module neither saves nor restores for them.
 */
export const historyEntryKey = (state: unknown): string | null => {
  if (typeof state !== "object" || state === null) return null;
  const key = (state as { key?: unknown }).key;
  return typeof key === "string" && key !== "" ? key : null;
};

/** The `sessionStorage` key one entry's position is kept under. */
export const scrollStorageKey = (entry: ScrollEntry): string =>
  `${STORAGE_PREFIX}:${entry.key}:${entry.asPath}`;

/**
 * Which entry a `routeChangeStart` is leaving.
 *
 * **Not simply `history.state`, because by the time a Back fires
 * `routeChangeStart` the browser has already moved `history.state` to the
 * destination.** Saving under it would file the feed's position under the
 * page Back is going to. So `history.state` is trusted only while it still
 * describes the page on screen, which is the case for every push and
 * replace: Next writes history after the event, not before it. On a popstate
 * it describes somewhere else, and the key captured when this page rendered
 * is used instead.
 *
 * Reading `history.state` first, when it applies, is what covers the first
 * page of a visit. The router writes that entry's key in a `replaceState` it
 * issues after a promise settles. A key captured at first render could be
 * missing, or left over from before a reload.
 */
export const entryBeingLeft = (
  state: unknown,
  rendered: { key: string | null; asPath: string },
): ScrollEntry | null => {
  const stateAs =
    typeof state === "object" && state !== null
      ? (state as { as?: unknown }).as
      : undefined;
  const key =
    stateAs === rendered.asPath ? historyEntryKey(state) : rendered.key;
  return key === null ? null : { key, asPath: rendered.asPath };
};

/**
 * Records a position. Never throws.
 *
 * `sessionStorage` refuses writes in some private-browsing modes and when
 * full. Losing a scroll position is a nuisance, and a navigation that throws
 * from a `routeChangeStart` listener is aborted (see
 * `useUnsavedChangesGuard`). So a failed write is ignored.
 */
export const saveScrollTop = (
  storage: Pick<Storage, "setItem">,
  entry: ScrollEntry,
  top: number,
): void => {
  try {
    storage.setItem(scrollStorageKey(entry), String(Math.round(top)));
  } catch {
    // See above: a lost position is better than a blocked navigation.
  }
};

/**
 * The position saved for an entry, or `null` when there is none to restore.
 *
 * Anything that is not a finite, non-negative number is treated as absent.
 * The value comes back from storage that any script on the origin can write.
 */
export const readScrollTop = (
  storage: Pick<Storage, "getItem">,
  entry: ScrollEntry,
): number | null => {
  let raw: string | null;
  try {
    raw = storage.getItem(scrollStorageKey(entry));
  } catch {
    return null;
  }
  if (raw === null || raw.trim() === "") return null;
  const top = Number(raw);
  return Number.isFinite(top) && top >= 0 ? top : null;
};

/**
 * `window.sessionStorage`, or `null` where reading it throws. Also used by
 * `postDraft.ts`.
 */
export const sessionStore = (): Storage | null => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

/**
 * Saves `scroller`'s position when the page is left, and puts it back when the
 * reader returns to the same history entry.
 *
 * **`contentReady` decides when to restore.** It has to be the render where
 * the list is back on screen at full length. Earlier than that, the column is
 * too short and the browser clamps `scrollTop` to whatever fits. The restore
 * runs once per entry, on the first render where `contentReady` is true, so
 * a page that never passes `true` never restores.
 *
 * **On a return with the pages still cached, that is the first render**, not
 * the end of the refetch SCRUM-779 started. While refetching, React Query
 * keeps serving the cached pages, so the column already has its full height.
 * Restoring then, in a layout effect, sets the position before the browser
 * paints and the reader never sees the top. Waiting for the refetch to
 * settle, as the ticket suggested in case this mattered, would show the top
 * of the feed and then jump. The refetch can still add or remove a post above
 * the reader, which moves the list by about a row. The acceptance criterion
 * allows that, and adjusting for it would mean fighting the reader if they
 * have started scrolling.
 *
 * When the cache has been collected, the list comes back one page long and
 * the position is clamped to it. Only the pages still cached can be scrolled
 * back to.
 */
export const useScrollMemory = (
  scroller: RefObject<HTMLElement | null>,
  contentReady: boolean,
): void => {
  const router = useRouter();
  const { asPath, events } = router;

  // The entry this page rendered for. A ref because it is read from an event
  // handler; updated in a layout effect so it is current before the restore
  // below runs in the same commit.
  const rendered = useRef<{ key: string | null; asPath: string }>({
    key: null,
    asPath,
  });
  // The storage key of the entry already restored. Without it, a later
  // `contentReady` flip (a refetch, a "Load more") would scroll the reader
  // back to where they started.
  const restoredFor = useRef<string | null>(null);

  useLayoutEffect(() => {
    rendered.current = {
      key: historyEntryKey(window.history.state),
      asPath,
    };
  }, [asPath]);

  useLayoutEffect(() => {
    const element = scroller.current;
    const { key } = rendered.current;
    if (!contentReady || element === null || key === null) return;

    const entry = { key, asPath: rendered.current.asPath };
    const id = scrollStorageKey(entry);
    if (restoredFor.current === id) return;
    restoredFor.current = id;

    const storage = sessionStore();
    const top = storage ? readScrollTop(storage, entry) : null;
    if (top !== null) element.scrollTop = top;
  }, [asPath, contentReady, scroller]);

  useEffect(() => {
    const save = () => {
      const element = scroller.current;
      const storage = sessionStore();
      const entry = entryBeingLeft(window.history.state, rendered.current);
      if (element === null || storage === null || entry === null) return;
      saveScrollTop(storage, entry, element.scrollTop);
    };
    events.on("routeChangeStart", save);
    return () => events.off("routeChangeStart", save);
  }, [events, scroller]);
};

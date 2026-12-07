/**
 * A half-written post, kept in `sessionStorage` so leaving the composer does
 * not lose it (SCRUM-811).
 *
 * **Why storage rather than a "you have unsaved changes" prompt.** Before this
 * the draft lived in plain `useState`, so a reload, the bottom nav, the
 * header's Map button, Cancel, or Back each discarded it without a word, while
 * a comment here and another in `Header.tsx` said otherwise. The profile
 * page's guard could have been wired in, but it only reaches the exits
 * `Header` draws. Back, a reload and every other link on the page would still
 * have lost the post. Keeping the draft covers all of them, and a student who
 * mis-taps on a phone comes back to their text instead of a modal.
 *
 * **Per tab and per handle.** `sessionStorage` ends with the tab, so a draft
 * does not outlive the session it was written in. The handle is in the key so
 * that someone signing in on the same tab after sign-out does not open the
 * composer onto the previous person's post.
 *
 * **Cleared when the post is created**, and also whenever title and body are
 * both blank, so emptying the fields is how a student throws a draft away.
 *
 * The helpers take a `Storage` as an argument, as `scrollMemory.ts` does, so
 * the node project can test them without a DOM.
 */
import { useCallback, useEffect, useState } from "react";
import { sessionStore } from "./scrollMemory";

export type PostDraft = {
  categorySlug: string;
  title: string;
  content: string;
};

export const EMPTY_POST_DRAFT: PostDraft = {
  categorySlug: "",
  title: "",
  content: "",
};

const STORAGE_PREFIX = "community-post-draft";

/** The `sessionStorage` key one member's draft is kept under. */
export const postDraftStorageKey = (handle: string): string =>
  `${STORAGE_PREFIX}:${handle}`;

/** A category alone is a default, not something anyone wrote. */
const isBlank = (draft: PostDraft): boolean =>
  draft.title.trim() === "" && draft.content.trim() === "";

/**
 * Records a draft, or removes the stored one when there is nothing left to
 * keep. Never throws.
 *
 * `sessionStorage` refuses writes in some private-browsing modes and when
 * full. The composer still works then; it just forgets on reload, as it did
 * before this module.
 */
export const savePostDraft = (
  storage: Pick<Storage, "setItem" | "removeItem">,
  handle: string,
  draft: PostDraft,
): void => {
  try {
    if (isBlank(draft)) {
      storage.removeItem(postDraftStorageKey(handle));
    } else {
      storage.setItem(postDraftStorageKey(handle), JSON.stringify(draft));
    }
  } catch {
    // See above: an unsaved draft is the old behaviour, not a failure.
  }
};

/**
 * The draft kept for `handle`, or `null` when there is none.
 *
 * The value comes back from storage that any script on the origin can write,
 * so anything that is not an object of strings is treated as absent. A field
 * that is simply missing reads as empty, so the rest of the post is not
 * thrown away with it.
 */
export const readPostDraft = (
  storage: Pick<Storage, "getItem">,
  handle: string,
): PostDraft | null => {
  let parsed: unknown;
  try {
    const raw = storage.getItem(postDraftStorageKey(handle));
    if (raw === null) return null;
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;

  const draft = { ...EMPTY_POST_DRAFT };
  for (const field of Object.keys(draft) as (keyof PostDraft)[]) {
    const value = (parsed as Record<string, unknown>)[field];
    if (value === undefined) continue;
    if (typeof value !== "string") return null;
    draft[field] = value;
  }
  return draft;
};

/** Forgets `handle`'s draft. Never throws. */
export const clearPostDraft = (
  storage: Pick<Storage, "removeItem">,
  handle: string,
): void => {
  try {
    storage.removeItem(postDraftStorageKey(handle));
  } catch {
    // Nothing to do: the draft simply stays until the tab closes.
  }
};

/**
 * The composer's draft state, restored from and written back to
 * `sessionStorage` for `handle`.
 *
 * **Read in the state initializer, not an effect.** An effect would render an
 * empty form first, and the write effect below would store that empty form
 * over the saved draft before the restore landed. The initializer only runs
 * in the browser: the composer mounts once the member's handle has loaded,
 * and tRPC's `ssr: false` means that never happens on the server.
 *
 * `discard` forgets the stored copy and leaves the form as it is, for the
 * moment a post has been created and the page is about to navigate away.
 */
export const usePostDraft = (handle: string) => {
  const [draft, setDraft] = useState<PostDraft>(() => {
    const storage = sessionStore();
    return (storage && readPostDraft(storage, handle)) ?? EMPTY_POST_DRAFT;
  });

  useEffect(() => {
    const storage = sessionStore();
    if (storage) savePostDraft(storage, handle, draft);
  }, [handle, draft]);

  const update = useCallback(
    (patch: Partial<PostDraft>) => setDraft((d) => ({ ...d, ...patch })),
    [],
  );

  const discard = useCallback(() => {
    const storage = sessionStore();
    if (storage) clearPostDraft(storage, handle);
  }, [handle]);

  return { draft, update, discard };
};

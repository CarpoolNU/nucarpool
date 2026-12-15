/**
 * The author's own controls: edit, and delete.
 *
 * **They render only when the server says the viewer wrote it.**
 * `viewerIsAuthor` is a field on `PublicPost` and `PublicComment`, decided
 * server-side; this file never compares handles to work it out. See that
 * field's doc comment for why the browser must not.
 *
 * **Rendering them is not what permits them.** Every procedure behind these
 * buttons re-resolves the row and refuses a non-author with `FORBIDDEN`, and
 * refuses everyone once the row is hidden or deleted. The flag decides what to
 * show; the server decides what happens.
 *
 * **Delete confirms inline rather than in a modal.** `ReportControl` uses a
 * portal because it has a form to put somewhere a `<p>` cannot hold one; this
 * has two buttons, which are phrasing content and sit in the metadata line
 * directly. The confirm is not decoration: the soft delete has no author-facing
 * undo, so one stray click would be unrecoverable for the person who made it.
 *
 * **A refusal is always shown.** A delete that lost to a moderator's hide comes
 * back `NOT_FOUND` and an author who saw nothing would believe their content
 * was still live.
 *
 * Product UI — merges into NUCarpool.
 */
import { useEffect, useRef, useState } from "react";
import {
  COMMENT_CONTENT_MAX_LENGTH,
  POST_CONTENT_MAX_LENGTH,
  POST_TITLE_MAX_LENGTH,
} from "../../server/community/content/domain/textLimits";
import type {
  PublicComment,
  PublicPost,
} from "../../server/community/content/public";
import { useMutation } from "@tanstack/react-query";
import { useTRPC } from "../../utils/trpc";
import { editDraftState } from "./editDraft";
import { ErrorNote } from "./shell";

/** The one sentence a blocked draft gets, per reason. */
const BLOCKED_NOTE = {
  empty: "Nothing to save — the text is empty.",
  "too-long": "Too long to save.",
  unchanged: "No changes yet.",
} as const;

const linkButton =
  "text-xs text-gray-500 underline underline-offset-2 hover:text-northeastern-red disabled:no-underline disabled:opacity-40";

/**
 * Edit and Delete, with Delete behind a confirm.
 *
 * `busy` holds both buttons while *either* request is in flight, so a delete
 * cannot be fired at a row an edit is still writing.
 *
 * **Every swap here moves focus on purpose** (SCRUM-795), because each one
 * unmounts or repurposes the button that was just pressed:
 *
 *  - **Delete → the confirm lands on "Keep it".** React reconciles the confirm's
 *    first button onto Delete's DOM node, so focus used to stay put on what
 *    was now "Yes, delete" — and a second press of the same key deleted, past
 *    the one guard against an unrecoverable click. The safe answer gets focus.
 *  - **"Keep it" → back to Delete**, the control the reader came from.
 *  - **Closing the editor → back to Edit.** That is why this stays mounted
 *    while `editing` and renders nothing: it has to see the editor close to
 *    know it should take focus, and a component mounting fresh cannot tell
 *    that apart from the page's first render.
 */
export const AuthorActions = ({
  noun,
  busy,
  editing,
  onEdit,
  onDelete,
}: {
  /** "post" or "reply" — what the confirm asks about. */
  noun: string;
  busy: boolean;
  /** True while this row's editor is open in place of its content. */
  editing: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) => {
  const [confirming, setConfirming] = useState(false);
  const editRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);

  // Set by "Keep it" only, so the first render — and any other way the
  // confirm closes — does not pull focus out of wherever the reader is.
  const backingOut = useRef(false);
  useEffect(() => {
    if (confirming) {
      keepRef.current?.focus();
    } else if (backingOut.current) {
      backingOut.current = false;
      deleteRef.current?.focus();
    }
  }, [confirming]);

  const wasEditing = useRef(editing);
  useEffect(() => {
    if (wasEditing.current && !editing) editRef.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  if (editing) return null;

  if (confirming) {
    return (
      <>
        <span className="text-xs text-gray-600">Delete this {noun}?</span>
        {/* `aria-disabled` while the delete is in flight, not `disabled`, for
            the focus reason `ListFooter` gives: a reader who tabbed to this
            and pressed it would otherwise be thrown to `<body>`. */}
        <button
          type="button"
          aria-disabled={busy}
          onClick={() => {
            if (!busy) onDelete();
          }}
          className="text-northeastern-red text-xs font-bold underline underline-offset-2 aria-disabled:opacity-40"
        >
          {busy ? "Deleting…" : "Yes, delete"}
        </button>
        <button
          ref={keepRef}
          type="button"
          aria-disabled={busy}
          onClick={() => {
            if (busy) return;
            backingOut.current = true;
            setConfirming(false);
          }}
          className={`${linkButton} aria-disabled:no-underline aria-disabled:opacity-40`}
        >
          Keep it
        </button>
      </>
    );
  }

  return (
    <>
      <button
        ref={editRef}
        type="button"
        disabled={busy}
        onClick={onEdit}
        className={linkButton}
      >
        Edit
      </button>
      <button
        ref={deleteRef}
        type="button"
        disabled={busy}
        onClick={() => setConfirming(true)}
        className={linkButton}
      >
        Delete
      </button>
    </>
  );
};

/**
 * The character counter, which appears only as a limit comes into view.
 *
 * Counts the value as typed, padding included, because that is what the
 * router's `max` measures — see `editDraft.ts`. A trimmed count read "0
 * characters left" beside a Save button the gate had already disabled.
 */
const Counter = ({ value, max }: { value: string; max: number }) => {
  const remaining = max - value.length;
  if (remaining > 200) {
    return <span />;
  }
  return (
    <span
      className={`text-xs ${remaining < 0 ? "text-northeastern-red" : "text-gray-500"}`}
    >
      {remaining} characters left
    </span>
  );
};

/**
 * The post editor, shown in place of the title and body.
 *
 * **There is no category picker**, matching `posts.edit`, which takes none: a
 * post gathers its votes, comments and saves inside a category, and moving it
 * would move that history under readers who never chose it.
 */
export const PostEditor = ({
  post,
  onSaved,
  onCancel,
}: {
  post: PublicPost;
  onSaved: () => Promise<unknown> | void;
  onCancel: () => void;
}) => {
  const [title, setTitle] = useState(post.title);
  const [content, setContent] = useState(post.content);

  const trpc = useTRPC();
  const edit = useMutation(
    trpc.community.posts.edit.mutationOptions({
      onSuccess: async () => {
        await onSaved();
        onCancel();
      },
    }),
  );

  const draft = editDraftState([
    { value: title, original: post.title, max: POST_TITLE_MAX_LENGTH },
    { value: content, original: post.content, max: POST_CONTENT_MAX_LENGTH },
  ]);

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (edit.isPending || !draft.canSubmit) return;
        edit.mutate({ postId: post.id, title, content });
      }}
    >
      <label htmlFor="edit-title" className="font-montserrat text-sm font-bold">
        Title
      </label>
      {/* `autoFocus`, because pressing Edit unmounts the button that had
          focus (SCRUM-795): without it the reader lands on `<body>` rather
          than in the thing they asked to change. */}
      <input
        autoFocus
        id="edit-title"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        className="font-montserrat focus:border-northeastern-red mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-lg leading-tight font-bold focus:outline-none"
      />
      <Counter value={title} max={POST_TITLE_MAX_LENGTH} />

      <label
        htmlFor="edit-content"
        className="font-montserrat mt-4 block text-sm font-bold"
      >
        Body
      </label>
      <textarea
        id="edit-content"
        value={content}
        onChange={(event) => setContent(event.target.value)}
        rows={8}
        className="focus:border-northeastern-red mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-base leading-relaxed focus:outline-none"
      />

      <div className="mt-2 flex items-center justify-between gap-3">
        <Counter value={content} max={POST_CONTENT_MAX_LENGTH} />
        <div className="flex items-center gap-3">
          {draft.blockedBy ? (
            <span className="text-xs text-gray-500">
              {BLOCKED_NOTE[draft.blockedBy]}
            </span>
          ) : null}
          <button
            type="button"
            onClick={onCancel}
            disabled={edit.isPending}
            className={linkButton}
          >
            Cancel
          </button>
          {/* Pending is `aria-disabled`, so focus survives the save; the
              submit handler refuses the second press. A draft the gate
              blocks stays `disabled`: focus is in a field when that flips. */}
          <button
            type="submit"
            disabled={!draft.canSubmit}
            aria-disabled={edit.isPending}
            className="bg-northeastern-red font-montserrat rounded-md px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-[#a60d26] disabled:opacity-40 aria-disabled:opacity-40"
          >
            {edit.isPending ? "Saving…" : "Save changes"}
          </button>
        </div>
      </div>
      {edit.error ? <ErrorNote>{edit.error.message}</ErrorNote> : null}
    </form>
  );
};

/** The reply editor, shown in place of a comment's body. */
export const CommentEditor = ({
  comment,
  onSaved,
  onCancel,
}: {
  comment: PublicComment;
  onSaved: () => Promise<unknown> | void;
  onCancel: () => void;
}) => {
  const [content, setContent] = useState(comment.content);

  const trpc = useTRPC();
  const edit = useMutation(
    trpc.community.comments.edit.mutationOptions({
      onSuccess: async () => {
        await onSaved();
        onCancel();
      },
    }),
  );

  const draft = editDraftState([
    {
      value: content,
      original: comment.content,
      max: COMMENT_CONTENT_MAX_LENGTH,
    },
  ]);

  return (
    <form
      className="mt-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (edit.isPending || !draft.canSubmit) return;
        edit.mutate({ commentId: comment.id, content });
      }}
    >
      <label htmlFor={`edit-${comment.id}`} className="sr-only">
        Edit your reply
      </label>
      {/* `autoFocus`, for the reason the post editor's title gives. */}
      <textarea
        autoFocus
        id={`edit-${comment.id}`}
        value={content}
        onChange={(event) => setContent(event.target.value)}
        rows={3}
        className="focus:border-northeastern-red w-full rounded-md border border-gray-300 px-3 py-2 text-sm leading-relaxed focus:outline-none"
      />
      <div className="mt-2 flex items-center justify-between gap-3">
        <Counter value={content} max={COMMENT_CONTENT_MAX_LENGTH} />
        <div className="flex items-center gap-3">
          {draft.blockedBy ? (
            <span className="text-xs text-gray-500">
              {BLOCKED_NOTE[draft.blockedBy]}
            </span>
          ) : null}
          <button
            type="button"
            onClick={onCancel}
            disabled={edit.isPending}
            className={linkButton}
          >
            Cancel
          </button>
          {/* As the post editor's Save. */}
          <button
            type="submit"
            disabled={!draft.canSubmit}
            aria-disabled={edit.isPending}
            className="bg-northeastern-red font-montserrat rounded-md px-3 py-1.5 text-xs font-bold text-white transition-colors hover:bg-[#a60d26] disabled:opacity-40 aria-disabled:opacity-40"
          >
            {edit.isPending ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
      {edit.error ? <ErrorNote>{edit.error.message}</ErrorNote> : null}
    </form>
  );
};

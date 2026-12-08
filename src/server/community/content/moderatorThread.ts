import { requireModerator, type CommunityActor } from "../actor";
import type { CommunityHostPort } from "../host/CommunityHostPort";
import type { ProfileReader } from "../identity/ports";
import { decodeCursor, encodeCursor } from "../shared/cursor";
import { ContentUnavailableError } from "../shared/errors";
import { clampPageSize } from "../shared/paging";
import type {
  CategoryRepository,
  CommentRepository,
  PostRepository,
} from "./ports";
import { UNKNOWN_AUTHOR_HANDLE, type ModeratorThread } from "./public";

/**
 * A thread as a moderator reviewing a report sees it: the post and its
 * replies, hidden ones included and marked (SCRUM-819).
 *
 * **Why this is not a branch in `PostService.byId` or `CommentService.list`.**
 * Those are the student path, and their refusal is deliberately one answer for
 * four reasons — absent, deleted, hidden, blocked author — so that nobody can
 * tell hidden from absent and probe ids with the difference (spec §7.2). A
 * tier check inside them would put the moderator's wider view one condition
 * away from every student read. Here it is a separate class behind a separate
 * moderator-only procedure, reached only from the queue's link, and the
 * student methods read exactly as they did.
 *
 * **What it shows.** Hidden content, because that is the decision under
 * review. Content by the moderator's own block counterparts, because a
 * private block must not decide what a report review can see. Not content its
 * author deleted: that is the author withdrawing their writing, and not the
 * moderator's to read back.
 *
 * **Moderator access is recorded, not merely allowed** (spec §13.3), as
 * `ModerationService` records the queue. Every read writes one entry, whether
 * or not it found anything hidden, because the access happened either way;
 * the entry names the hidden post and replies the read put on screen. It is
 * written after the rows are read and before the handle and category lookups,
 * so a failure in those cannot leave a read unrecorded. A refusal writes
 * nothing: the tier check throws before any read, and an unknown or deleted
 * post means there was nothing to see.
 *
 * **Narrowed here as well as at the procedure**, for the reason
 * `ModerationService` gives: the transport is one caller of this class, not
 * the only one it will ever have.
 */
export class ModeratorThreadService {
  constructor(
    private readonly posts: Pick<PostRepository, "findForModeratorById">,
    private readonly comments: Pick<CommentRepository, "listForModerator">,
    private readonly categories: Pick<CategoryRepository, "findManyByIds">,
    private readonly profiles: ProfileReader,
    private readonly host: Pick<CommunityHostPort, "recordModeratorAction">,
  ) {}

  async read(
    actor: CommunityActor,
    input: { postId: string; cursor?: string; limit?: number },
  ): Promise<ModeratorThread> {
    const moderator = requireModerator(actor);
    const limit = clampPageSize(input.limit);

    const post = await this.posts.findForModeratorById(input.postId);
    if (!post) {
      throw new ContentUnavailableError();
    }

    // One more row than the page, so "is there another page?" needs no COUNT.
    const rows = await this.comments.listForModerator({
      postId: post.id,
      after: input.cursor ? decodeCursor(input.cursor, "new") : null,
      limit: limit + 1,
    });
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    await this.host.recordModeratorAction({
      moderatorId: moderator.userId,
      action: "community.moderation.thread",
      targetId: post.id,
      // The hidden content this read showed, which is what the audit exists
      // to answer. The visible replies are not listed: any student could have
      // read those.
      metadata: {
        postHidden: post.hiddenAt !== null,
        hiddenCommentIds: page
          .filter((row) => row.hiddenAt !== null)
          .map((row) => row.id),
      },
    });

    const [handles, categories] = await Promise.all([
      this.profiles.findManyByUserIds([
        ...new Set([post.authorId, ...page.map((row) => row.authorId)]),
      ]),
      this.categories.findManyByIds([post.categoryId]),
    ]);
    const category = categories.find((row) => row.id === post.categoryId);
    const handleOf = (userId: string) =>
      handles.get(userId)?.handle ?? UNKNOWN_AUTHOR_HANDLE;

    const last = page[page.length - 1];
    return {
      post: {
        id: post.id,
        title: post.title,
        content: post.content,
        // Blank when the category row is gone, as `PostService` renders it
        // (SCRUM-690).
        categorySlug: category?.slug ?? "",
        categoryName: category?.name ?? "",
        author: { handle: handleOf(post.authorId) },
        voteCount: post.voteCount,
        commentCount: post.commentCount,
        dateCreated: post.dateCreated,
        edited: post.editedAt !== null,
        hidden: post.hiddenAt !== null,
      },
      comments: page.map((row) => ({
        id: row.id,
        content: row.content,
        author: { handle: handleOf(row.authorId) },
        dateCreated: row.dateCreated,
        edited: row.editedAt !== null,
        hidden: row.hiddenAt !== null,
      })),
      nextCursor:
        hasMore && last
          ? encodeCursor({
              sort: "new",
              dateCreated: last.dateCreated,
              id: last.id,
            })
          : null,
    };
  }
}

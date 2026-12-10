import type { CommentRepository, PostRepository } from "./ports";
import type {
  ContentTarget,
  ContentTargetHider,
  ContentTargetReader,
  ContentThreadLocator,
  TargetType,
} from "./public";

/**
 * What `content` publishes to `moderation`: a post or a comment, read as a
 * report target, hidden on a moderator's decision, restored on one, and
 * placed in the thread a moderator can open to see it.
 *
 * **The `switch` over {@link TargetType} lives in this file and nowhere else**, so
 * `moderation` holds the discriminator and `content` holds what each arm
 * means. A third target type is one new arm in each method, and the compiler
 * names both through the exhaustiveness check.
 *
 * **The snapshot is server-built from the stored row, and no caller-supplied
 * string ever reaches it.** The post snapshot joins title and body; the comment
 * snapshot is the body. That is what makes it evidence: it records what the
 * row said when the report was filed, whatever the author does to it next and
 * whatever the reporter claims.
 *
 * **An id of the wrong type is simply not found.** Each arm asks only its own
 * table, and a post's id is not a row in `community_comment`, so the lookup
 * returns `null` — no type check of its own is needed.
 */
export class ContentTargets
  implements ContentTargetReader, ContentTargetHider, ContentThreadLocator
{
  private readonly visibility: ContentTargetVisibility;

  constructor(
    private readonly posts: PostRepository,
    private readonly comments: CommentRepository,
  ) {
    this.visibility = new ContentTargetVisibility(posts, comments);
  }

  async findVisibleTarget(
    type: TargetType,
    id: string,
    excludeAuthorIds: readonly string[],
  ): Promise<ContentTarget | null> {
    switch (type) {
      case "POST": {
        const post = await this.posts.findVisibleById(id, excludeAuthorIds);
        return post
          ? {
              authorId: post.authorId,
              snapshot: `${post.title}\n\n${post.content}`,
            }
          : null;
      }
      case "COMMENT": {
        const comment = await this.comments.findVisibleById(
          id,
          excludeAuthorIds,
        );
        return comment
          ? { authorId: comment.authorId, snapshot: comment.content }
          : null;
      }
      default:
        return assertNever(type);
    }
  }

  /**
   * A post answers for itself without a read: its id is its thread, whatever
   * state the row is in. Comments are looked up together, in one read.
   */
  async threadPostIds(
    targets: ReadonlyArray<{ type: TargetType; id: string }>,
  ): Promise<ReadonlyArray<string | null>> {
    const commentIds = targets
      .filter((target) => target.type === "COMMENT")
      .map((target) => target.id);
    const parents = await this.comments.findPostIds(commentIds);

    return targets.map((target) => {
      switch (target.type) {
        case "POST":
          return target.id;
        case "COMMENT":
          return parents.get(target.id) ?? null;
        default:
          return assertNever(target.type);
      }
    });
  }

  hide(type: TargetType, id: string, hiddenAt: Date): Promise<boolean> {
    return this.visibility.hide(type, id, hiddenAt);
  }

  restore(type: TargetType, id: string): Promise<boolean> {
    return this.visibility.restore(type, id);
  }
}

/**
 * The hiding half of {@link ContentTargets}, over the two visibility writes
 * alone.
 *
 * **Split out so a moderator's review can hide inside its own transaction**
 * (SCRUM-791). `PrismaPostVisibility` and `PrismaCommentVisibility` run over a
 * transaction client, which the full repositories cannot, so the composition
 * root builds one of these per review transaction. `ContentTargets` delegates
 * here, so the `switch` still has one home.
 */
export class ContentTargetVisibility implements ContentTargetHider {
  constructor(
    private readonly posts: Pick<PostRepository, "hide" | "unhide">,
    private readonly comments: Pick<CommentRepository, "hide" | "unhide">,
  ) {}

  async hide(type: TargetType, id: string, hiddenAt: Date): Promise<boolean> {
    switch (type) {
      case "POST":
        return this.posts.hide(id, hiddenAt);
      case "COMMENT":
        return this.comments.hide(id, hiddenAt);
      default:
        return assertNever(type);
    }
  }

  async restore(type: TargetType, id: string): Promise<boolean> {
    switch (type) {
      case "POST":
        return this.posts.unhide(id);
      case "COMMENT":
        return this.comments.unhide(id);
      default:
        return assertNever(type);
    }
  }
}

const assertNever = (value: never): never => {
  throw new Error(`Unhandled target type: ${String(value)}`);
};

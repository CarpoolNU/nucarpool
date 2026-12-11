import { ContentTargetVisibility } from "../content/targets";
import type { FakeCommunityHost } from "../host/fakeHost";
import type { ReviewScope, ReviewTransactions } from "../moderation/ports";
import type { FakeCommentRepository } from "./fakeCommentRepository";
import { FakeProfileRepository } from "./fakeProfileRepository";
import type { FakePostRepository } from "./fakeContentRepositories";
import type { FakeReportRepository } from "./fakeReportRepository";

/**
 * In-memory `ReviewTransactions`: a moderator review, or a filing's auto-hide
 * (SCRUM-808), over the fakes, with the two properties the real transaction
 * gives it (SCRUM-791).
 *
 * **It rolls back.** Every row a review can write — reports, posts, comments,
 * and a suspension's profiles — and the host's audit entries are snapshotted
 * when `run` starts, and put back
 * if `work` throws. A runner that only called `work` would let a service test
 * pass while depending on an atomicity nothing in the test provided, which is
 * the failure `FakeReportRepository`'s unique triple exists to prevent.
 *
 * **It runs one review at a time**, the in-memory shape of
 * `ReportRepository.lockTarget`. Coarser than the real lock, which serializes
 * reviews of one target only, but no service test depends on two reviews of
 * different targets overlapping. It also keeps one review's rollback from
 * discarding another's writes, which a snapshot of shared arrays would
 * otherwise do.
 *
 * Restoring keeps object identity: each stored row is the same object after a
 * rollback, with its fields put back, so a test that held a row before the
 * review still holds the stored one.
 *
 * `wrap` lets a test replace part of the scope — a hider that throws after
 * writing, say — while the rest stays bound to the same fakes.
 */
export class FakeReviewTransactions implements ReviewTransactions {
  private turn: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly state: {
      reports: FakeReportRepository;
      posts: FakePostRepository;
      comments: FakeCommentRepository;
      host: FakeCommunityHost;
      /**
       * The profiles a suspension writes (SCRUM-786). Optional, because a
       * review and an auto-hide never touch them: a suite that does not pass
       * one gets an empty repository, where every suspension moves nothing.
       */
      profiles?: FakeProfileRepository;
    },
    private readonly wrap: (scope: ReviewScope) => ReviewScope = (scope) =>
      scope,
  ) {}

  run<T>(work: (scope: ReviewScope) => Promise<T>): Promise<T> {
    const mine = this.turn.then(() => this.runAlone(work));
    // The next review waits for this one however it ends.
    this.turn = mine.catch(() => undefined);
    return mine;
  }

  private async runAlone<T>(
    work: (scope: ReviewScope) => Promise<T>,
  ): Promise<T> {
    const { reports, posts, comments, host } = this.state;
    const profiles = (this.state.profiles ??= new FakeProfileRepository());
    const restores = [
      snapshotRows(reports.rows),
      snapshotRows(posts.rows),
      snapshotRows(comments.rows),
      snapshotRows(profiles.rows),
      snapshotLength(host.auditEntries),
    ];

    try {
      return await work(
        this.wrap({
          reports,
          hider: new ContentTargetVisibility(posts, comments),
          audit: host,
          profiles,
        }),
      );
    } catch (error) {
      for (const restore of restores) {
        restore();
      }
      throw error;
    }
  }
}

/** Puts the array back to these rows, each with these fields. */
const snapshotRows = <R extends object>(rows: R[]): (() => void) => {
  const saved = rows.map((row) => [row, { ...row }] as const);
  return () => {
    rows.length = 0;
    for (const [row, fields] of saved) {
      rows.push(Object.assign(row, fields));
    }
  };
};

/** An append-only log: rolling back is forgetting what was appended. */
const snapshotLength = (entries: unknown[]): (() => void) => {
  const length = entries.length;
  return () => {
    entries.length = length;
  };
};

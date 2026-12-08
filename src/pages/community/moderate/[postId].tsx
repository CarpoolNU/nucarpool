/**
 * A reported thread as a moderator sees it, hidden content included and
 * marked (SCRUM-819). The moderation queue's "View post" / "View thread" link
 * opens this; see `ModeratorThreadView` for what it shows and why it is not
 * the ordinary thread page.
 *
 * **Guarded like every Community page**, so it is a 404 while Community is
 * off and a sign-in redirect for a signed-out visitor. Who may read the thread
 * is not the guard's question: `moderation.thread` is a moderator-tier
 * procedure and refuses anyone else on its own, and the view renders that
 * refusal.
 *
 * The view lives under `src/components/` rather than here because a test file
 * under `src/pages/` would compile into a route.
 */
import { useRouter } from "next/router";
import { ModeratorThreadView } from "../../../components/community/moderatorThreadView";
import { CommunityShell } from "../../../components/community/shell";
import PageTitle from "../../../components/PageTitle";
import { communityPageGuard } from "../../../utils/community/pageGuard";

export const getServerSideProps = communityPageGuard;

const ModeratorThreadPage = () => {
  const router = useRouter();
  const raw = router.query.postId;
  const postId = Array.isArray(raw) ? raw[0] : raw;

  return (
    <>
      <PageTitle page="Community Moderation" />
      <CommunityShell>
        {typeof postId === "string" ? (
          // Keyed by the post, so moving to another thread is a fresh read
          // with nothing carried over from the last one.
          <ModeratorThreadView key={postId} postId={postId} />
        ) : null}
      </CommunityShell>
    </>
  );
};

export default ModeratorThreadPage;

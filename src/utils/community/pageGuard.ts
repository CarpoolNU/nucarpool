import type { GetServerSideProps } from "next";
import { getServerSession } from "next-auth";
import { authOptions } from "../../pages/api/auth/[...nextauth]";
import { browserEnv } from "../env/browser";
import { withCampaignParams } from "../campaignParams";
import { signInPathFor } from "../signInReturnPath";

/**
 * The `getServerSideProps` every Community page exports (SCRUM-760).
 *
 * A page opts in with `export const getServerSideProps = communityPageGuard;`.
 * `pageGuardCoverage.test.ts` requires each module under `src/pages/community/`
 * and fails on any page whose export is not this exact function.
 *
 * **The flag comes first, before the session is read.** While
 * `NEXT_PUBLIC_COMMUNITY_ENABLED` is off, every Community URL is a 404 for
 * everyone. Checking the session first would send a signed-out visitor to
 * `/sign-in`, which shows that the route exists, while a signed-in one would
 * get the 404. Reading no session at all while the flag is off also means a
 * disabled Community costs no session lookup.
 *
 * After the flag, the order and the destinations are the ones
 * `pages/profile/index.tsx` uses: signed out goes to `/sign-in`, signed in but
 * not onboarded goes to `/profile/setup`. The one difference is that the
 * sign-in link carries the page that was asked for (SCRUM-812), because
 * Community URLs are the ones students share: a `/community/<postId>` link sent
 * to someone signed out should open that post once they have signed in, not
 * the map. `signInReturnPath.ts` validates it on both ends. **This guard routes people; it is not
 * the policy.** The API enforces participation on its own terms: every write
 * and member-tier read re-checks onboarding and terms on each call, while the
 * student-tier reads deliberately do not (SCRUM-803; the reasons are on
 * `communityStudentProcedure`). So a non-onboarded account that calls
 * `community.posts.list` directly gets the feed, by design.
 *
 * **What a page can assume because of it.** When a page renders on the
 * client, a signed-in, onboarded session existed for the request that
 * produced it. That is why the pages read no client session and do not wait
 * for one before they query. A session that expires while the page is open
 * shows up as a failed query, which each page already renders.
 */
export const communityPageGuard: GetServerSideProps<
  Record<string, never>
> = async (context) => {
  if (!browserEnv.NEXT_PUBLIC_COMMUNITY_ENABLED) {
    return { notFound: true };
  }

  const session = await getServerSession(context.req, context.res, authOptions);

  if (!session?.user) {
    /*
     * The campaign tags go on twice, deliberately (SCRUM-823). `resolvedUrl`
     * is the whole requested URL, so `signInPathFor` encodes any `utm_*` into
     * `callbackUrl` along with the path. That nested copy is kept: it is
     * inside a return path `safeReturnPath` validates on the way back, it is
     * invisible to Mixpanel on `/sign-in` (Mixpanel matches `[?&]utm_source=`
     * on the raw URL, and there it is percent-encoded), and stripping it would
     * mean `signInPathFor` no longer returns the page that was asked for. After
     * SSO it simply lands the student on the post with the tag still on it.
     *
     * The top-level copy is the one that attributes the visit, because
     * `/sign-in` is the page that records it. `withCampaignParams` adds only
     * the allow-listed tags, beside `callbackUrl` rather than inside it.
     */
    return {
      redirect: {
        destination: withCampaignParams(
          signInPathFor(context.resolvedUrl),
          context.query,
        ),
        permanent: false,
      },
    };
  }
  if (!session.user.isOnboarded) {
    return {
      redirect: {
        destination: withCampaignParams("/profile/setup", context.query),
        permanent: false,
      },
    };
  }

  return { props: {} };
};

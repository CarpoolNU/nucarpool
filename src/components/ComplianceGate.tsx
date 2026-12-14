import dynamic from "next/dynamic";
import { useSession } from "next-auth/react";
import { useQuery } from "@tanstack/react-query";
import { useTRPC } from "../utils/trpc";
import { needsTermsAcceptance } from "../utils/termsAcceptance";

/**
 * Loaded on demand, not statically.
 *
 * This gate is mounted in `_app`, so anything it imports at module scope lands
 * in the chunk every page pays for. Importing the modal directly cost +143 kB of
 * shared First Load JS - it pulls in `@headlessui/react` and, through
 * `trackEvent`, `mixpanel-browser` - and charged it to `/sign-in` and `/404` as
 * well. Almost nobody renders this dialog, so it is fetched only when they do.
 *
 * `ssr: false` because the gate cannot decide anything server-side anyway: the
 * session status is "loading" during SSR, so this always renders null there.
 */
const ComplianceModal = dynamic(
  () => import("./CompliancePortal").then((mod) => mod.ComplianceModal),
  { ssr: false },
);

/**
 * Shows the terms to any signed-in user who has not accepted them, wherever they
 * enter the app.
 *
 * Mounted once in `_app` rather than on the onboarding page. An
 * already-onboarded user with no consent recorded is redirected past
 * `/profile/setup` by `index.tsx`'s `getServerSideProps`, so a modal there
 * never reaches them - and their next profile save sets the flag anyway.
 * Mounting per-page leaves the same gap open for any page somebody forgets.
 *
 * Deliberately renders nothing until `user.me` has answered. Guessing "not
 * consented" while the query is in flight would flash a blocking dialog at users
 * who have already agreed.
 *
 * The condition is `needsTermsAcceptance` rather than the raw boolean, so that
 * re-consent on a terms update is one flag away and is not decided here. See
 * `src/utils/termsAcceptance.ts`: while that policy is off this behaves exactly
 * as the boolean check did, which is the point - adding a version must not
 * re-prompt anybody by itself.
 */
export const ComplianceGate = () => {
  const { status } = useSession();
  const isAuthenticated = status === "authenticated";

  const trpc = useTRPC();
  const { data: user } = useQuery(
    trpc.user.me.queryOptions(undefined, {
      enabled: isAuthenticated,
    }),
  );

  if (!isAuthenticated || !user || !needsTermsAcceptance(user)) {
    return null;
  }

  return <ComplianceModal />;
};

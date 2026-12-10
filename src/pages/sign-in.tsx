import {
  GetServerSidePropsContext,
  GetServerSidePropsResult,
  NextPage,
} from "next";
import { signIn } from "next-auth/react";
import { getServerSession } from "next-auth";
import { authOptions } from "./api/auth/[...nextauth]";
import React from "react";
import Header from "../components/Header";
import PageTitle from "../components/PageTitle";
import { trackEvent } from "../utils/mixpanel";
import { browserEnv } from "../utils/env/browser";
import { RETURN_PATH_PARAM, safeReturnPath } from "../utils/signInReturnPath";
import { withCampaignParams } from "../utils/campaignParams";

type SignInProps = {
  /**
   * Where NextAuth sends the visitor once sign-in succeeds: the validated
   * `?callbackUrl=` a page guard attached, or `/`. See `signInReturnPath.ts`.
   */
  callbackUrl: string;
};

// One direct session lookup, not a self-directed HTTP round trip to
// `/api/auth/session`. `getSession` from `next-auth/react` is the
// *client* helper and was being called here; `getServerSession` reads the cookie
// and queries directly, as `server/router/context.ts` already did.
//
// `callbackUrl` is validated here, once, on the server. An invalid or foreign
// one is dropped in favour of `/` rather than refused, so a tampered link
// still signs the student in. A visitor who is already signed in goes straight
// to it, which is what a shared link opened in a second tab should do.
//
// Both signed-in redirects carry the request's campaign tags (SCRUM-823), so a
// student who is already signed in when they scan a flyer is still attributed
// on the page they land on. They are added to the validated `callbackUrl`, not
// read from it: `safeReturnPath` decides where the visitor goes, and
// `withCampaignParams` only appends allow-listed tags to that path. A signed-out
// visitor renders here, and Mixpanel reads the tags from this page's own URL.
export async function getServerSideProps(
  context: GetServerSidePropsContext,
): Promise<GetServerSidePropsResult<SignInProps>> {
  const callbackUrl = safeReturnPath(context.query[RETURN_PATH_PARAM]) ?? "/";
  const session = await getServerSession(context.req, context.res, authOptions);

  if (session?.user) {
    if (session.user.isOnboarded) {
      return {
        redirect: {
          destination: withCampaignParams(callbackUrl, context.query),
          permanent: false,
        },
      };
    }
    return {
      redirect: {
        destination: withCampaignParams("/profile/setup", context.query),
        permanent: false,
      },
    };
  }

  return {
    props: { callbackUrl },
  };
}

const SignIn: NextPage<SignInProps> = ({ callbackUrl }) => {
  const handleOnNortheasternSignInClick = (
    e: React.MouseEvent<HTMLButtonElement>,
  ) => {
    e.preventDefault();
    trackEvent("Sign In Attempt", { provider: "Northeastern" });
    signIn("azure-ad", { callbackUrl });
  };

  const handleOnGoogleSignInClick = (
    e: React.MouseEvent<HTMLButtonElement>,
  ) => {
    e.preventDefault();
    trackEvent("Sign In Attempt", { provider: "Google" });
    signIn("google", { callbackUrl });
  };

  return (
    <>
      <PageTitle page="Sign In" />

      <div className="flex h-full items-center justify-center bg-gray-100">
        <div className="m-4 flex w-fit flex-col items-center justify-center space-y-4 rounded-2xl bg-white p-6 drop-shadow-lg">
          <Header signIn={true} />
          <button onClick={handleOnNortheasternSignInClick}>
            <div className="flex w-64 cursor-pointer items-center justify-center rounded bg-blue-500 px-4 py-3 text-center text-sm font-bold text-white shadow hover:bg-blue-700">
              Sign in with Northeastern!
            </div>
          </button>
          {/* Staging only, matching the provider list in [...nextauth].ts.
              Both now read the same validated value, so the button
              and the provider behind it cannot disagree. */}
          {browserEnv.NEXT_PUBLIC_ENV === "staging" && (
            <button onClick={handleOnGoogleSignInClick}>
              <div className="flex w-64 cursor-pointer items-center justify-center rounded bg-blue-500 px-4 py-3 text-center text-sm font-bold text-white shadow hover:bg-blue-700">
                Sign in via Google!
              </div>
            </button>
          )}
        </div>
      </div>
    </>
  );
};

export default SignIn;

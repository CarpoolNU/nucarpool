import NextAuth from "next-auth";
import { NextAuthOptions } from "next-auth";
import { prisma } from "../../../server/db/client";
import { serverEnv } from "../../../utils/env/server";
import AzureADProvider from "next-auth/providers/azure-ad";
import GoogleProvider from "next-auth/providers/google";
import { isSignInAllowed } from "../../../server/authSignIn";
import { createAuthAdapter } from "../../../server/authAdapter";
import {
  correctStoredDirectoryName,
  fromDirectoryOrder,
} from "../../../server/directoryName";

export const authOptions: NextAuthOptions = {
  callbacks: {
    /**
     * The only thing standing between the staging Google provider and any
     * Google account on the internet. There was no `signIn` callback here at
     * all, so no sign-in was ever refused on the basis of who was signing in —
     * see `authSignIn.ts` for the rule and why Azure AD is left untouched.
     *
     * Returning `false` sends NextAuth to its error page rather than throwing.
     */
    signIn({ user, account }) {
      return isSignInAllowed({
        provider: account?.provider,
        email: user.email,
        env: serverEnv.NEXT_PUBLIC_ENV,
      });
    },
    session({ session, user }) {
      if (session.user) {
        session.user.id = user.id;
        // A staff account's stored name may still be surname-first until its
        // owner next signs in and `events.signIn` corrects the row (SCRUM-870).
        session.user.name = fromDirectoryOrder(user.name);
        session.user.isOnboarded = user.isOnboarded;
        session.user.tutorialCompleted = user.tutorialCompleted;
        // A boolean rather than the timestamp: the client only asks whether
        // the Community introduction is still owed (SCRUM-862), and a `Date`
        // would arrive as a string anyway, since the session is plain JSON.
        session.user.communityIntroSeen = user.communityIntroSeenAt != null;
        session.user.permission = user.permission;
      }
      return session;
    },
  },
  events: {
    /**
     * NextAuth writes `User.name` only when it creates the user, so a staff
     * account created before SCRUM-870 keeps its surname-first directory name
     * until something rewrites it. This does, once, on its owner's next
     * sign-in — and writes nothing for a name already in reading order.
     * NextAuth catches and logs an event's error, so a failed write here
     * cannot block the sign-in.
     */
    async signIn({ user }) {
      await correctStoredDirectoryName(prisma, user);
    },
  },
  secret: serverEnv.NEXTAUTH_SECRET,
  logger: {
    // NextAuth passes provider payloads through `metadata`, which can carry
    // token material and the signing-in user's address. The code identifies
    // the fault on its own, so metadata stays out of production logs.
    error(code, metadata) {
      if (process.env.NODE_ENV === "production") {
        console.error(code);
      } else {
        console.error(code, metadata);
      }
    },
    warn(code) {
      console.warn(code);
    },
    debug(code, metadata) {
      if (process.env.NODE_ENV !== "production") {
        console.debug(code, metadata);
      }
    },
  },
  adapter: createAuthAdapter(prisma),

  // Google is a staging-only provider: production is Northeastern SSO only.
  // Read through the validated environment rather than `process.env` so an
  // unrecognised value cannot quietly fall through to the Azure-only branch —
  // or, worse, a stray "staging" in production silently open Google sign-in to
  // anyone with a Google account.
  providers:
    serverEnv.NEXT_PUBLIC_ENV === "staging"
      ? [
          GoogleProvider({
            clientId: serverEnv.GOOGLE_CLIENT_ID,
            clientSecret: serverEnv.GOOGLE_CLIENT_SECRET,
          }),
          AzureADProvider({
            clientId: serverEnv.AZURE_CLIENT_ID,
            clientSecret: serverEnv.AZURE_CLIENT_SECRET,
            tenantId: serverEnv.AZURE_TENANT_ID,
          }),
        ]
      : [
          AzureADProvider({
            clientId: serverEnv.AZURE_CLIENT_ID,
            clientSecret: serverEnv.AZURE_CLIENT_SECRET,
            tenantId: serverEnv.AZURE_TENANT_ID,
          }),
        ],
};

export default NextAuth(authOptions);

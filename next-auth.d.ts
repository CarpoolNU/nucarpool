import { DefaultSession } from "next-auth";
import { Permission } from "@prisma/client";

declare module "next-auth" {
  /**
   * Returned by `useSession`, `getSession` and received as a prop on the `SessionProvider` React Context
   */
  interface Session {
    user?: {
      id?: string;
      isOnboarded: boolean;
      tutorialCompleted: boolean;
      /**
       * Whether `User.communityIntroSeenAt` is set (SCRUM-862). The session
       * callback always sets it. It is optional only so the many hand-built
       * test sessions that predate it still typecheck, and a reader should
       * treat it as absent-means-false.
       */
      communityIntroSeen?: boolean;
      permission: Permission;
    } & DefaultSession["user"];
  }

  interface User extends DefaultUser {
    isOnboarded: boolean;
    tutorialCompleted: boolean;
    communityIntroSeenAt: Date | null;
    permission: Permission;
  }
}

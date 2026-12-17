import type {
  CommunityCategory,
  CommunityPost,
  CommunityProfile,
  PrismaClient,
  User,
} from "@prisma/client";
import { CURRENT_TERMS_VERSION } from "../../../utils/termsAcceptance";
import { parseHandle } from "../identity/domain/handle";

/**
 * Seed rows for Community's database suites (`*.db.test.ts`).
 *
 * **Every function takes the client as an argument.** It does not import
 * `integrationPrisma`, because `src/testing/integrationDatabase.ts` truncates
 * tables and must not be reachable from anything under `src/server/` except a
 * test file. A suite passes its own `integrationPrisma()` in, so this module
 * stays an ordinary import with no side effects.
 *
 * **Call these from `beforeEach` or the test body, never `beforeAll`.** The
 * harness truncates every table before every test, so a `beforeAll` row is gone
 * before the first test reads it.
 *
 * Uniqueness comes from a module-level counter rather than from randomness, so
 * a failing run seeds the same values when it is repeated. The counter is not
 * reset between tests and does not need to be: truncation empties the tables,
 * and a larger suffix is still unique.
 *
 * This file seeds `user`, which belongs to NUCarpool rather than to Community,
 * and imports NUCarpool's terms version to do so. Community's own code never
 * imports NUCarpool; this does only because a database suite runs against
 * NUCarpool's real tables. It is test-only setup, and the services still see
 * NUCarpool through `CommunityHostPort` alone.
 */

let sequence = 0;
const next = (): number => {
  sequence += 1;
  return sequence;
};

/**
 * A NUCarpool user who may take part in Community.
 *
 * Eligible by default under `NucarpoolHostAdapter`'s rules: onboarded, and
 * holding the current terms version, so the default passes the terms check
 * whether or not re-acceptance on a terms update is switched on. Pass
 * `overrides` to seed an ineligible user.
 */
export const seedUser = async (
  prisma: PrismaClient,
  overrides: Partial<
    Pick<
      User,
      | "name"
      | "preferredName"
      | "email"
      | "permission"
      | "isOnboarded"
      | "licenseSigned"
      | "licenseVersion"
    >
  > = {},
): Promise<User> => {
  const n = next();
  return prisma.user.create({
    data: {
      name: `Community User ${n}`,
      email: `community-user-${n}@northeastern.edu`,
      isOnboarded: true,
      licenseSigned: true,
      licenseSignedAt: new Date("2026-01-15T12:00:00.000Z"),
      licenseVersion: CURRENT_TERMS_VERSION,
      ...overrides,
    },
  });
};

/**
 * A Community profile for an existing user.
 *
 * The handle goes through `parseHandle`, the same function the claim path
 * uses, so a fixture cannot store a display form and a normalized form that
 * disagree. An invalid or reserved handle throws here, as it would for a user.
 */
export const seedProfile = async (
  prisma: PrismaClient,
  { userId, handle }: { userId: string; handle?: string },
): Promise<CommunityProfile> => {
  const { display, normalized } = parseHandle(handle ?? `member_${next()}`);
  return prisma.communityProfile.create({
    data: {
      userId,
      handle: display,
      handleNormalized: normalized,
    },
  });
};

/** A user and their profile: what Community calls a member. */
export const seedMember = async (
  prisma: PrismaClient,
  { handle }: { handle?: string } = {},
): Promise<{ user: User; profile: CommunityProfile }> => {
  const user = await seedUser(prisma);
  const profile = await seedProfile(prisma, { userId: user.id, handle });
  return { user, profile };
};

/** An active category. Pass `isActive: false` for a retired one. */
export const seedCategory = async (
  prisma: PrismaClient,
  overrides: Partial<
    Pick<
      CommunityCategory,
      "slug" | "name" | "description" | "sortOrder" | "isActive"
    >
  > = {},
): Promise<CommunityCategory> => {
  const n = next();
  return prisma.communityCategory.create({
    data: {
      slug: `category-${n}`,
      name: `Category ${n}`,
      sortOrder: n,
      ...overrides,
    },
  });
};

/**
 * A visible post by `authorId` in `categoryId`.
 *
 * Both ids are required: a post's author and category are the rows a suite
 * most often asserts against, so the caller seeds them and keeps the
 * references. `dateCreated` is overridable because feed ordering is keyed on
 * it, and two posts seeded in one millisecond would otherwise tie.
 */
export const seedPost = async (
  prisma: PrismaClient,
  {
    authorId,
    categoryId,
    ...overrides
  }: { authorId: string; categoryId: string } & Partial<
    Pick<
      CommunityPost,
      | "title"
      | "content"
      | "voteCount"
      | "commentCount"
      | "hiddenAt"
      | "deletedAt"
      | "editedAt"
      | "dateCreated"
    >
  >,
): Promise<CommunityPost> => {
  const n = next();
  return prisma.communityPost.create({
    data: {
      authorId,
      categoryId,
      title: `Post ${n}`,
      content: `Body of post ${n}.`,
      ...overrides,
    },
  });
};

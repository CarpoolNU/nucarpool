import type { CommunityProfile, User } from "@prisma/client";
import { integrationPrisma } from "../../../testing/integrationDatabase";
import { communityServicesFor } from "../../communityHost";
import type { Member } from "../actor";
import { seedCategory, seedMember, seedPost } from "../testing/dbFixtures";

/**
 * A search term's wildcards, against a real MySQL (SCRUM-809).
 *
 * **Why the fakes cannot answer this.** `escapeLikeWildcards` exists because
 * Prisma's `contains` compiles to `LIKE CONCAT('%', ?, '%')` and leaves `%`,
 * `_` and `\` meaning what `LIKE` makes them mean inside the bound value.
 * Whether the escaped term then matches itself literally is a question about
 * MySQL's `LIKE` and its default escape character. `search.test.ts` asks it of
 * `FakePostRepository`, which matches with JavaScript string methods and has
 * no wildcards to escape, so it passes whether the escaping is right or not.
 *
 * Each case seeds the post the term should find **and** the post an
 * unescaped term would also find, and asserts only the first comes back. So
 * an escape that stopped working fails here by returning too much, which is
 * the failure that matters: a wildcard that silently widens a search.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`.
 */

const prisma = integrationPrisma();

const memberActor = (user: User, profile: CommunityProfile): Member => ({
  kind: "member",
  userId: user.id,
  profile: { id: profile.id, handle: profile.handle },
});

/** Seeds one post per title and returns the titles a search finds. */
const searchTitles = async (
  titles: string[],
  search: string,
): Promise<string[]> => {
  const { user, profile } = await seedMember(prisma);
  const category = await seedCategory(prisma);
  for (const title of titles) {
    await seedPost(prisma, {
      authorId: user.id,
      categoryId: category.id,
      title,
      content: "No wildcards in here.",
    });
  }

  const { posts } = await communityServicesFor(prisma, true).posts.list(
    memberActor(user, profile),
    { search },
  );
  return posts.map((post) => post.title).sort();
};

describe("a search term holding a LIKE wildcard", () => {
  it("matches a percent sign literally, not as any run of characters", async () => {
    await expect(
      searchTitles(["Deck rates went up 50% this fall", "500 spaces"], "50%"),
    ).resolves.toEqual(["Deck rates went up 50% this fall"]);
  });

  it("matches a lone percent sign only where one is written", async () => {
    await expect(
      searchTitles(["Half off: 50% for co-ops", "Rides to Kendall"], "%"),
    ).resolves.toEqual(["Half off: 50% for co-ops"]);
  });

  it("matches an underscore literally, not as any single character", async () => {
    await expect(
      searchTitles(["Lot_B is closed", "LotXB is closed"], "Lot_B"),
    ).resolves.toEqual(["Lot_B is closed"]);
  });

  it("matches a backslash literally, without it escaping the character after it", async () => {
    // Unescaped, `\%` would be MySQL's literal percent, matching the second
    // title instead of the first.
    await expect(
      searchTitles(["Path is C:\\%temp%", "Up 5% since spring"], "\\%"),
    ).resolves.toEqual(["Path is C:\\%temp%"]);
  });
});

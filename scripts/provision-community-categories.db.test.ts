import { COMMUNITY_CATEGORIES } from "../prisma/communityCategories";
import { integrationPrisma } from "../src/testing/integrationDatabase";
import {
  seedCategory,
  seedMember,
  seedPost,
} from "../src/server/community/testing/dbFixtures";
import {
  hasWork,
  prismaCategoryStore,
  provisionCategories,
} from "./provision-community-categories";

/**
 * The category provisioning script against real MySQL (SCRUM-750).
 *
 * The unit suite drives the run against an in-memory table. Only MySQL can
 * show what the two writes mean: that the raw compare-and-swap reports one
 * affected row exactly when the row still held what the plan read, and that
 * a duplicate insert lands on the unique index as P2002 rather than as some
 * other error. Above all, it shows that two `--apply` runs leave the table
 * exactly as one does.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`. Every table is
 * truncated before each test, so each starts with no categories.
 */

const prisma = integrationPrisma();
const silent = () => {};

const readAll = () =>
  prisma.communityCategory.findMany({ orderBy: { slug: "asc" } });

describe("provisioning against MySQL", () => {
  it("is idempotent across two --apply runs", async () => {
    const store = prismaCategoryStore(prisma);

    const first = await provisionCategories(
      store,
      COMMUNITY_CATEGORIES,
      { apply: true },
      silent,
    );
    const afterFirst = await readAll();

    const second = await provisionCategories(
      store,
      COMMUNITY_CATEGORIES,
      { apply: true },
      silent,
    );
    const afterSecond = await readAll();

    expect(first.created).toHaveLength(COMMUNITY_CATEGORIES.length);
    expect(first.afterwards && hasWork(first.afterwards)).toBe(false);
    expect(hasWork(second.plan)).toBe(false);
    expect(second.created).toEqual([]);
    expect(second.updated).toEqual([]);
    // Same rows, same ids: the second run did not delete and re-create.
    expect(afterSecond).toEqual(afterFirst);
    expect(
      afterFirst.map(({ slug, name, description, sortOrder, isActive }) => ({
        slug,
        name,
        description,
        sortOrder,
        isActive,
      })),
    ).toEqual(
      [...COMMUNITY_CATEGORIES].sort((a, b) => a.slug.localeCompare(b.slug)),
    );
  });

  it("dry run writes nothing", async () => {
    await provisionCategories(
      prismaCategoryStore(prisma),
      COMMUNITY_CATEGORIES,
      { apply: false },
      silent,
    );
    expect(await prisma.communityCategory.count()).toBe(0);
  });

  it("brings a drifted row back to the list without changing its id or its posts", async () => {
    const [commuting] = COMMUNITY_CATEGORIES;
    const drifted = await seedCategory(prisma, {
      slug: commuting.slug,
      name: "Old name",
      description: "Old description",
      sortOrder: 999,
      isActive: false,
    });
    const { user } = await seedMember(prisma);
    const post = await seedPost(prisma, {
      authorId: user.id,
      categoryId: drifted.id,
    });

    const result = await provisionCategories(
      prismaCategoryStore(prisma),
      [commuting],
      { apply: true },
      silent,
    );

    expect(result.updated).toEqual([commuting.slug]);
    const row = await prisma.communityCategory.findUniqueOrThrow({
      where: { slug: commuting.slug },
    });
    expect(row).toEqual({ id: drifted.id, ...commuting });
    expect(
      await prisma.communityPost.findUniqueOrThrow({ where: { id: post.id } }),
    ).toEqual(post);
  });

  it("leaves a row the list does not name exactly as it was", async () => {
    const legacy = await seedCategory(prisma, {
      slug: "legacy",
      isActive: true,
    });

    await provisionCategories(
      prismaCategoryStore(prisma),
      COMMUNITY_CATEGORIES,
      { apply: true },
      silent,
    );

    expect(
      await prisma.communityCategory.findUniqueOrThrow({
        where: { id: legacy.id },
      }),
    ).toEqual(legacy);
  });
});

describe("the two writes", () => {
  it("replace refuses a row that no longer holds what the plan read", async () => {
    const [commuting] = COMMUNITY_CATEGORIES;
    const before = await seedCategory(prisma, {
      slug: commuting.slug,
      name: "Planned over",
    });
    // Changed between the plan and the write.
    await prisma.communityCategory.update({
      where: { id: before.id },
      data: { description: "edited meanwhile" },
    });

    const store = prismaCategoryStore(prisma);
    expect(await store.replace(before, commuting)).toBe(false);
    expect(
      (
        await prisma.communityCategory.findUniqueOrThrow({
          where: { id: before.id },
        })
      ).description,
    ).toBe("edited meanwhile");
  });

  it("replace writes a row that still holds what the plan read, booleans included", async () => {
    const [commuting] = COMMUNITY_CATEGORIES;
    const before = await seedCategory(prisma, {
      slug: commuting.slug,
      isActive: true,
    });

    const store = prismaCategoryStore(prisma);
    expect(await store.replace(before, { ...commuting, isActive: false })).toBe(
      true,
    );
    expect(
      await prisma.communityCategory.findUniqueOrThrow({
        where: { id: before.id },
      }),
    ).toEqual({ id: before.id, ...commuting, isActive: false });
  });

  it("insert reports an existing slug as false instead of throwing", async () => {
    const [commuting] = COMMUNITY_CATEGORIES;
    await seedCategory(prisma, { slug: commuting.slug });

    expect(await prismaCategoryStore(prisma).insert(commuting)).toBe(false);
    expect(await prisma.communityCategory.count()).toBe(1);
  });
});

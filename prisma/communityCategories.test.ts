import { readFileSync } from "fs";
import { join } from "path";
import {
  checkCategoryList,
  COMMUNITY_CATEGORIES,
  COMMUNITY_CATEGORY_LIMITS,
  type CommunityCategoryEntry,
} from "./communityCategories";

/**
 * The Community category list (SCRUM-750).
 *
 * The list is written into staging and `main` by
 * `scripts/provision-community-categories.ts`, so a mistake in it is a
 * mistake in deployed data. The script refuses a list `checkCategoryList`
 * rejects. This file proves the checker rejects what it should, and that the
 * committed list passes.
 */

const entry = (
  overrides: Partial<CommunityCategoryEntry> = {},
): CommunityCategoryEntry => ({
  slug: "parking",
  name: "Parking",
  description: "",
  sortOrder: 10,
  isActive: true,
  ...overrides,
});

describe("the committed list", () => {
  it("passes its own checks", () => {
    expect(checkCategoryList(COMMUNITY_CATEGORIES)).toEqual([]);
  });

  it("offers at least one active category, or the composer has nothing to post into", () => {
    expect(COMMUNITY_CATEGORIES.some((c) => c.isActive)).toBe(true);
  });

  /**
   * The widths are copied from `schema.prisma` rather than imported, since
   * Prisma exposes no column widths at runtime. This reads them back out of
   * the schema, so a migration that narrows a column cannot leave the check
   * vouching for values that no longer fit.
   */
  it("checks against the widths schema.prisma declares", () => {
    const schema = readFileSync(join(__dirname, "schema.prisma"), "utf8");
    const model = schema.match(/model CommunityCategory \{([\s\S]*?)\n\}/);
    expect(model).not.toBeNull();
    const width = (column: string) =>
      Number(
        model![1].match(
          new RegExp(`\\n\\s*${column}\\s.*@db\\.VarChar\\((\\d+)\\)`),
        )?.[1],
      );

    expect(width("slug")).toBe(COMMUNITY_CATEGORY_LIMITS.slug);
    expect(width("name")).toBe(COMMUNITY_CATEGORY_LIMITS.name);
    expect(width("description")).toBe(COMMUNITY_CATEGORY_LIMITS.description);
  });
});

describe("checkCategoryList", () => {
  it("rejects a duplicated slug", () => {
    expect(checkCategoryList([entry(), entry()])).toEqual([
      expect.stringMatching(/slug appears more than once/),
    ]);
  });

  it.each([
    "Parking",
    "park ing",
    "-parking",
    "parking-",
    "park--ing",
    "",
    "parkíng",
  ])("rejects the slug %j", (slug) => {
    expect(checkCategoryList([entry({ slug })])).toContainEqual(
      expect.stringMatching(/lower-case words/),
    );
  });

  it("rejects values wider than their column, counting characters rather than UTF-16 units", () => {
    expect(
      checkCategoryList([
        entry({ name: "x".repeat(COMMUNITY_CATEGORY_LIMITS.name + 1) }),
      ]),
    ).toEqual([expect.stringMatching(/name is 49 characters/)]);

    // 48 emoji are 96 UTF-16 units and 48 characters, which fits.
    expect(
      checkCategoryList([
        entry({ name: "🚗".repeat(COMMUNITY_CATEGORY_LIMITS.name) }),
      ]),
    ).toEqual([]);
  });

  it("rejects a blank name", () => {
    expect(checkCategoryList([entry({ name: "   " })])).toEqual([
      expect.stringMatching(/name is blank/),
    ]);
  });

  it.each([1.5, Number.NaN, 2 ** 31])(
    "rejects the sortOrder %p",
    (sortOrder) => {
      expect(checkCategoryList([entry({ sortOrder })])).toEqual([
        expect.stringMatching(/sortOrder/),
      ]);
    },
  );
});

/**
 * The Community category list: the one place it is written down.
 *
 * `CommunityCategory` is a table rather than an enum so that adding a category
 * is a data change, not a migration plus a Deploy Request. The price is that
 * the rows have to be put into every database separately, because a Deploy
 * Request carries schema and never rows. Two things read this list to do it:
 *
 *   - `prisma/seed.ts`, which inserts it into a freshly wiped local database;
 *   - `scripts/provision-community-categories.ts`, which reconciles a deployed
 *     database (staging, `main`) against it, dry-run by default.
 *
 * Neither keeps a copy, so the two cannot drift (SCRUM-750).
 *
 * **Editing this list changes nothing by itself.** A deployed database moves
 * only when someone runs the provisioning script with `--apply` against it, and
 * that is a human-approved step. The rules the script follows:
 *
 *   - **Rows are matched by `slug`.** A slug is the category's identity: the
 *     API takes it (`community.posts.list`, `community.posts.create`) and a URL
 *     filter carries it. Never rename a slug in place. The script would create
 *     a second category under the new slug and leave the old row, with every
 *     post in it, exactly where it was.
 *   - **To retire a category, keep its entry and set `isActive: false`.**
 *     Retiring stops new posts, while existing posts stay readable and keep
 *     their label (SCRUM-690).
 *   - **Deleting an entry from this list does nothing to any database.** A row
 *     the list does not name is reported as unmanaged and left alone, because
 *     posts reference categories by id and the script never deletes.
 *   - `name`, `description`, `sortOrder` and `isActive` are overwritten to
 *     match this list on every `--apply`. A hand edit to one of those columns
 *     in a deployed database is undone by the next run. That is intended,
 *     since this list is the authority.
 *
 * `sortOrder` steps by ten so a category can be slotted between two others
 * without renumbering the rest.
 *
 * **Who owns this list** is recorded on SCRUM-750 rather than here, so a
 * change of owner does not need a commit. Spec §17.5 records the gap this
 * closes: categories have no admin UI, so changing them is an engineer
 * running a script.
 */

/** One category as this list states it. Every column the script manages. */
export type CommunityCategoryEntry = {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly sortOrder: number;
  readonly isActive: boolean;
};

/**
 * Column widths from `schema.prisma`'s `CommunityCategory`.
 *
 * MySQL in strict mode refuses an over-long value, but whether a given server
 * is strict is a fact about that server's configuration, not something this
 * repository controls. So the list is checked against the widths before
 * anything is written. `slug` is also the `max(32)` on the router's
 * `categorySlug` input.
 */
export const COMMUNITY_CATEGORY_LIMITS = {
  slug: 32,
  name: 48,
  description: 191,
} as const;

/**
 * Lower-case words joined by single hyphens, the shape every existing slug
 * has. A slug travels in URLs, so case and whitespace variants are not
 * allowed: under MySQL's case-insensitive collation `Parking` and `parking`
 * would collide on the unique index anyway.
 */
export const COMMUNITY_CATEGORY_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const COMMUNITY_CATEGORIES: readonly CommunityCategoryEntry[] = [
  {
    slug: "commuting",
    name: "Commuting",
    description:
      "Routes, timing, traffic, and what the drive is actually like.",
    sortOrder: 10,
    isActive: true,
  },
  {
    slug: "co-op",
    name: "Co-op",
    description: "Co-op search, offers, and surviving the first few weeks.",
    sortOrder: 20,
    isActive: true,
  },
  {
    slug: "gas-prices",
    name: "Gas prices",
    description: "Where fuel is cheap this week, and where it is not.",
    sortOrder: 30,
    isActive: true,
  },
  {
    slug: "parking",
    name: "Parking",
    description: "Garages, permits, street rules, and the ones to avoid.",
    sortOrder: 40,
    isActive: true,
  },
  {
    slug: "general",
    name: "General",
    description: "Everything else worth asking other commuters.",
    sortOrder: 50,
    isActive: true,
  },
];

/**
 * Everything wrong with a category list, as a list of problems.
 *
 * Pure, and run before any database is read, so a bad edit to the list is
 * refused in the dry run rather than discovered halfway through an `--apply`.
 * The checks are those the database would otherwise make by failing a write,
 * plus two it cannot: a blank name, and a sort order that is not a whole
 * number.
 */
export const checkCategoryList = (
  entries: readonly CommunityCategoryEntry[],
): string[] => {
  const problems: string[] = [];
  const seen = new Set<string>();

  for (const [index, entry] of entries.entries()) {
    const label = `entry ${index} (${JSON.stringify(entry.slug)})`;

    if (!COMMUNITY_CATEGORY_SLUG.test(entry.slug)) {
      problems.push(
        `${label}: slug must be lower-case words joined by single hyphens`,
      );
    }
    if (seen.has(entry.slug)) {
      problems.push(`${label}: slug appears more than once`);
    }
    seen.add(entry.slug);

    for (const column of ["slug", "name", "description"] as const) {
      const limit = COMMUNITY_CATEGORY_LIMITS[column];
      // Code points, not `.length`: a `VARCHAR(n)` counts characters, and
      // `.length` counts UTF-16 units, so an emoji would read as two.
      const characters = [...entry[column]].length;
      if (characters > limit) {
        problems.push(
          `${label}: ${column} is ${characters} characters, the column holds ${limit}`,
        );
      }
    }

    if (entry.name.trim() === "") {
      problems.push(`${label}: name is blank`);
    }
    // `sort_order` is a signed 32-bit `INT`.
    if (
      !Number.isInteger(entry.sortOrder) ||
      entry.sortOrder < -(2 ** 31) ||
      entry.sortOrder > 2 ** 31 - 1
    ) {
      problems.push(`${label}: sortOrder must be a whole number that fits INT`);
    }
  }

  return problems;
};

import { Permission, Prisma, Role, Status } from "@prisma/client";
import { coopIsLiveSql } from "../db/coopLiveness";

/**
 * The populations every analytics reader counts, defined once (SCRUM-824).
 *
 * The admin dashboard, the pre-campaign baseline script and any later
 * reporting job all count "users", "carpools" and "searches". Before this
 * module the one non-trivial definition among them, the mixed-role group, was
 * private to the admin router, so a second reader had to re-derive it and
 * could quietly disagree with the dashboard. Everything here is a Prisma
 * `where` input, a parameterised SQL fragment or a pure function: **nothing in
 * this file reads or writes a database by itself**, and a static test fails
 * if a write method or a write statement ever appears in it.
 *
 * **Two tables are deliberately absent**, and must stay so. SCRUM-636 decided
 * that admins may read the past-pairing record only where they already read
 * reports, and the message-contact record falls under the same rule
 * (`src/server/db/README.md`, "Retention and visibility"). An aggregate is
 * still a read, so no definition here touches either table, not even to count
 * its rows. The static test enforces that by name.
 *
 * Bump {@link DEFINITIONS_VERSION} whenever the *meaning* of anything here
 * changes, so two captures taken under different definitions are never
 * compared as if they measured the same thing.
 */

/**
 * The version of the definitions below, recorded in every baseline capture.
 *
 * An integer, incremented on any change that could move a number: a
 * population narrowing, a bucket edge moving, a predicate gaining a term.
 * A comment or a rename that leaves every count identical does not bump it.
 */
export const DEFINITIONS_VERSION = 1;

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

/**
 * The email-user population: a `user` row with an email address.
 *
 * This is the dashboard's population, spelled `email: { not: null }` at every
 * user read in `router/user/admin.ts`. A row without one is not a person who
 * can sign in — NextAuth's Azure AD provider always supplies an address — so
 * it is left out of every count rather than reported as a user who never
 * onboarded.
 */
export const EMAIL_USER: Prisma.UserWhereInput = { email: { not: null } };

/** The one permission whose holders are counted as users of the product. */
export const COUNTED_PERMISSION = Permission.USER;

/**
 * Staff: the permissions excluded from every analytics count.
 *
 * ADMIN and MANAGER accounts are the team, not the audience. They sign in
 * to moderate and test, which would read as engagement, and a flyer campaign
 * measured with them in it would partly measure the team's own activity.
 * They are excluded rather than subtracted afterwards, and the number
 * excluded is reported beside the counts so the exclusion is visible rather
 * than silent.
 */
export const STAFF_PERMISSIONS: readonly Permission[] = [
  Permission.ADMIN,
  Permission.MANAGER,
];

/**
 * A counted user: in the email-user population and holding
 * {@link COUNTED_PERMISSION}. Every user-based count in the baseline is over
 * this population unless it says otherwise.
 *
 * Written as an equality on `USER` rather than a `notIn` over
 * {@link STAFF_PERMISSIONS}, so a fourth permission added later is excluded
 * until someone decides it should be counted, instead of being counted until
 * someone notices.
 */
export const COUNTED_USER: Prisma.UserWhereInput = {
  ...EMAIL_USER,
  permission: COUNTED_PERMISSION,
};

/** The email users the staff exclusion removed, for reporting that number. */
export const STAFF_USER: Prisma.UserWhereInput = {
  ...EMAIL_USER,
  permission: { not: COUNTED_PERMISSION },
};

/**
 * {@link COUNTED_USER} as a raw-SQL fragment over a `user` table aliased
 * `alias`.
 *
 * `alias` is interpolated with `Prisma.raw`, because an identifier cannot be a
 * bound parameter, so **it must be a literal from this repository's source**,
 * never derived from input — the same contract as `coopIsLiveSql`. The
 * permission value itself is bound.
 */
export const countedUserSql = (alias: string): Prisma.Sql => {
  const user = Prisma.raw(alias);
  return Prisma.sql`(${user}.email IS NOT NULL AND ${user}.permission = ${COUNTED_PERMISSION})`;
};

/**
 * An onboarded user: a counted user who finished onboarding.
 *
 * `isOnboarded` is the flag `user.edit` writes when the onboarding form is
 * saved, and the one the candidate query requires, so it is the closest stored
 * fact to "became a member" rather than "signed in once".
 */
export const ONBOARDED_USER: Prisma.UserWhereInput = {
  ...COUNTED_USER,
  isOnboarded: true,
};

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------

/**
 * "Profile created": a counted user's `carpool_search`, dated by its
 * `date_created` (SCRUM-829).
 *
 * The onboarding form's first save is what creates the row, so its creation
 * date is the closest stored fact to "this person filled in a profile". Three
 * limits, which the export states beside the number:
 *
 * - **Complete today, but only by circumstance.** No code path removes a
 *   `carpool_search` row; one would go only with its user, by cascade, and
 *   nothing removes a user. So the export labels this a historical series,
 *   and that label must change if account deletion is ever built.
 * - **One row per user** (a unique index on `userId`), so this counts people
 *   who created a profile, not saves. Editing a profile never moves the date.
 * - **The table is younger than the product.** `carpool_search` arrived in
 *   November 2025 (`20251114072826_add_carpool_search_table`). A profile that
 *   existed before then carries the date its row was written into the new
 *   table, not the date it was first saved. Series that reach back past that
 *   migration must not be read as growth.
 */
export const COUNTED_PROFILE: Prisma.CarpoolSearchWhereInput = {
  user: COUNTED_USER,
};

// ---------------------------------------------------------------------------
// Searches
// ---------------------------------------------------------------------------

/**
 * "Search on": a counted user's `carpool_search` with `status = ACTIVE`.
 * Counted by role.
 *
 * `status` is set by the user and never by the calendar, so this means
 * "nobody has switched it off", not "this co-op is running" — that second,
 * narrower question is {@link liveSearchSql}. VIEWERs are reported too, as
 * their own role: they are not supply or demand, but a VIEWER who switched
 * their search on is a signal a campaign could move.
 */
export const SEARCH_ON: Prisma.CarpoolSearchWhereInput = {
  status: Status.ACTIVE,
  user: COUNTED_USER,
};

/**
 * "Live search": search on **and** the co-op is live by `coopIsLiveSql`, the
 * predicate the match pool and the dashboard's supply chart already share
 * (`src/server/db/coopLiveness.ts`). An ended co-op with its search left on is
 * search-on but not live.
 *
 * A fragment over a `carpool_search` table aliased `searchAlias`, which must
 * be a literal for the reason `countedUserSql` gives; the caller joins the
 * user and applies {@link countedUserSql} itself. Raw SQL rather than `coopIsLiveFilter` so the liveness rule is the
 * very fragment the supply chart runs, not its Prisma twin — the two are
 * proven equivalent by `coopHasNotEnded.db.test.ts`, but sharing the text is
 * stronger than sharing a proof.
 */
export const liveSearchSql = (searchAlias: string, now: Date): Prisma.Sql => {
  const search = Prisma.raw(searchAlias);
  return Prisma.sql`(${search}.status = ${Status.ACTIVE} AND ${coopIsLiveSql(searchAlias, now)})`;
};

// ---------------------------------------------------------------------------
// Carpools
// ---------------------------------------------------------------------------

/**
 * A "carpool" for dashboard purposes: a group with at least one driver and at
 * least one rider. Every such group necessarily has two or more members, which
 * is why `groupCount` can be a plain `count` rather than a filter over rows.
 */
export const MIXED_ROLE_GROUP: Prisma.CarpoolGroupWhereInput = {
  AND: [
    { carpoolSearches: { some: { role: Role.DRIVER } } },
    { carpoolSearches: { some: { role: Role.RIDER } } },
  ],
};

/**
 * {@link MIXED_ROLE_GROUP} with the staff exclusion applied to the members
 * that make it one: at least one DRIVER and at least one RIDER who are
 * counted users.
 *
 * The dashboard keeps {@link MIXED_ROLE_GROUP} unchanged. This is a separate
 * constant rather than an edit to that one so that no dashboard number moves;
 * with no staff account in any group the two select exactly the same rows.
 *
 * A driverless group is not a carpool under either: it is the stranded shape
 * `scripts/check-driverless-groups.ts` reports, not a pairing that formed.
 */
export const COUNTED_MIXED_ROLE_GROUP: Prisma.CarpoolGroupWhereInput = {
  AND: [
    { carpoolSearches: { some: { role: Role.DRIVER, user: COUNTED_USER } } },
    { carpoolSearches: { some: { role: Role.RIDER, user: COUNTED_USER } } },
  ],
};

/**
 * "In a carpool": a counted user whose `carpool_search.carpoolId` points at a
 * {@link COUNTED_MIXED_ROLE_GROUP}. Counted by role.
 *
 * One search per user is enforced by a unique index on `userId`, so counting
 * searches counts distinct users.
 */
export const IN_A_CARPOOL: Prisma.CarpoolSearchWhereInput = {
  user: COUNTED_USER,
  carpool: { is: COUNTED_MIXED_ROLE_GROUP },
};

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/**
 * A counted request: a `request` row whose two ends are different counted
 * users, over a `request` alias and the two `user` aliases joined to its ends. A fragment, because "different" compares two
 * columns of the same row, which Prisma 4's `where` cannot express.
 *
 * A self-request is not demand — two exist in production, a product of an
 * old bug, and `scripts/check-self-requests.ts` reports them — and a request
 * to or from staff is the team testing.
 *
 * **Only surviving rows can be counted.** `requests.delete` removes a request
 * on decline or withdrawal, and a parting erases the group, so any series
 * built from `request.dateCreated` is a lower bound on what was sent on that
 * day, and it can fall for a past day between two captures.
 */
export const countedRequestSql = (
  requestAlias: string,
  fromAlias: string,
  toAlias: string,
): Prisma.Sql => {
  const request = Prisma.raw(requestAlias);
  return Prisma.sql`(${request}.fromUserId <> ${request}.toUserId AND ${countedUserSql(fromAlias)} AND ${countedUserSql(toAlias)})`;
};

/**
 * Every counted request, as a `FROM … WHERE …` over a `request` aliased `r`,
 * so a reader can select a date per row or a single `COUNT(*)` and the
 * population is spelled once. The caller may append `AND r.<column> …`.
 */
export const COUNTED_REQUESTS_FROM_SQL: Prisma.Sql = Prisma.sql`
  FROM request r
  INNER JOIN user f ON f.id = r.fromUserId
  INNER JOIN user t ON t.id = r.toUserId
  WHERE ${countedRequestSql("r", "f", "t")}`;

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

/**
 * The fewest distinct senders that make a conversation two-way.
 *
 * One sender is a request nobody answered, however many messages it holds.
 * Two is a reply. Counted over the conversations of counted requests
 * ({@link countedRequestSql}) and over messages from counted users only, so
 * neither a self-request's thread nor a staff account replying to a test
 * request makes a conversation two-way.
 */
export const TWO_WAY_MIN_DISTINCT_SENDERS = 2;

/**
 * The join condition for a conversation that still belongs to a surviving
 * request, over the two aliases given: `conversation.requestId` is the authoritative
 * side of that link (`src/server/db/README.md`, "Conversation ownership").
 *
 * Joining on it keeps production's 620 retained orphan conversations out of
 * the count. They are unreachable by both links, nothing creates new ones, and
 * counting them would add a constant that describes no current conversation.
 */
export const conversationHasRequestSql = (
  conversationAlias: string,
  requestAlias: string,
): Prisma.Sql =>
  Prisma.sql`${Prisma.raw(requestAlias)}.id = ${Prisma.raw(conversationAlias)}.requestId`;

/**
 * A counted message: one sent by a counted user, in the conversation of a
 * surviving counted request. A `FROM … WHERE …` over a `message` aliased `m`.
 *
 * This is the population both the two-way conversation count and the
 * "messages sent" series read (SCRUM-829), so a thread the first counts as
 * two-way is made of exactly the messages the second counts. The joins keep
 * out a self-request's thread, a staff test thread, a staff account's reply
 * and the retained orphan conversations ({@link conversationHasRequestSql}).
 *
 * **Surviving rows only.** `requests.delete` takes the conversation and every
 * message with it, on decline and on withdrawal, so a day's count is a lower
 * bound on what was sent that day and can fall in a later export. The opening
 * message `requests.create` writes is counted: it is a message the sender
 * wrote.
 *
 * The only column a reader may take from `m` is `m.dateCreated`, or a
 * `COUNT`. No sender, conversation or body leaves the query.
 *
 * **`STRAIGHT_JOIN`, deliberately** (SCRUM-829). It is an inner join with the
 * same rows; it only fixes the order. Left to itself MySQL drives from the
 * users through requests and conversations, then makes one secondary-index
 * lookup into `message` per conversation to fetch `dateCreated` and `userId`
 * - a random read each, and the whole cost of the query. Measured on
 * 600,000 synthetic messages, that plan took 4.7 s; scanning `message` once
 * in order and joining outward by primary key took 2.5 s, and the date
 * filter then applies before any join rather than after. No index can fix
 * the first plan without a migration, so the join order is the lever.
 * Results are identical, which `campaign.db.test.ts` and the baseline's
 * database suite both check.
 */
export const COUNTED_MESSAGES_FROM_SQL: Prisma.Sql = Prisma.sql`
  FROM message m
  STRAIGHT_JOIN user u ON u.id = m.userId
  STRAIGHT_JOIN conversation c ON c.id = m.conversationId
  STRAIGHT_JOIN request r ON ${conversationHasRequestSql("c", "r")}
  STRAIGHT_JOIN user rf ON rf.id = r.fromUserId
  STRAIGHT_JOIN user rt ON rt.id = r.toUserId
  WHERE ${countedUserSql("u")}
    AND ${countedRequestSql("r", "rf", "rt")}`;

// ---------------------------------------------------------------------------
// Last seen
// ---------------------------------------------------------------------------

/**
 * The lifetime NextAuth gives a database session, in seconds.
 *
 * `authOptions` in `src/pages/api/auth/[...nextauth].ts` sets no `session`
 * block, so NextAuth's default applies: `maxAge` of 30 days (and `updateAge`
 * of 24 hours), read from next-auth's `core/init.js` for SCRUM-601. **This is
 * a copy of that default, not a reading of the config.** If `authOptions` ever
 * sets `session.maxAge`, every inferred last-seen time shifts by the
 * difference. The design record asks for one exported constant that both
 * `authOptions` and this module import; wiring `authOptions` to it is a
 * separate, sign-in-touching change, not made here.
 */
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/** NextAuth's default `updateAge`: how stale a "last seen" can be. */
export const SESSION_UPDATE_AGE_SECONDS = 24 * 60 * 60;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The last-seen buckets, by age of a user's last authenticated request
 * (`docs/design/admin-activity-definition.md`, SCRUM-601).
 *
 * Each is `[fromDays, toDays)`: the lower edge inclusive, the upper
 * exclusive, so an age of exactly one day is in `days1To7`. Edges are fuzzy
 * by up to `updateAge` because NextAuth refreshes `expires` at most once a
 * day; a count at an edge is approximate, and the baseline says so.
 */
export const LAST_SEEN_BUCKETS = [
  { key: "under1Day", fromDays: 0, toDays: 1 },
  { key: "days1To7", fromDays: 1, toDays: 7 },
  { key: "days7To14", fromDays: 7, toDays: 14 },
  { key: "days14To30", fromDays: 14, toDays: 30 },
] as const;

export type LastSeenBucketKey = (typeof LAST_SEEN_BUCKETS)[number]["key"];

/**
 * Where a user with sessions falls when no bucket above holds them.
 *
 * `lapsed`: every session has expired, so the last refresh was at least
 * `maxAge` ago. The design record warns that anything past 30 days is
 * unverified — NextAuth deletes an expired row only when its token is
 * presented — so this is "at least 30 days", never a measured age.
 *
 * `beyondMaxAge`: the newest session expires more than `maxAge` from now,
 * which NextAuth never writes. It means {@link SESSION_MAX_AGE_SECONDS} no
 * longer matches the deployed config, and is reported rather than folded
 * into `under1Day`, where it would read as healthy activity.
 */
export type LastSeenClass = LastSeenBucketKey | "lapsed" | "beyondMaxAge";

/**
 * A user's last-seen class from the newest `expires` across their sessions.
 *
 * Last seen is `MAX(expires) − maxAge`; its age is `now − lastSeen`. `MAX`
 * because a user with two devices has two rows and the newer one says when
 * they were last here, which is also what makes such a user count once.
 */
export const lastSeenClass = (
  newestExpires: Date,
  now: Date,
  maxAgeSeconds: number = SESSION_MAX_AGE_SECONDS,
): LastSeenClass => {
  const lastSeen = newestExpires.getTime() - maxAgeSeconds * 1000;
  const ageMs = now.getTime() - lastSeen;

  if (ageMs < 0) {
    return "beyondMaxAge";
  }
  for (const bucket of LAST_SEEN_BUCKETS) {
    if (ageMs >= bucket.fromDays * DAY_MS && ageMs < bucket.toDays * DAY_MS) {
      return bucket.key;
    }
  }
  return "lapsed";
};

import type { AdminAuditAction } from "../server/adminAuditLog";

/**
 * How one `AdminAuditLog` row is worded in the admin UI.
 *
 * `AdminAuditAction`'s values are tRPC procedure paths — deliberately, so a new
 * admin mutation needs no schema change (see `server/adminAuditLog.ts`). That
 * choice makes a display layer necessary rather than optional: without one the
 * log shows `user.admin.updateUserPermission` to a human.
 *
 * Imported as `import type`, so `@prisma/client` — which `adminAuditLog.ts`
 * imports for `Prisma.AdminAuditLogUncheckedCreateInput` — stays out of the
 * client bundle. The action strings below are written out literally for the
 * same reason; `DISPLAY`'s type is what keeps them honest.
 */

/** A rendered cell: `title` carries the full id when `text` abbreviated one. */
export type AuditCell = { text: string; title?: string };

type AuditDisplay = {
  /** The Action cell. */
  label: string;
  /**
   * Which table `targetId` points at, which decides whose email the Target
   * cell names: the target itself for `"user"`, the user the target *refers
   * to* for `"report"`. `"community"` names no NUCarpool row at all: a
   * Community moderation entry's `targetId` is a `CommunityReport` id, a
   * queue's status filter or a moderator id, so it is shown as stored rather
   * than looked up as a user it is not.
   */
  targetKind: "user" | "report" | "community";
  /**
   * The Details cell, from the row's parsed metadata and its `targetId`.
   * Returns `null` when the object does not carry what this action expects,
   * which the caller turns back into the raw stored string rather than a
   * blank cell.
   */
  describe: (
    metadata: Record<string, unknown>,
    targetId: string,
  ) => AuditCell | null;
};

/** Reads `key` only when it holds a string, so a malformed row falls back. */
const stringField = (
  metadata: Record<string, unknown>,
  key: string,
): string | null =>
  typeof metadata[key] === "string" ? (metadata[key] as string) : null;

/** How much of a cuid is kept when one has to be shown to a person. */
const SHORT_ID_LENGTH = 8;

/**
 * The tail of an id, because a cuid's leading characters are timestamp-derived
 * and near-identical between rows written close together — a prefix would not
 * distinguish two of them. Ids already this short are returned untouched, so
 * the ellipsis never claims a truncation that did not happen.
 */
export const shortenAuditId = (id: string): string =>
  id.length <= SHORT_ID_LENGTH ? id : `…${id.slice(-SHORT_ID_LENGTH)}`;

const cellForId = (
  id: string,
  format: (short: string) => string,
): AuditCell => {
  const short = shortenAuditId(id);
  return short === id
    ? { text: format(short) }
    : { text: format(short), title: id };
};

/**
 * Keyed by `AdminAuditAction` rather than `string`, which is the point: adding
 * a member to that union fails `yarn tsc` here until it is given wording, so
 * the log cannot quietly start printing procedure paths again.
 */
const DISPLAY: Record<AdminAuditAction, AuditDisplay> = {
  "user.admin.updateUserPermission": {
    label: "Permission changed",
    targetKind: "user",
    describe: (metadata) => {
      const permission = stringField(metadata, "permission");
      return permission ? { text: `Set to ${permission}` } : null;
    },
  },
  "user.admin.setUserToViewer": {
    label: "Carpool role changed",
    targetKind: "user",
    /*
     * Names what the role became *and* what it had been. The second half is
     * not decoration: the target can set their own role back from the profile
     * form — this action locks nothing — so once they do, this cell is the
     * only surviving record of what it was when the manager acted.
     *
     * Degrades to the new role alone rather than to raw JSON when
     * `previousRole` is absent, so a row that predates it still reads as a
     * sentence. The new role is the half that cannot be missing: without it
     * there is nothing to report, hence `null`.
     */
    describe: (metadata) => {
      const role = stringField(metadata, "role");
      if (!role) {
        return null;
      }
      const previousRole = stringField(metadata, "previousRole");
      return {
        text: previousRole
          ? `Set to ${role} from ${previousRole}`
          : `Set to ${role}`,
      };
    },
  },
  "user.admin.resolveReport": {
    label: "Report resolved",
    targetKind: "report",
    /*
     * Names the report as well as the status. Target spends this row's cell on
     * the reported user, so Details is the only place left that says which of
     * several reports about that person was resolved.
     */
    describe: (metadata, targetId) => {
      const status = stringField(metadata, "status");
      return status
        ? cellForId(targetId, (short) => `Marked ${status} · report ${short}`)
        : null;
    },
  },
  /*
   * Community moderation (SCRUM-742). Labelled so the log never prints a
   * procedure path, but Details deliberately falls back to the stored JSON:
   * the moderator UI that gives these rows sentences is a later phase of
   * SCRUM-741, and a raw cell is the documented fallback rather than a blank.
   * One identify row is the exception, and says why below.
   */
  "community.moderation.queue": {
    label: "Community queue viewed",
    targetKind: "community",
    describe: () => null,
  },
  "community.moderation.review": {
    label: "Community report reviewed",
    targetKind: "community",
    describe: () => null,
  },
  "community.moderation.identify": {
    label: "Community identity revealed",
    targetKind: "community",
    /*
     * The one exception to the raw fallback above (SCRUM-804): an unmasking
     * justified by a report the moderator filed themselves. Reporting any
     * visible post and then identifying it is how a moderator could unmask
     * whoever they liked, so that row is put in words while its neighbours
     * stay JSON, and the contrast is what makes it visible at a glance.
     *
     * Strictly `=== true`, so a malformed row is not accused of anything; and
     * every other identify row — someone else's report, the host's
     * `{ userIds }` disclosure row, a row from before the flag existed —
     * still falls back to its stored string.
     */
    describe: (metadata) => {
      const reason = stringField(metadata, "reason");
      const targetType = stringField(metadata, "targetType");
      const contentId = stringField(metadata, "contentId");
      if (metadata.selfFiled !== true || !reason || !targetType || !contentId) {
        return null;
      }
      return cellForId(
        contentId,
        (short) => `Self-filed report · ${reason} on ${targetType} ${short}`,
      );
    },
  },
  /*
   * SCRUM-819: a moderator opened a reported thread from the queue, with its
   * hidden post and replies shown. Details falls back to the stored JSON
   * (`postHidden`, `hiddenCommentIds`), as its queue and review neighbours do.
   */
  "community.moderation.thread": {
    label: "Community thread viewed",
    targetKind: "community",
    describe: () => null,
  },
  /*
   * SCRUM-786: a moderator suspended a Community profile, or lifted a
   * suspension. The target is the profile id. Details falls back to the
   * stored JSON (`reportId`, `changed`, `selfFiled`), as its neighbours do.
   */
  "community.moderation.suspend": {
    label: "Community member suspended",
    targetKind: "community",
    describe: () => null,
  },
  "community.moderation.unsuspend": {
    label: "Community suspension lifted",
    targetKind: "community",
    describe: () => null,
  },
};

/** `undefined` for an action this build has no wording for. */
const displayFor = (action: string): AuditDisplay | undefined =>
  DISPLAY[action as AdminAuditAction];

/**
 * The audit page's action filter, one option per action, in `DISPLAY`'s
 * order. Derived from `DISPLAY` rather than listed again, so an action added
 * there — which `yarn tsc` already insists on — is filterable without a second
 * edit. The values are what `getAuditLog`'s `action` input accepts.
 */
export const AUDIT_ACTION_FILTERS: readonly {
  action: AdminAuditAction;
  label: string;
}[] = (Object.keys(DISPLAY) as AdminAuditAction[]).map((action) => ({
  action,
  label: DISPLAY[action].label,
}));

/** The Action cell. An unmapped action prints verbatim rather than blank. */
export const describeAuditAction = (action: string): string =>
  displayFor(action)?.label ?? action;

/** The identity columns of one `getAuditLog` row. */
export type AuditTargetRow = {
  action: string;
  /** Whatever the action acted on: a user for a permission change, a report
   *  for a resolution. */
  targetId: string;
  /**
   * The user `targetId` names or refers to, resolved server-side — the
   * report's `reportedUserId` for a resolution row. `null` when the action's
   * target is a user already, and when no report survives under `targetId`.
   */
  targetUserId: string | null;
};

/**
 * The Target cell: the person an admin's decision was about.
 *
 * `targetId` does not always name one. `resolveReport` writes a report id
 * (`router/user/admin.ts`), so for those rows the person is the report's
 * reported user, which `getAuditLog` resolves into `targetUserId`. The action
 * says which of the two ids to put a name to.
 *
 * @param resolveEmail the caller's `getAllUsers` map. Returns `null` or
 *   `undefined` for an id it does not hold — a deleted user, or one whose
 *   `email` is null, which that query filters out. Both, because it selects a
 *   column Prisma types as nullable even though its `where` excludes nulls.
 */
export const describeAuditTarget = (
  row: AuditTargetRow,
  resolveEmail: (id: string) => string | null | undefined,
): AuditCell => {
  const display = displayFor(row.action);

  // Unknown action: its target kind is unknowable, so claiming either one
  // would be a guess. The raw id is the honest answer.
  if (!display) {
    return { text: row.targetId };
  }

  // Not a NUCarpool user or report, so there is no one to put a name to.
  if (display.targetKind === "community") {
    return cellForId(row.targetId, (short) => short);
  }

  const personId =
    display.targetKind === "report" ? row.targetUserId : row.targetId;

  // Only reachable for a report whose row has gone: a `"user"` target is its
  // own person. Nothing names a user here, so the report id is what is left.
  if (!personId) {
    return cellForId(row.targetId, (short) => `Report ${short}`);
  }

  const email = resolveEmail(personId);

  // Falls back on the *person's* id rather than the row's, so a report whose
  // user cannot be named stays distinguishable from one that is gone entirely.
  return email
    ? { text: email }
    : cellForId(personId, (short) => `Unknown user (${short})`);
};

/**
 * The Details cell, from the row's `metadata` column — JSON this server wrote,
 * so the fallbacks guard against an older row or a newer build rather than
 * against untrusted input.
 *
 * Every failure path returns the stored string unchanged: a cell showing raw
 * JSON is worse than one showing a sentence, but far better than an empty cell
 * that hides that the row said anything at all.
 */
export const describeAuditDetails = (
  action: string,
  metadata: string | null,
  targetId: string,
): AuditCell => {
  if (!metadata) {
    return { text: "" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch {
    return { text: metadata };
  }

  // `JSON.parse` happily yields null, a string, a number or an array. Indexing
  // any of those for a field would not throw — it would silently read
  // undefined — so they are rejected here rather than inside `describe`.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { text: metadata };
  }

  return (
    displayFor(action)?.describe(
      parsed as Record<string, unknown>,
      targetId,
    ) ?? { text: metadata }
  );
};

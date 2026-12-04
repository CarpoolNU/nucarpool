import {
  ARGUMENTS_WITHHELD,
  formatPrismaLog,
  stripArgumentBlock,
  stripSourceContext,
  type PrismaLogEvent,
} from "./prismaLog";

/**
 * Prisma's log policy.
 *
 * Every message below is a **real payload**, captured from `$on("error")`
 * against the installed Prisma 4.16.2 rather than written from imagination.
 * That matters: the whole policy is a string filter, so a test built on an
 * invented message shape would prove nothing about production.
 *
 * **Two kinds of error, two different disclosures.** A connection or database
 * error carries no argument values: a `where: { id: "SENTINEL_VALUE" }`
 * appears nowhere in it. A **validation error** raised by the query engine —
 * a value the client let through and the engine then rejected, such as a date
 * MySQL cannot store — renders the call's whole argument object, values
 * included. The validation payloads were captured with `NODE_ENV=production`
 * against a real MySQL, which is the spelling a deployed server writes.
 */

/** A request error, as `$on("error")` delivers it. */
const REQUEST_ERROR: PrismaLogEvent = {
  timestamp: new Date("2026-09-09T12:00:00Z"),
  target: "user.findUnique",
  message: [
    "",
    "Invalid `prisma.user.findUnique()` invocation in",
    "/Users/someone/Desktop/Projects/NUcarpool/nucarpool/src/server/router/user.ts:79:40",
    "",
    "  76 }",
    "  77 ",
    "  78 // get user with CarpoolSearch data",
    "→ 79   const user = await ctx.prisma.user.findUnique(",
    "Can't reach database server at `127.0.0.1`:`3306`",
    "",
    "Please make sure your database server is running at `127.0.0.1`:`3306`.",
  ].join("\n"),
};

/**
 * The same class of error as above, in the spelling Prisma uses when it
 * **cannot** resolve the original source — no path, no frame, and the
 * invocation line ends in a colon rather than " in".
 *
 * This is the variant a deployed build produces, because Prisma cannot read
 * original sources out of bundled `next build` output. Captured by running the
 * real client: a `PREAMBLE` that matches only the other spelling would leave
 * the invocation line in production while still passing every test written
 * from the frame-bearing payload alone.
 */
const REQUEST_ERROR_NO_FRAME: PrismaLogEvent = {
  timestamp: new Date("2026-09-09T12:00:00Z"),
  target: "user.findUnique",
  message: [
    "",
    "Invalid `prisma.user.findUnique()` invocation:",
    "",
    "",
    "Can't reach database server at `127.0.0.1`:`3306`",
    "",
    "Please make sure your database server is running at `127.0.0.1`:`3306`.",
  ].join("\n"),
};

/** An engine-originated event, which has no preamble at all. */
const POOL_INFO: PrismaLogEvent = {
  timestamp: new Date("2026-09-09T12:00:00Z"),
  target: "quaint::pooled",
  message: "Starting a mysql pool with 21 connections.",
};

/**
 * A validation error on a read: the forged Community cursor from SCRUM-800,
 * whose year `+200000` passes the client and is refused by the engine.
 */
const VALIDATION_ERROR_READ: PrismaLogEvent = {
  timestamp: new Date("2026-12-04T12:00:00Z"),
  target: "communityPost.findMany",
  message: [
    "",
    "Invalid `prisma.communityPost.findMany()` invocation:",
    "",
    "{",
    "  where: {",
    "    deletedAt: null,",
    "    hiddenAt: null,",
    "    OR: [",
    "      {",
    "        dateCreated: {",
    '          lt: new Date("+200000-01-01T00:00:00.000Z")',
    "        }",
    "      },",
    "      {",
    '        dateCreated: new Date("+200000-01-01T00:00:00.000Z"),',
    "        id: {",
    '          lt: "x"',
    "        }",
    "      }",
    "    ]",
    "  },",
    "  orderBy: [",
    "    {",
    '      dateCreated: "desc"',
    "    },",
    "    {",
    '      id: "desc"',
    "    }",
    "  ],",
    "  take: 21",
    "}",
    "",
    "Invalid value for argument `lt`: input contains invalid characters. Expected ISO-8601 DateTime.",
  ].join("\n"),
};

/**
 * A validation error on a write, and the case the ticket is about: the
 * author's id sits beside the text they wrote, which is the handle-to-person
 * mapping Community's pseudonymity relies on keeping out of casual view.
 */
const VALIDATION_ERROR_WRITE: PrismaLogEvent = {
  timestamp: new Date("2026-12-04T12:00:00Z"),
  target: "communityPost.create",
  message: [
    "",
    "Invalid `prisma.communityPost.create()` invocation:",
    "",
    "{",
    "  data: {",
    '    authorId: "SENTINEL_AUTHOR_ID",',
    '    categoryId: "SENTINEL_CATEGORY",',
    '    title: "SENTINEL_TITLE",',
    '    content: "SENTINEL_CONTENT",',
    '    dateCreated: new Date("+200000-01-01T00:00:00.000Z")',
    "                 ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
    "  }",
    "}",
    "",
    "Invalid value for argument `dateCreated`: input contains invalid characters. Expected ISO-8601 DateTime.",
  ].join("\n"),
};

/**
 * The same write with post content that tries to fake the block's edges: a
 * line holding only `}`, a blank line, then a line holding only `{`. Prisma
 * renders a string escaped, so the newlines arrive as `\n` inside one line —
 * captured, not assumed, because the block is found by its edge lines.
 */
const VALIDATION_ERROR_BRACES_IN_CONTENT: PrismaLogEvent = {
  timestamp: new Date("2026-12-04T12:00:00Z"),
  target: "communityPost.create",
  message: [
    "",
    "Invalid `prisma.communityPost.create()` invocation:",
    "",
    "{",
    "  data: {",
    '    authorId: "SENTINEL_AUTHOR_ID",',
    '    categoryId: "SENTINEL_CATEGORY",',
    '    title: "SENTINEL_TITLE",',
    '    content: "first line\\n}\\n\\n{\\nSENTINEL_MULTILINE",',
    '    dateCreated: new Date("+200000-01-01T00:00:00.000Z")',
    "                 ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
    "  }",
    "}",
    "",
    "Invalid value for argument `dateCreated`: input contains invalid characters. Expected ISO-8601 DateTime.",
  ].join("\n"),
};

describe("stripSourceContext", () => {
  it("keeps the failure reason", () => {
    const stripped = stripSourceContext(REQUEST_ERROR.message);

    expect(stripped).toContain("Can't reach database server");
    expect(stripped).toContain("Please make sure your database server");
  });

  it("drops the absolute path and the source excerpt", () => {
    // The only two things this route disclosed that are worth removing: where
    // the build lives on disk, and what the application's code looks like.
    const stripped = stripSourceContext(REQUEST_ERROR.message);

    expect(stripped).not.toContain("/Users/someone");
    expect(stripped).not.toContain("user.ts:79:40");
    expect(stripped).not.toContain("ctx.prisma.user.findUnique(");
    expect(stripped).not.toContain("get user with CarpoolSearch data");
    expect(stripped).not.toContain("→");
  });

  it("drops the rendered invocation line", () => {
    expect(stripSourceContext(REQUEST_ERROR.message)).not.toContain(
      "invocation",
    );
  });

  it("strips the frameless invocation line a deployed build produces", () => {
    // This spelling ends in ":" rather than " in", and it is the one
    // production actually emits — a PREAMBLE matching only the other ending
    // would miss it.
    const stripped = stripSourceContext(REQUEST_ERROR_NO_FRAME.message);

    expect(stripped).not.toContain("invocation");
    expect(stripped).toBe(
      [
        "Can't reach database server at `127.0.0.1`:`3306`",
        "",
        "Please make sure your database server is running at `127.0.0.1`:`3306`.",
      ].join("\n"),
    );
  });

  it("passes an engine message through untouched", () => {
    // No preamble to strip, and the message is the whole diagnostic value.
    expect(stripSourceContext(POOL_INFO.message)).toBe(POOL_INFO.message);
  });

  it("does not mistake a reason beginning with a number for a code frame", () => {
    // Frame lines are digits *followed by whitespace and source*; a reason
    // that merely starts with a number has to survive.
    expect(stripSourceContext("2 records were unexpectedly affected")).toBe(
      "2 records were unexpectedly affected",
    );
  });

  it("falls back to the raw message when everything would be stripped", () => {
    // Logging an empty string reads as "nothing went wrong", which is worse
    // than logging something noisy. The content is not secret.
    const onlyPreamble = [
      "Invalid `prisma.user.update()` invocation in",
      "/some/path/file.ts:1:1",
    ].join("\n");

    expect(stripSourceContext(onlyPreamble)).toBe(onlyPreamble.trim());
  });

  it("carries no argument value for a connection error, because Prisma writes none", () => {
    // Pinned for this kind only. A validation error is the kind that does
    // render its arguments, and `stripArgumentBlock` below is what handles it.
    expect(REQUEST_ERROR.message).not.toContain("SENTINEL_VALUE");
    expect(stripSourceContext(REQUEST_ERROR.message)).not.toContain(
      "SENTINEL_VALUE",
    );
  });
});

describe("stripArgumentBlock", () => {
  it("keeps only the reason from a validation error on a read", () => {
    expect(stripArgumentBlock(VALIDATION_ERROR_READ.message).trim()).toBe(
      [
        "Invalid `prisma.communityPost.findMany()` invocation:",
        "",
        "Invalid value for argument `lt`: input contains invalid characters. Expected ISO-8601 DateTime.",
      ].join("\n"),
    );
  });

  it("drops the author's id and their text from a validation error on a write", () => {
    const stripped = stripArgumentBlock(VALIDATION_ERROR_WRITE.message);

    for (const value of [
      "SENTINEL_AUTHOR_ID",
      "SENTINEL_CATEGORY",
      "SENTINEL_TITLE",
      "SENTINEL_CONTENT",
      "+200000",
    ]) {
      expect(stripped).not.toContain(value);
    }
    expect(stripped).toContain("Invalid value for argument `dateCreated`");
  });

  it("is not cut short by braces inside user-written content", () => {
    // The block is found by its edge lines, so content that could put a bare
    // `}` or `{` on a line of its own would end it early. Prisma escapes the
    // newlines, and the capture above is what shows it.
    const stripped = stripArgumentBlock(
      VALIDATION_ERROR_BRACES_IN_CONTENT.message,
    );

    expect(stripped).not.toContain("SENTINEL_MULTILINE");
    expect(stripped).not.toContain("SENTINEL_AUTHOR_ID");
    expect(stripped).toContain("Invalid value for argument `dateCreated`");
  });

  it("withholds everything after a block that never closes", () => {
    // Fails closed. The fallback in `stripSourceContext` prefers a noisy line
    // to an empty one because its content is not secret — this content is.
    const truncated = VALIDATION_ERROR_WRITE.message
      .split("\n")
      .slice(0, 8)
      .join("\n");

    const stripped = stripArgumentBlock(truncated);

    expect(stripped).not.toContain("SENTINEL");
    expect(stripped).toContain(ARGUMENTS_WITHHELD);
  });

  it("says so when a closed block has no reason after it", () => {
    const noReason = VALIDATION_ERROR_WRITE.message
      .split("\n")
      .slice(0, 13)
      .join("\n");

    const stripped = stripArgumentBlock(noReason);

    expect(stripped).not.toContain("SENTINEL");
    expect(stripped).toContain(ARGUMENTS_WITHHELD);
  });

  it("leaves a message with no argument block unchanged", () => {
    for (const event of [REQUEST_ERROR, REQUEST_ERROR_NO_FRAME, POOL_INFO]) {
      expect(stripArgumentBlock(event.message)).toBe(event.message);
    }
  });
});

describe("formatPrismaLog", () => {
  it("strips the source context in production", () => {
    const { target, message } = formatPrismaLog(REQUEST_ERROR, "production");

    expect(target).toBe("user.findUnique");
    expect(message).toContain("Can't reach database server");
    expect(message).not.toContain("/Users/someone");
  });

  it("keeps the raw message outside production", () => {
    // Local debugging keeps the code frame pointing at the offending line.
    const { message } = formatPrismaLog(REQUEST_ERROR, "development");

    expect(message).toBe(REQUEST_ERROR.message);
    expect(message).toContain("user.ts:79:40");
  });

  it("keeps target in every environment", () => {
    // Deliberate departure from the ticket, which asked production to carry no
    // rendered invocation: `target` names the same model and method. It is the
    // one field that makes a line actionable, and holds no argument, path or
    // source.
    for (const env of ["production", "development", "test", undefined]) {
      expect(formatPrismaLog(REQUEST_ERROR, env).target).toBe(
        "user.findUnique",
      );
    }
  });

  it("treats an unset NODE_ENV as not-production", () => {
    // The opposite default to the error mask in errorMasking.ts, and
    // deliberately so: there, failing safe means hiding; here the content is
    // not sensitive and losing a diagnostic to an unset variable would be the
    // worse outcome.
    expect(formatPrismaLog(REQUEST_ERROR, undefined).message).toBe(
      REQUEST_ERROR.message,
    );
  });

  it("drops nothing from an engine event in production", () => {
    const { target, message } = formatPrismaLog(POOL_INFO, "production");

    expect(target).toBe("quaint::pooled");
    expect(message).toBe(POOL_INFO.message);
  });

  it("logs a validation error in production as its target and reason only", () => {
    // The acceptance criterion, stated whole: the target, the kind of error,
    // and no argument value.
    expect(formatPrismaLog(VALIDATION_ERROR_READ, "production")).toEqual({
      target: "communityPost.findMany",
      message:
        "Invalid value for argument `lt`: input contains invalid characters. Expected ISO-8601 DateTime.",
    });
    expect(formatPrismaLog(VALIDATION_ERROR_WRITE, "production")).toEqual({
      target: "communityPost.create",
      message:
        "Invalid value for argument `dateCreated`: input contains invalid characters. Expected ISO-8601 DateTime.",
    });
  });

  it("keeps a validation error's arguments outside production", () => {
    // Local debugging is where the arguments are wanted: they say which value
    // the engine refused.
    expect(formatPrismaLog(VALIDATION_ERROR_WRITE, "development").message).toBe(
      VALIDATION_ERROR_WRITE.message,
    );
  });
});

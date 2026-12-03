import {
  formatRateLimited,
  logRateLimited,
  RATE_LIMIT_LOG_PREFIX,
  type RateLimitedFields,
} from "./rateLimitLog";

/**
 * The Community rate-limit log line.
 *
 * In the style of `errorLog.test.ts`, for the same reasons: what makes a
 * CloudWatch metric filter or a Logs Insights query possible is that the line
 * is **one line** and **parseable**, and what keeps it safe is that the field
 * set is exactly the four fields below. A refusal is attributable to a
 * procedure and a budget action, never to a person.
 */

const FIELDS: RateLimitedFields = {
  path: "community.posts.create",
  type: "mutation",
  action: "POST_CREATE",
};

/** The JSON body, with the prefix stripped. */
const payloadOf = (line: string): Record<string, unknown> =>
  JSON.parse(line.slice(RATE_LIMIT_LOG_PREFIX.length + 1));

describe("formatRateLimited", () => {
  it("emits exactly one line", () => {
    expect(formatRateLimited(FIELDS).split("\n")).toHaveLength(1);
  });

  it("emits a parseable JSON body behind its own greppable prefix", () => {
    const line = formatRateLimited(FIELDS);

    expect(line.startsWith(`${RATE_LIMIT_LOG_PREFIX} `)).toBe(true);
    expect(() => payloadOf(line)).not.toThrow();
  });

  it("is not a [trpc-error] line", () => {
    // A refusal is the limiter working, not a fault. Sharing the server-error
    // prefix would put every budget hit into a filter or alarm meant to count
    // 500s, which is the signal SCRUM-793 most needs to stay clean.
    expect(RATE_LIMIT_LOG_PREFIX).toBe("[community-rate-limit]");
    expect(formatRateLimited(FIELDS)).not.toMatch(/^\[trpc-error\]/);
  });

  it("carries the procedure, its type, the code and the budget action", () => {
    expect(payloadOf(formatRateLimited(FIELDS))).toEqual({
      path: "community.posts.create",
      type: "mutation",
      code: "TOO_MANY_REQUESTS",
      action: "POST_CREATE",
    });
  });

  it("carries no field it was not given", () => {
    // The disclosure rule. No user id, no handle, no content, no input, and no
    // limit or window — `RateLimitedError` keeps those from the client, and a
    // log line is not the place to start recording them alongside a path.
    expect(Object.keys(payloadOf(formatRateLimited(FIELDS))).sort()).toEqual([
      "action",
      "code",
      "path",
      "type",
    ]);
  });

  it("ignores extra properties a caller passes in", () => {
    // The field set is fixed by the formatter, not by whatever object the
    // middleware happened to hand over. A caller spreading its whole context
    // in must not be able to widen the line.
    const widened = {
      ...FIELDS,
      userId: "user-1",
      input: { body: "post text" },
    } as RateLimitedFields;

    const line = formatRateLimited(widened);

    expect(line).not.toContain("user-1");
    expect(line).not.toContain("post text");
    expect(Object.keys(payloadOf(line))).toHaveLength(4);
  });

  it("survives a value that would break a log line", () => {
    // Defence rather than an observed case: path is a router key today. The
    // whole value of one-line JSON is that an embedded newline cannot split
    // one record into two events.
    const line = formatRateLimited({
      ...FIELDS,
      path: 'community.evil\npath" with "quotes',
    });

    expect(line.split("\n")).toHaveLength(1);
    expect(payloadOf(line).path).toBe('community.evil\npath" with "quotes');
  });
});

describe("logRateLimited", () => {
  /** Collects what the logger was handed, instead of spying on the console. */
  const capture = () => {
    const calls: unknown[][] = [];
    return { calls, logger: (...args: unknown[]) => calls.push(args) };
  };

  it("writes exactly one string argument, one line", () => {
    const { calls, logger } = capture();

    logRateLimited(FIELDS, logger);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(1);
    expect(typeof calls[0]?.[0]).toBe("string");
    expect(String(calls[0]?.[0]).split("\n")).toHaveLength(1);
  });

  it("writes the formatted line", () => {
    const { calls, logger } = capture();

    logRateLimited(FIELDS, logger);

    expect(calls[0]?.[0]).toBe(formatRateLimited(FIELDS));
  });

  it("defaults to console.warn, not console.error", () => {
    // A refusal is expected behaviour, not a fault.
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      logRateLimited(FIELDS);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });
});

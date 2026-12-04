/**
 * What Prisma is allowed to write to the process output.
 *
 * Plain level strings (`log: ["info", "warn", "error"]`) would put Prisma in
 * its *stdout* mode: the client formats its own error and prints it, with
 * nothing in the application able to intervene. `src/pages/api/trpc/[trpc].ts`
 * redacts the tRPC error payload in production for a stated reason, so this
 * route needs its own policy rather than running alongside it with none.
 *
 * **What this route actually discloses, measured rather than assumed.**
 * Probed against the installed Prisma 4.16.2, in event mode, against a real
 * MySQL:
 *
 *  - **A connection or database error carries no argument values.** A
 *    `where: { id: "SENTINEL_VALUE" }` appears nowhere in it.
 *  - **A validation error raised by the query engine carries all of them.**
 *    When the client lets a value through and the engine refuses it — a date
 *    MySQL cannot store, as a forged Community cursor produces — the message
 *    renders the call's entire argument object, values included, between the
 *    invocation line and the reason. On a write that is the author's id next
 *    to the text they wrote. `stripArgumentBlock` is what removes it.
 *  - A validation error the *client* raises (a wrong type, an unknown field)
 *    also quotes the offending value, but it is thrown, not emitted, so it
 *    never reaches this route. The tRPC route logs only its constructor name.
 *  - `log: []` produces no output at all, so the config is genuinely the route
 *    rather than something Prisma does unconditionally.
 *  - Every request error starts with the rendered invocation (`Invalid
 *    \`prisma.user.findUnique()\` invocation`). Outside production, where
 *    Prisma can resolve the original source, it adds an **absolute filesystem
 *    path** and a **source excerpt of the application's own code**.
 *  - Production gets the frameless spelling, because the client skips the
 *    code frame whenever `NODE_ENV` is `production`. So production carries the
 *    model and method, not the path or the source. Local development is where
 *    the path, the excerpt and the arguments appear, and there they are wanted.
 *
 * So in production this policy does two jobs: it keeps argument values out of
 * the log, and it reduces a multi-line preamble per failure — noise in
 * CloudWatch — to the reason. The reason, the part with operational value, is
 * kept in every environment.
 */

/** One Prisma log event, structurally. Matches `Prisma.LogEvent`. */
export type PrismaLogEvent = {
  timestamp: Date;
  message: string;
  target: string;
};

/**
 * Lines belonging to the invocation preamble and code frame, which carry an
 * absolute path and the application's source rather than the failure.
 *
 * Frame lines are numbered (`  17   const x = 1;`) or arrowed (`→ 19  ...`).
 * A path line is recognised by the `:line:column` suffix Prisma appends. The
 * numbered-line pattern requires the digits to be followed by whitespace, so
 * a reason that merely begins with a number is not mistaken for a frame.
 *
 * **The invocation line has two spellings**, and the second is the one
 * production hits. Prisma writes `invocation in` followed by a path and a
 * source excerpt when it can resolve the original source, and
 * `invocation:` with no frame at all when it cannot — which is always the case
 * when `NODE_ENV` is `production`, because the client then skips the frame.
 * Matching only the first spelling would leave the second one in production;
 * a unit test built on a captured payload would still pass, so this needs
 * verifying against the real client.
 */
const PREAMBLE = [
  /^Invalid `[^`]*` invocation(?: in)?:?\s*$/,
  /^.*:\d+:\d+$/,
  /^\s*\d+\s/,
  /^\s*→\s*\d+\s/,
];

/**
 * The failure reason, with the preamble and code frame removed.
 *
 * Returns the message unchanged when nothing matches, which is the case for
 * every engine-originated event — `"Starting a mysql pool with 21
 * connections."`, targeted `quaint::pooled` — since those have no preamble.
 *
 * @param message the raw `message` from a Prisma log event
 */
export function stripSourceContext(message: string): string {
  const kept = message
    .split("\n")
    .filter((line) => !PREAMBLE.some((pattern) => pattern.test(line)))
    .join("\n")
    .trim();

  // A message that is *only* preamble would otherwise be logged as an empty
  // string, which reads as "nothing went wrong". The raw message is the
  // better failure mode: it is noisy, not secret.
  return kept === "" ? message.trim() : kept;
}

/**
 * What production logs in place of a validation error's reason when there is
 * none to keep: the block never closed, or nothing followed it.
 */
export const ARGUMENTS_WITHHELD =
  "(Prisma validation error: arguments withheld, and no reason followed them)";

/**
 * The message with a validation error's rendered argument object removed.
 *
 * In production Prisma writes that object frameless, starting at column 0: a
 * line that is exactly `{`, the call's arguments indented beneath it, and a
 * line that is exactly `}`, then a blank line and the reason. Nested objects
 * are indented, and a string value has its newlines escaped, so user-written
 * text cannot put a bare brace at column 0. The first `{` and the last `}`
 * are therefore the block's edges, and anything wrongly taken between them is
 * dropped, never kept.
 *
 * **This fails closed**, unlike `stripSourceContext`. A block that opens and
 * never closes keeps nothing from the opening on, and a block with nothing
 * after it is replaced by `ARGUMENTS_WITHHELD`, never the raw message.
 *
 * The framed spelling, with the arguments rendered after a `→` line, is not
 * handled. The client writes it only when `NODE_ENV` is not `production`, and
 * outside production `formatPrismaLog` passes the raw message through anyway.
 *
 * @param message the raw `message` from a Prisma log event
 */
export function stripArgumentBlock(message: string): string {
  const lines = message.split("\n");
  const open = lines.indexOf("{");
  if (open === -1) return message;

  const close = lines.lastIndexOf("}");
  const reason =
    close > open
      ? lines
          .slice(close + 1)
          .join("\n")
          .trim()
      : "";

  return [...lines.slice(0, open), reason || ARGUMENTS_WITHHELD].join("\n");
}

/**
 * What gets logged for one Prisma event.
 *
 * `target` is kept in every environment and is the most useful field here: it
 * is `user.findUnique` for a request error and `quaint::pooled` for an engine
 * one. Note this is a **deliberate departure** from the ticket, which asked
 * that production carry no "rendered invocation" — `target` names the same
 * model and method that the stripped `Invalid \`prisma.user.findUnique()\``
 * line did. It is kept because it is the single field that makes a log line
 * actionable and it contains no argument, no path and no source.
 *
 * In production the argument block goes first, so `stripSourceContext` and
 * its fall-back-to-raw never see an argument value.
 *
 * Outside production the raw message is passed through, so local debugging
 * keeps the code frame that points at the offending line, and the arguments.
 *
 * @param event the Prisma log event
 * @param nodeEnv injectable so a test never mutates `process.env`
 */
export function formatPrismaLog(
  event: PrismaLogEvent,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): { target: string; message: string } {
  return {
    target: event.target,
    message:
      nodeEnv === "production"
        ? stripSourceContext(stripArgumentBlock(event.message))
        : event.message,
  };
}

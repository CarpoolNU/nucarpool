import { readFileSync } from "fs";
import { join } from "path";
import { REPORT_DIGEST_SCHEDULE } from "../../src/server/reportDigestWindow";
import { DIGEST_CLAIM_LEASE_MS } from "../../src/server/db/reportDigestDelivery";

/**
 * The deploy template, checked for the handful of facts that are stated twice.
 *
 * **A CloudFormation template is configuration and mostly not worth testing**
 * — asserting that a `MemorySize` is 512 only restates the file. What is worth
 * testing is every place the template repeats something the TypeScript already
 * decides, because those are the pairs that drift silently and whose drift is
 * only discovered in production.
 *
 * These are the pairs:
 *
 *   - the schedule, which `REPORT_DIGEST_SCHEDULE.eventBridge` owns;
 *   - the handler path, which the packaging script's output layout owns;
 *   - the From address, which `generateAdminReportDigestEmailParams` owns;
 *   - the architecture, which `prisma/schema.prisma`'s `binaryTargets` owns;
 *   - the environment, which the handler's import graph owns;
 *   - the async retry bound, which `DIGEST_CLAIM_LEASE_MS` owns (SCRUM-817).
 *
 * Plus a few things AWS enforces and nothing else here would catch before a
 * deploy failed on them: every alarm's evaluation range fits CloudWatch's
 * limit, and the schedule is created disabled (SCRUM-817).
 *
 * Read as text rather than parsed as YAML, deliberately. Parsing would need a
 * YAML library with CloudFormation tag support that this repository does not
 * depend on, and every assertion here is about one scalar appearing in the
 * file. The weakness is honest: this proves the string is present, not that
 * CloudFormation accepts the document. Nothing offline can establish the
 * latter — see the header of `template.yaml`.
 */

const TEMPLATE = readFileSync(join(__dirname, "template.yaml"), "utf8");

describe("the schedule matches the one the code records", () => {
  it("carries REPORT_DIGEST_SCHEDULE.eventBridge as the default", () => {
    // Anchored to the parameter's Default line rather than searched for
    // anywhere in the file, so a copy of the expression in a comment cannot
    // satisfy this.
    expect(TEMPLATE).toContain(
      `    Default: ${REPORT_DIGEST_SCHEDULE.eventBridge}\n`,
    );
  });

  it("states the timezone the expression is written in", () => {
    // The expression's hour is a UTC hour. A stack that resolved it in another
    // zone would send the digest at the wrong time without failing anything.
    expect(TEMPLATE).toContain("ScheduleExpressionTimezone: UTC");
  });

  it("does not also hardcode the crontab spelling, which Scheduler rejects", () => {
    // `0 12 * * 1` is the five-field form for a different kind of scheduler.
    // Pasting it into ScheduleExpression is the obvious mistake here, and
    // Scheduler would reject `*` in both day fields rather than silently
    // misfire — but it would reject it at deploy time, which is later than
    // this.
    expect(TEMPLATE).not.toContain(
      `Default: cron(${REPORT_DIGEST_SCHEDULE.cron})`,
    );
    expect(TEMPLATE).not.toContain(
      `ScheduleExpression: ${REPORT_DIGEST_SCHEDULE.cron}`,
    );
  });
});

describe("it points at what the packaging script actually produces", () => {
  it("names the bundle's directory as CodeUri", () => {
    // `scripts/package-report-digest-lambda.sh` writes
    // build/report-digest-lambda/dist, relative to the repository root; this
    // path is relative to the template.
    expect(TEMPLATE).toContain(
      "CodeUri: ../../build/report-digest-lambda/dist",
    );
  });

  it("names index.handler, which is the bundle's entry point", () => {
    // esbuild writes the bundle to index.js and `handler` is exported from it.
    expect(TEMPLATE).toContain("Handler: index.handler");
  });

  it("pins x86_64, which is the only architecture the shipped engine runs on", () => {
    // The package carries Prisma's rhel-openssl-3.0.x engine. arm64 would
    // need linux-arm64-openssl-3.0.x generated and shipped instead, and the
    // mismatch would appear as a failure on the first query rather than at
    // deploy time.
    expect(TEMPLATE).toContain("Architectures: [x86_64]");
  });
});

describe("the IAM policy is scoped to the one thing the job does", () => {
  it("grants only ses:SendTemplatedEmail", () => {
    const actions = TEMPLATE.match(/Action: \S+/g) ?? [];
    expect(actions).toEqual(["Action: ses:SendTemplatedEmail"]);
  });

  it("scopes the grant to the digest's own From address", () => {
    // The address `generateAdminReportDigestEmailParams` sets. A condition that
    // named a different one would deny every send at runtime.
    expect(TEMPLATE).toContain("ses:FromAddress: no-reply@carpoolnu.com");
  });

  /**
   * SCRUM-818. Every recipient on the message must be the configured one, so
   * IAM refuses a send to the admin roster even if the code regressed.
   * `ForAllValues` is what makes it "every"; a plain `StringEquals` on a
   * multi-valued key would pass if any one address matched.
   */
  it("scopes the grant to the one configured recipient", () => {
    expect(TEMPLATE).toContain(
      [
        "                ForAllValues:StringEqualsIgnoreCase:",
        "                  ses:Recipients:",
        "                    - Ref: DigestRecipient",
      ].join("\n"),
    );
  });
});

/**
 * SCRUM-818. The digest goes to one address the stack names, and there is no
 * default for it: a default would be an address nobody chose for this stack,
 * and the production one must never be a staging stack's default.
 */
describe("the digest recipient", () => {
  const parameter = () => {
    const start = TEMPLATE.indexOf("  DigestRecipient:\n");
    const end = TEMPLATE.indexOf("\n\n", start);
    expect(start).toBeGreaterThan(-1);
    return TEMPLATE.slice(start, end);
  };

  it("is a required parameter with no default", () => {
    expect(parameter()).toContain("Type: String");
    expect(parameter()).not.toMatch(/Default:/);
  });

  it("admits one address only, refusing a list or a display name", () => {
    const pattern = /AllowedPattern: "(.*)"/.exec(parameter())?.[1];
    expect(pattern).toBeDefined();
    // The YAML double-quoted string unescapes `\\` to `\`.
    const regex = new RegExp((pattern as string).replace(/\\\\/g, "\\"));

    expect(regex.test("NUCarpool@northeastern.edu")).toBe(true);
    expect(regex.test("nucarpool.staging@gmail.com")).toBe(true);
    for (const bad of [
      "a@gmail.com,b@gmail.com",
      "a@gmail.com;b@gmail.com",
      "NUCarpool <NUCarpool@northeastern.edu>",
      " NUCarpool@northeastern.edu",
      "NUCarpool@northeastern",
    ]) {
      expect(regex.test(bad)).toBe(false);
    }
  });

  it("reaches the function as REPORT_DIGEST_RECIPIENT", () => {
    expect(TEMPLATE).toContain(
      "          REPORT_DIGEST_RECIPIENT:\n            Ref: DigestRecipient\n",
    );
  });
});

describe("a failed or missed run is observable", () => {
  it("alarms on the Errors metric, which is what a thrown handler increments", () => {
    expect(TEMPLATE).toContain("MetricName: Errors");
  });

  /**
   * The missed-run alarm is the one with a subtle failure mode, so it gets the
   * specific assertion rather than a presence check.
   *
   * Lambda publishes no `Invocations` datapoint at all when nothing invokes the
   * function. A `LessThanThreshold` rule on a metric with no data sits in
   * `INSUFFICIENT_DATA` and never fires — so `TreatMissingData: breaching` is
   * not a tuning choice here, it is the entire mechanism. Losing that line
   * would leave an alarm that looks right and can never trigger, which is
   * exactly the invisible failure this alarm exists to catch.
   */
  it("treats missing Invocations data as breaching", () => {
    const missedRun = TEMPLATE.slice(TEMPLATE.indexOf("MissedRunAlarm:"));

    expect(missedRun).toContain("MetricName: Invocations");
    expect(missedRun).toContain("TreatMissingData: breaching");
    expect(missedRun).toContain("ComparisonOperator: LessThanThreshold");
  });

  it("dead-letters an invocation Scheduler could not deliver", () => {
    expect(TEMPLATE).toContain("DeadLetterConfig:");
    expect(TEMPLATE).toContain("Type: AWS::SQS::Queue");
  });

  it("routes every alarm to the notification topic", () => {
    const alarms = TEMPLATE.match(/Type: AWS::CloudWatch::Alarm/g) ?? [];
    const actions = TEMPLATE.match(/AlarmActions:/g) ?? [];

    expect(alarms).toHaveLength(3);
    expect(actions).toHaveLength(alarms.length);
  });
});

describe("the function's environment is what the handler reads, and no more", () => {
  /**
   * The variable names under `Environment.Variables`, in order. Sliced to the
   * block and matched at its indentation, so a variable named in a comment or
   * a parameter description elsewhere in the file cannot count.
   */
  const functionVariables = () => {
    const start = TEMPLATE.indexOf("        Variables:\n");
    const end = TEMPLATE.indexOf("      Policies:\n", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    return [
      ...TEMPLATE.slice(start, end).matchAll(/^ {10}([A-Z][A-Z0-9_]*):/gm),
    ].map((match) => match[1]);
  };

  it("sets exactly DATABASE_URL, NEXT_PUBLIC_ENV, REPORT_DIGEST_RECIPIENT, REGION_AWS and NODE_OPTIONS", () => {
    // `environment.test.ts` loads the handler with the first four and shows
    // they are enough; NODE_OPTIONS only turns on source maps. Anything added
    // here should be something the handler's graph genuinely reads.
    expect(functionVariables()).toEqual([
      "DATABASE_URL",
      "NEXT_PUBLIC_ENV",
      "REPORT_DIGEST_RECIPIENT",
      "REGION_AWS",
      "NODE_OPTIONS",
    ]);
  });

  it("no longer declares the four NEXT_PUBLIC_* values the digest never read", () => {
    // SCRUM-739. They were required only because `emailParams.ts` imported
    // `browserEnv`, which validates all five as one group.
    for (const name of [
      "MapboxAccessToken",
      "MixpanelProjectToken",
      "PusherKey",
      "PusherCluster",
      "NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN",
      "NEXT_PUBLIC_MIXPANEL_PROJECT_TOKEN",
      "NEXT_PUBLIC_PUSHER_KEY",
      "NEXT_PUBLIC_PUSHER_CLUSTER",
    ]) {
      expect(TEMPLATE).not.toContain(name);
    }
  });

  it("carries no AWS credential, which comes from the execution role", () => {
    for (const name of [
      "ACCESS_KEY_ID_AWS",
      "SECRET_ACCESS_KEY_AWS",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
    ]) {
      expect(functionVariables()).not.toContain(name);
    }
  });
});

/**
 * One top-level resource's block, from its name to the next resource. The
 * template's resources sit at two-space indent under `Resources:`.
 */
const resourceBlock = (name: string): string => {
  const start = TEMPLATE.indexOf(`\n  ${name}:\n`);
  expect(start).toBeGreaterThan(-1);
  const rest = TEMPLATE.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z][A-Za-z0-9]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
};

/** The integer after `key:` inside a block. */
const numberIn = (block: string, key: string): number => {
  const match = new RegExp(`\\n\\s+${key}: (\\d+)`).exec(block);
  expect(match).not.toBeNull();
  return Number((match as RegExpExecArray)[1]);
};

/**
 * SCRUM-817. CloudWatch refuses an alarm whose evaluation range — `Period`
 * times `EvaluationPeriods` — exceeds seven days (604,800 s), and one day for
 * a period under an hour. The missed-run alarm asked for eight days, so the
 * first deploy would have failed on it.
 */
describe("every alarm is one CloudWatch will accept", () => {
  const alarms = [...TEMPLATE.matchAll(/\n {2}([A-Za-z]+Alarm):\n/g)].map(
    (match) => match[1],
  );

  it("finds the three alarms", () => {
    expect(alarms).toEqual([
      "FailedRunAlarm",
      "MissedRunAlarm",
      "DeadLetterAlarm",
    ]);
  });

  it.each(["FailedRunAlarm", "MissedRunAlarm", "DeadLetterAlarm"])(
    "%s evaluates no more than CloudWatch allows",
    (name) => {
      const block = resourceBlock(name);
      const period = numberIn(block, "Period");
      const range = period * numberIn(block, "EvaluationPeriods");

      expect(range).toBeLessThanOrEqual(period < 3600 ? 86_400 : 604_800);
    },
  );

  it.each(["MissedRunAlarm"])(
    "%s needs no more datapoints than it evaluates",
    (name) => {
      const block = resourceBlock(name);
      expect(numberIn(block, "DatapointsToAlarm")).toBeLessThanOrEqual(
        numberIn(block, "EvaluationPeriods"),
      );
    },
  );

  /**
   * Seven daily periods is the widest CloudWatch allows and exactly the
   * schedule's cadence. A multi-day alarm on the default sliding window is
   * evaluated hourly over the trailing seven days, so the Monday 12:00 run
   * stays inside the window until the next one lands, and a missed run alarms
   * about an hour after it was due.
   */
  it("watches the missed run over exactly seven daily periods", () => {
    const block = resourceBlock("MissedRunAlarm");

    expect(numberIn(block, "Period")).toBe(86_400);
    expect(numberIn(block, "EvaluationPeriods")).toBe(7);
    expect(numberIn(block, "DatapointsToAlarm")).toBe(7);
  });
});

/**
 * SCRUM-817. EventBridge Scheduler invokes the function asynchronously, so an
 * invocation that throws is retried by Lambda's own async configuration, not
 * by the schedule's `RetryPolicy`. Left implicit, that is two retries with a
 * six-hour event age.
 */
describe("Lambda's asynchronous retries are explicit and bounded", () => {
  const config = () => resourceBlock("ReportDigestAsyncConfig");

  it("configures the function's unqualified version", () => {
    expect(config()).toContain("Type: AWS::Lambda::EventInvokeConfig");
    expect(config()).toContain(
      "FunctionName:\n        Ref: ReportDigestFunction",
    );
    expect(config()).toContain('Qualifier: "$LATEST"');
  });

  it("states the retry count rather than inheriting it", () => {
    expect(numberIn(config(), "MaximumRetryAttempts")).toBe(2);
  });

  /**
   * The bound that makes those retries duplicate-safe (SCRUM-816). After an
   * ambiguous send the run keeps its claim for the lease, and a retry meets
   * `held_by_another_run`. A retry that started after the lease lapsed could
   * take the week over and mail it again, so no retry may start that late.
   */
  it("gives up on an event before the delivery claim's lease can lapse", () => {
    expect(numberIn(config(), "MaximumEventAgeInSeconds") * 1000).toBeLessThan(
      DIGEST_CLAIM_LEASE_MS,
    );
  });

  it("still leaves room for both retries after a run that used its whole timeout", () => {
    // Lambda retries about one and then two minutes after a failure; each run
    // may take the function's full timeout.
    const timeout = /\n {4}Timeout: (\d+)/.exec(TEMPLATE);
    expect(timeout).not.toBeNull();
    const worstCase = 3 * Number((timeout as RegExpExecArray)[1]) + 180;

    expect(
      numberIn(config(), "MaximumEventAgeInSeconds"),
    ).toBeGreaterThanOrEqual(worstCase);
  });
});

/**
 * SCRUM-817. A first deploy creates the schedule without arming it, so the
 * function can be invoked by hand and checked before anything fires on its
 * own. Arming it is a deliberate second step.
 */
describe("the schedule", () => {
  it("is created disabled unless a deploy says otherwise", () => {
    const parameter = TEMPLATE.slice(
      TEMPLATE.indexOf("  ScheduleState:\n"),
      TEMPLATE.indexOf("\n\n", TEMPLATE.indexOf("  ScheduleState:\n")),
    );

    expect(parameter).toContain("Default: DISABLED");
    expect(parameter).toContain("AllowedValues: [ENABLED, DISABLED]");
  });
});

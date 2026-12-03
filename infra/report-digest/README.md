# Weekly report digest — the trigger

SCRUM-626. The digest itself is SCRUM-625's and lives in `src/server/`; this
directory is only what fires it every Monday.

```
EventBridge Scheduler  ──cron(0 12 ? * MON *)──▶  Lambda  ──▶  sendReportDigest()
         │                                          │               (unchanged)
         └── DLQ ──▶ alarm                           └── throws ──▶ Errors alarm
                                                     no invocation ──▶ missed-run alarm
```

| File                                      | What it is                                                  |
| ----------------------------------------- | ----------------------------------------------------------- |
| `handler.ts`                              | The adapter. Derives nothing, sends nothing itself.         |
| `template.yaml`                           | SAM: function, schedule, DLQ, three alarms, SNS topic       |
| `handler.test.ts`                         | Which week, which payloads are refused, what throws         |
| `template.test.ts`                        | What the template repeats from the code, and its AWS limits |
| `CONSOLE_DEPLOY.md`                       | The same stack, created by hand in the AWS Console          |
| `scripts/package-report-digest-lambda.sh` | Builds the deployment package                               |
| `.github/workflows/lambda-bundle.yml`     | Builds and loads that package in CI                         |

## Nothing here has been deployed

**This has never run in AWS.** It was written without AWS credentials, so it has
not been through `sam validate`, a change set or a deploy, and the first deploy
is also its first test. Read the change set rather than trusting the file, and
expect to fix something.

What _has_ been tested offline: the built bundle loads, exports `handler`, and
runs the real window derivation and the real delivery claim through to an
`already_sent` skip against a stub database. The packaging script produces a
zip of about 8 MB. Both are reproducible with `yarn package:report-digest`.

**The build and the load are checked in CI** by
[`lambda-bundle.yml`](../../.github/workflows/lambda-bundle.yml), on any change
to the bundle's module graph, so a packaging failure now surfaces on the PR that
causes it rather than on deploy day. That narrows the paragraph above without
retiring it: CI proves esbuild can bundle this handler and that requiring the
result opens no connection. It proves nothing at all about how the function
behaves in AWS, which is still what the first deploy finds out.

## Why a Lambda rather than a GitHub Actions cron

Because of where the credentials end up. A scheduled workflow needs the
production `DATABASE_URL` and the three suffixed AWS keys as repository secrets
— a set this repository deliberately has none of today, reachable by every
workflow in it. The Lambda needs **no AWS credential at all**: its execution
role carries `ses:SendTemplatedEmail` for one From address and nothing else, and
the SDK resolves it from the role. The one secret it does need is the database
URL, which is the same value Amplify already holds.

GitHub's scheduled runs are also best-effort and can be dropped, which Scheduler
is not.

## What the job needs in its environment

Three variables, and only the first is a secret.

| Variable                  | Why                                                                         |
| ------------------------- | --------------------------------------------------------------------------- |
| `DATABASE_URL`            | **Secret.** The reports and the delivery claim.                             |
| `NEXT_PUBLIC_ENV`         | `emailParams.ts` reads it for staging's filter, and it decides the next row |
| `REPORT_DIGEST_RECIPIENT` | The **one** address the digest goes to (SCRUM-818). Never the admin roster  |

**`REPORT_DIGEST_RECIPIENT` is the only destination, and it fails closed.**
The digest used to go to every `permission != USER` user; it now goes to the
single address this names and nothing else. `digestRecipient.ts` validates it
when the function starts, through `parseDigestRecipient` in
`src/server/reportDigestRecipient.ts`, and refuses to start — before any week
is claimed — when it is:

- missing, empty, or anything but exactly one plain address (no list, display
  name or surrounding whitespace);
- on **production**, anything other than `NUCarpool@northeastern.edu`;
- on **staging**, the production shared inbox or any non-gmail.com address.

So a staging stack cannot mail the production shared inbox even if it is
configured with it. Two more layers stand behind that check. At send time,
`isDeliverableRecipient` filters staging mail to gmail.com. In IAM, the
execution role may send only when every recipient is `DigestRecipient`, so a
code change that reached for the roster again would be refused rather than
mailed. The immediate SAFETY_CONCERN alert is a separate mechanism and still
mails the roster.

`REGION_AWS` is optional and names SES's region; left empty, the handler falls
back to the region the Lambda runs in. AWS credentials are not variables at
all: the SES client resolves them from the execution role.

**`NEXT_PUBLIC_ENV` is validated on its own, by `src/utils/env/deployEnv.ts`.**
The app's `browserEnv` validates all five `NEXT_PUBLIC_*` variables as one
`envsafe` group and throws at import time if any is missing, so while
`emailParams.ts` imported it the stack also had to carry the Mapbox, Mixpanel
and Pusher values the digest never reads. SCRUM-739 gave `emailParams.ts` a
validator for this one variable — the same allow-list and `devDefault`, held to
the same answers as `browserEnv` by `deployEnv.test.ts` — and removed the other
four from `template.yaml`.

**That stays true only while nothing in the handler's static import graph
reaches `browserEnv` or `serverEnv`.** Two checks hold the line:
`environment.test.ts` loads the real handler under exactly the template's
variables, and the `lambda-bundle` workflow requires the built bundle under the
same environment. `src/server/ses.ts` is in the bundle, because
`scripts/send-report-digest.ts` reaches it, but only through a dynamic
`import()` in the script's `main()`, which the handler never calls, so
`serverEnv` is never evaluated.

**A missing `NEXT_PUBLIC_ENV` refuses to start**, through
`requireDeployEnv.ts`, which `handler.ts` imports first. Without it the Lambda
would read the variable as `development`. `NODE_ENV` is unset in the Lambda
runtime, so envsafe applies `deployEnv.ts`'s `devDefault`, and staging's
gmail-only filter would be off. SCRUM-740 closed that gap. Before it, the
template was the only guard. `environment.test.ts` and the `lambda-bundle`
workflow both assert the refusal with `NODE_ENV` unset.

An explicitly set `NEXT_PUBLIC_ENV=development` is still accepted, as it is
everywhere else, and also leaves the filter off. The template's `DeployEnv`
parameter allows only `production` and `staging`, so keep configuring the
function through the template.

**Locally, the Prisma client loads the repository's `.env` when it is
required** and fills in any unset variable, so a bundle loaded from the
repository root can pick up `NEXT_PUBLIC_ENV` from there. To reproduce the
Lambda's environment by hand, run from inside `build/report-digest-lambda/dist`,
as the workflow's refusal step does.

**Neither `yarn check:env` nor `yarn check:amplify` is affected**, and that is by
design rather than by luck: both derive their list from the two `envsafe`
modules, and the Lambda's variables are a subset of that list — except
`REPORT_DIGEST_RECIPIENT`, which belongs to the digest alone. It is validated
by `parseDigestRecipient` rather than by either `envsafe` module, and the app
never reads it, so it correctly appears in neither `.env.example` nor
`amplify.yml`.
`deployEnv.test.ts` fails if `deployEnv.ts` ever reads a variable `browser.ts`
does not.

## Retries: Scheduler's and Lambda's are different things

SCRUM-817. EventBridge Scheduler invokes the function **asynchronously**, so
two separate retry mechanisms apply, and they cover different failures:

| Mechanism                          | Retries                                                                                         | Then                                           |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| The schedule's `RetryPolicy`       | Delivering the invocation: throttling, permissions, Lambda unavailable. 3 retries within 1 hour | The DLQ, and the `-dead-lettered` alarm        |
| `ReportDigestAsyncConfig` (Lambda) | A run that **threw**. 2 retries, about 1 and 3 minutes after the failure                        | Dropped; the `-failed` alarm has already fired |

Lambda's retries are duplicate-safe because of the delivery claim (SCRUM-816).
A run that may already have mailed the inbox keeps its claim for the 15-minute
lease, and a retry meets `held_by_another_run`. That is only true while every
retry starts inside the lease, so `MaximumEventAgeInSeconds` is 600, and
`template.test.ts` fails if it ever reaches `DIGEST_CLAIM_LEASE_MS`.

**Neither one retries a week after its Monday.** A scheduled run always covers
the week that just ended, so once those retries are spent, an unsent week is
resent by invoking the function with the `{"week": ...}` payload its error
names.

## Deploying it

**No CLI?** [CONSOLE_DEPLOY.md](CONSOLE_DEPLOY.md) creates the same stack
resource by resource in the AWS Console, with a test order and the responses to
expect. The steps below are the CLI route.

You need the AWS CLI authenticated against the account that owns the SES
identity, the SAM CLI (`brew install aws-sam-cli`), and permission to create
CloudFormation stacks, Lambda functions, IAM roles, Scheduler schedules, SQS
queues, SNS topics and CloudWatch alarms.

### 1. Confirm which account and region you are pointed at

```bash
aws sts get-caller-identity
aws configure get region
```

The region must be the one holding the verified `carpoolnu.com` identity, or
pass that region as `SesRegion` in step 5.

### 2. Make sure the SES template exists

`AdminReportDigestTemplate` lives in AWS, not in this repository. Until it is
published, every send answers `TemplateDoesNotExist`.

```bash
aws ses get-template --template-name AdminReportDigestTemplate   # does it exist?
python3 scripts/emailtemplate.py --apply                         # publish, if not
```

> `emailtemplate.py` **mutates SES templates** in the configured account. Check
> step 1 first.

### 3. See what the digest would say

A dry run claims nothing and sends nothing, so it is safe against production and
it tells you whether the roster resolves to anybody.

```bash
npx ts-node scripts/send-report-digest.ts
```

The script needs `REPORT_DIGEST_RECIPIENT` too, set to the value the stack will
use. If `recipients` is `0`, this deployment may not mail that address — the
scheduled run would skip with `no_recipients` every week and never alarm, because a skip
is a successful invocation.

### 4. Build the package

```bash
yarn install --frozen-lockfile
yarn package:report-digest
```

The packaging script refuses to build unless `node_modules` matches `yarn.lock`
(`yarn check --integrity`). Without that check, a checkout installed before the
last lockfile change would ship different dependency code from what CI built
(SCRUM-817).

Writes `build/report-digest-lambda/dist` (gitignored), which `template.yaml`
points at. Re-run it after any change under `src/server/` or `infra/`, because
the bundle is a snapshot rather than a reference.

CI checks that the snapshot still _builds_, but it uploads no artifact, so this
step is never skippable: what a deploy ships is always the tree built here, on
the machine doing the deploying.

### 5. Put the database URL in SSM, then deploy with the schedule off

Storing it first keeps the connection string out of your shell history.

```bash
aws ssm put-parameter \
  --name /nucarpool/production/DATABASE_URL \
  --type SecureString \
  --value "<the production connection string>"
```

Consider appending `?connection_limit=1` to the value: a Lambda handles one
invocation at a time, so a larger pool only holds connections open on a frozen
container.

```bash
sam deploy --guided \
  --template infra/report-digest/template.yaml \
  --stack-name nucarpool-report-digest \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
    "DatabaseUrl=$(aws ssm get-parameter \
        --name /nucarpool/production/DATABASE_URL \
        --with-decryption --query Parameter.Value --output text)" \
    "AlarmEmail=<your address>" \
    "DeployEnv=production" \
    "DigestRecipient=NUCarpool@northeastern.edu" \
    "ScheduleState=DISABLED"
```

`ScheduleState=DISABLED` is the point of this step: the stack is created and the
function is invocable, but nothing fires on its own until step 8. It is also
the template's default (SCRUM-817), so leaving it out does the same; it is
spelled out here so the command says what it does. **Read the change set
before confirming it.**

> The URL lands in the Lambda's environment configuration, readable by anyone
> with `lambda:GetFunctionConfiguration` — the same exposure class as the
> Amplify console variable it mirrors, and the reason the `ps`-visible command
> substitution above is not the weakest link. Moving it to a Secrets Manager
> fetch at cold start is a real hardening step and a separate ticket, not
> something to bolt on during this deploy.

### 6. Confirm the alarm subscription

SNS emails a confirmation link. **Until you click it, every alarm in this stack
is silently undeliverable** — which is the failure this stack exists to prevent,
one level up.

```bash
aws sns list-subscriptions-by-topic \
  --topic-arn "$(aws cloudformation describe-stacks \
      --stack-name nucarpool-report-digest \
      --query "Stacks[0].Outputs[?OutputKey=='AlarmTopicArn'].OutputValue" \
      --output text)"
```

`SubscriptionArn` reading `PendingConfirmation` means it is not done.

### 7. Invoke it once by hand

This is the step that cannot be replaced by a test — it proves the function
loads in AWS, reaches the database, and that SES accepts the template.

```bash
aws lambda invoke \
  --function-name nucarpool-report-digest-send \
  --payload '{}' --cli-binary-format raw-in-base64-out \
  /tmp/digest-out.json

cat /tmp/digest-out.json
```

Expect `{"status":"sent",...}` and an email. Then confirm the row:

```sql
SELECT window_start, status, report_count, recipient_count
FROM report_digest_delivery
ORDER BY window_start DESC LIMIT 3;
```

**Now run exactly the same invoke a second time.** This is SCRUM-626's last
acceptance criterion, and it has to be demonstrated here rather than inferred
from the unit tests:

```bash
aws lambda invoke \
  --function-name nucarpool-report-digest-send \
  --payload '{}' --cli-binary-format raw-in-base64-out \
  /tmp/digest-again.json

cat /tmp/digest-again.json   # {"status":"skipped","reason":"already_sent",...}
```

No second email, and `report_digest_delivery` still holds one row for the week.
A `FunctionError` here, or a second email, is a genuine failure — stop and
report it rather than enabling the schedule.

### 8. Arm the schedule

```bash
sam deploy \
  --template infra/report-digest/template.yaml \
  --stack-name nucarpool-report-digest \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides ScheduleState=ENABLED
```

`sam deploy` reuses the stored values for every parameter you do not repeat, so
the database URL does not have to be passed again.

Then confirm it is actually armed and when it next runs:

```bash
aws scheduler list-schedules --query "Schedules[?contains(Name,'report-digest')]"
```

## After the first Monday

One thing is still unverified at this point: that the schedule fires. Nothing
offline can establish it. Check the Monday after deploying —

```bash
aws logs tail /aws/lambda/nucarpool-report-digest-send --since 2d
```

— and record the result in the SCRUM-626 Jira comment, because there is
deliberately no run-state table in this repository.

## When something goes wrong

| Symptom                          | Where to look                                                                                                                                                                                        |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-failed` alarm                  | Function logs. The error names the outcome and, where a resend is safe, the exact `{"week": ...}` payload.                                                                                           |
| `send_failed`                    | SES refused it or the run failed first; the claim was released. **Next Monday's run covers a different week**, so resend this one with the payload in the error unless a retry already delivered it. |
| `delivery_unknown`               | SES's reply was lost or was a 5xx, so it may have delivered. The claim is kept for 15 minutes. Check whether the digest arrived before resending.                                                    |
| `-missed` alarm                  | The schedule is disabled, deleted, or not reaching the function. Send the skipped week with the `week` payload below.                                                                                |
| `-dead-lettered` alarm           | The DLQ message body says why Scheduler could not invoke it. The alarm stays in ALARM until the message is deleted.                                                                                  |
| `TemplateDoesNotExist`           | Step 2 was skipped.                                                                                                                                                                                  |
| `Missing environment variables`  | `NEXT_PUBLIC_ENV` is unset or not an allowed value. Anything else named means the handler's import graph has grown.                                                                                  |
| Skips `no_recipients` every week | `REPORT_DIGEST_RECIPIENT` is not deliverable in this deployment. On staging, only `gmail.com` is deliverable; startup validation should have refused it first.                                       |
| Skips `held_by_another_run`      | Another run holds the claim. The log line gives `claimedAt` and `claimExpiresAt`; if no run is in progress, the holder failed and alarmed.                                                           |
| `state_not_recorded`             | SES accepted the mail but the row does not say so. **Do not resend**; the log carries SES's `MessageId`. The claim is kept.                                                                          |

### Sending a week that was missed

Any date inside the week wanted; each week is its own row, so a skipped week is
never folded into the next digest.

```bash
aws lambda invoke \
  --function-name nucarpool-report-digest-send \
  --payload '{"week":"2026-09-28"}' --cli-binary-format raw-in-base64-out \
  /tmp/digest-week.json
```

The payload is validated by the same `parseDigestArgs` and `resolveDigestWindow`
the ops script uses, so a malformed or impossible date (`2026-02-31`), or one in
a week that has not ended yet, is refused before anything is claimed. Sending a
week early would record it `SENT` and block its real digest.

## Two options deliberately left on the table

**A fixed Boston hour.** A plain UTC cron cannot hold one, which is why
`REPORT_DIGEST_SCHEDULE` documents landing on 08:00 ET in summer and 07:00 in
winter. EventBridge Scheduler _can_: set `ScheduleExpressionTimezone` to
`America/New_York` and the hour to `8`. Not done here, because SCRUM-625 decided
the cadence and a test pins `utcHour` — changing it is its own decision, not a
side effect of adding a trigger.

**Tearing the stack down.** `sam delete --stack-name nucarpool-report-digest`
removes everything here and nothing else: no table, no row, no SES template. The
digest goes back to being manual, and a week nobody sent stays claimable. That
is what makes this trigger replaceable — correctness never lived in it.

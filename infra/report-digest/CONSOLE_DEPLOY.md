# Deploying the report digest through the AWS Console

SCRUM-817. The same stack [`template.yaml`](template.yaml) defines, created by
hand in the AWS Console, for when the AWS CLI and SAM CLI are not available.
[README.md](README.md) has the CLI route and explains the design; this file
only says what to click and what to type.

**Every value below comes from `template.yaml`.** If the two ever disagree, the
template is right and this file is stale. `template.test.ts` pins the values
that matter most: the alarm ranges, the async retry bound, the IAM conditions
and the schedule's default state.

Nothing here has been run against a real account yet. The first deploy is also
the first test of these steps, so expect to correct something.

## Before you start

- **Region.** Work in the region that holds the verified `carpoolnu.com` SES
  identity. If the function has to live elsewhere, set `REGION_AWS` in step 5.
- **Permissions.** You need to create an SNS topic, an SQS queue, two IAM roles
  (one for the function, one for the schedule), a log group, a Lambda function,
  a schedule and three alarms. Creating the roles needs `iam:CreateRole`,
  `iam:PutRolePolicy` and `iam:PassRole`. Without them, ask someone who has
  them to do steps 3 and 6.
- **The package.** Build it from a frozen install:

  ```bash
  yarn install --frozen-lockfile
  yarn package:report-digest
  ```

  Upload `build/report-digest-lambda/report-digest-lambda.zip`. The script
  refuses to build if `node_modules` does not match `yarn.lock`.

- **The production table.** Using a read-only role, confirm that
  `report_digest_delivery` exists on the production database:
  `SHOW TABLES LIKE 'report_digest_delivery';`. If it does not, every run fails
  when it tries to claim the week.

## 0. SES: check, do not change

In **Amazon SES**:

1. **Identities.** `carpoolnu.com` (or `no-reply@carpoolnu.com`) shows
   _Verified_.
2. **Account dashboard.** The account has production access. In the sandbox,
   the shared inbox would also have to be a verified identity.
3. **Configuration → Email templates.** `AdminReportDigestTemplate` exists. If
   it does not, create it with:
   - **Name:** `AdminReportDigestTemplate`
   - **Subject:** `NUCarpool weekly report digest: {{windowLabelPlain}}`
   - **HTML and text parts:** copy them from the `AdminReportDigestTemplate`
     entry in [`scripts/emailtemplate.py`](../../scripts/emailtemplate.py),
     replacing `%(base)s` with `https://www.carpoolnu.com`.

## 1. SNS topic for alarms

**Amazon SNS → Topics → Create topic**

| Field        | Value                            |
| ------------ | -------------------------------- |
| Type         | Standard                         |
| Name         | `nucarpool-report-digest-alarms` |
| Display name | `NUCarpool report digest`        |

Then **Create subscription** with protocol **Email** and your address, and
**click the confirmation link** SNS sends. Until you do, no alarm in this stack
can reach anyone.

## 2. SQS dead-letter queue

**Amazon SQS → Create queue**

| Field                    | Value                                        |
| ------------------------ | -------------------------------------------- |
| Type                     | Standard                                     |
| Name                     | `nucarpool-report-digest-dlq`                |
| Message retention period | 14 days                                      |
| Encryption               | Keep the default (SSE-SQS, an SQS-owned key) |

A customer-managed KMS key would also need a key policy that lets EventBridge
Scheduler use it. Keep the default.

## 3. IAM role for the function

**IAM → Roles → Create role**

1. Trusted entity: **AWS service → Lambda**.
2. Attach the managed policy **AWSLambdaBasicExecutionRole** (CloudWatch Logs).
3. Name it `nucarpool-report-digest-send-role`.
4. Open the role, **Add permissions → Create inline policy → JSON**, and paste:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "ses:SendTemplatedEmail",
      "Resource": "*",
      "Condition": {
        "StringEquals": { "ses:FromAddress": "no-reply@carpoolnu.com" },
        "ForAllValues:StringEqualsIgnoreCase": {
          "ses:Recipients": ["NUCarpool@northeastern.edu"]
        }
      }
    }
  ]
}
```

Name the policy `send-report-digest`. The two conditions mean the role can
send only from `no-reply@carpoolnu.com`, and only when every recipient is the
shared inbox (SCRUM-818). The `Resource` stays `"*"`, because SES authorises a
send against the identity and the conditions are what narrow it.

## 4. Log group

**CloudWatch → Log groups → Create log group**

| Field     | Value                                      |
| --------- | ------------------------------------------ |
| Name      | `/aws/lambda/nucarpool-report-digest-send` |
| Retention | 1 year (365 days)                          |

Create it before the first invocation. Otherwise Lambda creates it with no
expiry, and you would have to set the retention afterwards.

## 5. Lambda function

**Lambda → Create function → Author from scratch**

| Field          | Value                                                        |
| -------------- | ------------------------------------------------------------ |
| Name           | `nucarpool-report-digest-send`                               |
| Runtime        | **Node.js 22.x**                                             |
| Architecture   | **x86_64** (the package ships only the x86_64 Prisma engine) |
| Execution role | Use an existing role: `nucarpool-report-digest-send-role`    |

After it is created:

- **Code → Upload from → .zip file:** `report-digest-lambda.zip`.
- **Code → Runtime settings → Edit → Handler:** `index.handler`.
- **Configuration → General configuration:** memory **512 MB**, timeout
  **2 min 0 sec**.
- **Configuration → Environment variables:**

  | Key                       | Value                                                                                              |
  | ------------------------- | -------------------------------------------------------------------------------------------------- |
  | `DATABASE_URL`            | The production connection string, with `connection_limit=1` added to its query string (`&` or `?`) |
  | `NEXT_PUBLIC_ENV`         | `production`                                                                                       |
  | `REPORT_DIGEST_RECIPIENT` | `NUCarpool@northeastern.edu`                                                                       |
  | `NODE_OPTIONS`            | `--enable-source-maps`                                                                             |
  | `REGION_AWS`              | Only if SES is in a different region from the function; otherwise leave it out                     |

  The function refuses to start if `NEXT_PUBLIC_ENV` is missing, or if
  `REPORT_DIGEST_RECIPIENT` is missing, is not exactly one address, or is not
  the shared inbox in production. Anyone who can read the function's
  configuration can read `DATABASE_URL`.

- **Configuration → Asynchronous invocation → Edit:**

  | Field                | Value                |
  | -------------------- | -------------------- |
  | Maximum age of event | **0 h 10 min 0 sec** |
  | Retry attempts       | **2**                |
  | Dead-letter queue    | None                 |

  This is what retries a run that throws. Scheduler invokes the function
  asynchronously, so its own retries only cover delivering the invocation. The
  **10-minute maximum age is a safety bound, not a tuning choice**: it keeps
  every retry inside the 15-minute delivery-claim lease, so a retry after a
  send whose outcome is unknown meets `held_by_another_run` instead of mailing
  the inbox a second time. Do not raise it above 14 minutes.

- No VPC, no function URL, no other triggers.

## 6. EventBridge Scheduler schedule

**Amazon EventBridge → Scheduler → Schedules → Create schedule**

1. **Name:** `nucarpool-report-digest-weekly`, group `default`.
2. **Schedule pattern:** Recurring schedule, **Cron-based schedule**:

   | Minutes | Hours | Day of month | Month | Day of the week | Year |
   | ------- | ----- | ------------ | ----- | --------------- | ---- |
   | `0`     | `12`  | `?`          | `*`   | `MON`           | `*`  |

   That is `cron(0 12 ? * MON *)`: Monday 12:00 UTC, which is 08:00 in Boston in
   summer and 07:00 in winter.

3. **Time zone:** **UTC**. **Flexible time window:** **Off**. No start or end
   date.
4. **Target:** AWS Lambda **Invoke** → `nucarpool-report-digest-send`.
   **Payload:** `{}`.
5. **Settings:**
   - **Schedule state: turn it off (Disabled).** The template's default is
     `DISABLED` too. The schedule is armed in testing step 6, after the
     function has been checked.
   - **Action after schedule completion:** None.
   - **Retry policy:** on, **maximum age of event 1 hour**, **retry attempts 3**.
   - **Dead-letter queue:** select `nucarpool-report-digest-dlq`.
   - **Encryption:** default.
   - **Permissions:** **Create new role for this schedule**. The console grants
     it `lambda:InvokeFunction` on the function and `sqs:SendMessage` on the
     queue.

## 7. CloudWatch alarms

**CloudWatch → Alarms → Create alarm → Select metric.** For each alarm, under
**Notification**, choose _In alarm_ → `nucarpool-report-digest-alarms`.

| Name                                    | Metric                                                                                     | Statistic, period  | Condition                | Datapoints     | Missing data                  |
| --------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------ | ------------------------ | -------------- | ----------------------------- |
| `nucarpool-report-digest-failed`        | Lambda → By function name → `nucarpool-report-digest-send` → `Errors`                      | Sum, 5 minutes     | Greater/Equal than **1** | 1 out of 1     | Treat as good (not breaching) |
| `nucarpool-report-digest-dead-lettered` | SQS → Queue metrics → `nucarpool-report-digest-dlq` → `ApproximateNumberOfMessagesVisible` | Maximum, 5 minutes | Greater than **0**       | 1 out of 1     | Treat as good (not breaching) |
| `nucarpool-report-digest-missed`        | Lambda → By function name → `nucarpool-report-digest-send` → `Invocations`                 | Sum, **1 day**     | Lower than **1**         | **7 out of 7** | **Treat as bad (breaching)**  |

- **The missed-run alarm is 7 of 7 one-day periods, not 8.** CloudWatch refuses
  an alarm that evaluates more than seven days, and seven is also the weekly
  cadence. Treating missing data as bad is the whole mechanism: Lambda
  publishes nothing when nothing invokes it.
- **Create the missed-run alarm last** (testing step 6). Created before the
  function has run, it goes straight into ALARM.
- **The dead-letter alarm stays in ALARM until the message is deleted** from
  the queue. Read the message, fix the cause, then delete it.

## Testing, in order

The **Test** button in the Lambda console invokes the function synchronously,
so Lambda's async retries never apply to a console test. Nothing below runs
until you press it.

### 1. Read-only checks on production

With a read-only role:

```sql
SHOW TABLES LIKE 'report_digest_delivery';
SELECT window_start, status, attempt_count, sent_at
FROM report_digest_delivery ORDER BY window_start DESC LIMIT 5;
```

The digest no longer reads the admin roster, so there is no roster to check.

### 2. A load test with no side effects

Test event: `{"week": 1}`. The payload is refused before the database or SES is
touched, which proves that the package loads, the handler path is right, and
all three required variables passed validation.

Expected response:

```json
{
  "errorType": "Error",
  "errorMessage": "the \"week\" field must be a string like 2026-09-28; received number."
}
```

Expected log line: `ERROR Invoke Error {"errorType":"Error","errorMessage":"the \"week\" field must be a string ...`

The failure increments `Errors`, so if the `-failed` alarm already exists you
get its email. That proves the alarm → SNS → inbox chain end to end.

If the response names `NEXT_PUBLIC_ENV` or `REPORT_DIGEST_RECIPIENT` instead,
fix the environment variables. The function refused to start.

### 3. Production acceptance: one real email to the shared inbox

This sends one real digest to `NUCarpool@northeastern.edu` and writes one row.
Test event: `{}` **only**.

Expected response:

```json
{
  "status": "sent",
  "attempt": 1,
  "window": { "start": "…", "end": "…" },
  "windowLabel": "23 Nov – 29 Nov 2026",
  "summary": { "reportCount": 0, "…": "…" },
  "recipientCount": 1
}
```

Expected logs, in order:

- `INFO Report digest accepted by SES { windowStart: '…', messageId: '…' }`
- `INFO Report digest sent { window: '…', attempt: 1, reportCount: N, recipientCount: 1 }`

If step 1 showed last week already `SENT`, the response is `already_sent` and
nothing is sent. That is fine.

### 4. The duplicate guard

Run the same `{}` test again. Expected:
`{"status":"skipped", …, "reason":"already_sent"}`, no second email, and still
one row for the week. A second email here is a genuine failure: stop, and do not
arm the schedule.

### 5. The Scheduler path, with no email

Create a **one-time** schedule a few minutes ahead (`at(...)`), with the same
target and payload `{}`, and **Action after schedule completion: Delete**. The
week is already `SENT`, so the run can only skip. This proves the schedule's
role can invoke the function. Expect one `Report digest skipped … already_sent`
log line and an empty dead-letter queue.

### 6. Arm it

Edit `nucarpool-report-digest-weekly` and set the schedule state to
**Enabled**. Then create the `-missed` alarm.

### 7. The first Monday

After 12:00 UTC, the log group should show one `Report digest sent` line, and
`report_digest_delivery` should have a new `SENT` row. Record the result on
SCRUM-626.

## What the errors mean

Every failure message names the week, the outcome, and — where it is safe — the
exact payload that resends it.

| Message starts with                                   | What happened                                                         | What to do                                                                                       |
| ----------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `The digest for … was not sent: SES refused it`       | `send_failed`; the claim was released                                 | Fix the cause, then invoke with the `{"week": …}` payload in the message                         |
| `SES did not confirm whether it accepted`             | `delivery_unknown`; the claim is kept for 15 minutes                  | Check the shared inbox first. Resend only if it did not arrive, and only after the claim expires |
| `The digest for … was sent but could not be recorded` | `state_not_recorded`; SES accepted it                                 | **Do not resend.** The log line `Report digest accepted by SES` carries the `messageId`          |
| `REPORT_DIGEST_RECIPIENT …`                           | The function refused to start                                         | Set it to `NUCarpool@northeastern.edu` in production                                             |
| `Missing environment variables … NEXT_PUBLIC_ENV`     | The function refused to start                                         | Set `NEXT_PUBLIC_ENV`                                                                            |
| `--week … is in a week that has not ended`            | A `week` payload named the current or a future week                   | Name a date in a completed week                                                                  |
| `TemplateDoesNotExist`                                | The SES template is missing                                           | Step 0                                                                                           |
| `AccessDenied … ses:SendTemplatedEmail`               | The role's inline policy does not match the From address or recipient | Check step 3                                                                                     |

**Next Monday's run will not resend a failed week**, because each scheduled run
covers the week that just ended. Lambda retries a failed run twice within a few
minutes. After that, resending is a manual invocation with the payload the
error names.

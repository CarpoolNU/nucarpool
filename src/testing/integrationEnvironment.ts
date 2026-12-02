/**
 * Keeps the developer's `.env` out of the integration suite's test workers.
 *
 * Requiring `@prisma/client` runs dotenv against the repository's `.env`, and
 * so does every `new PrismaClient()`; Prisma 4 has no switch for either.
 * `globalSetup` does both in Jest's parent process, and the workers inherit
 * that process's environment - so before this existed, every `.env` value
 * reached them, `jest.setup.env.js` (which never overwrites) kept them, and a
 * local run disagreed with CI, which has no `.env`. The visible case was
 * `NEXT_PUBLIC_ENV=staging` turning on the gmail-only rule and failing
 * seventeen email tests (SCRUM-778); the invisible one was real AWS and Azure
 * credentials in the workers' environment.
 *
 * **Imports nothing**, and must not start to: it has to run before anything
 * that reaches Prisma, or the snapshot would already contain `.env`.
 *
 * What this does not cover: each worker requires `@prisma/client` again, in
 * its own module registry, and dotenv runs again there. By then
 * `jest.setup.env.js` has given every envsafe-validated variable its CI
 * placeholder, and dotenv never overwrites, so those stay as CI has them. The
 * variables in `.env` that the env contract does not name still arrive that
 * way; none is read by a database suite today.
 */

/**
 * Variables `.env` may supply that the workers still need.
 *
 * `TEST_DATABASE_URL` is the suite's own input, and `src/server/db/README.md`
 * tells developers to keep it in `.env`. Each worker re-checks it through the
 * guard before connecting, so removing it would fail every suite.
 */
export const CARRIED_OVER_FROM_DOTENV: ReadonlySet<string> = new Set([
  "TEST_DATABASE_URL",
]);

/**
 * Runs `setup`, then puts `env` back to what it was before, except for
 * {@link CARRIED_OVER_FROM_DOTENV}. Returns the names it removed or restored.
 *
 * `.env` stays visible *while* `setup` runs, on purpose: the guard compares
 * `TEST_DATABASE_URL` with the developer's real `DATABASE_URL` there, and
 * `globalSetup` refusing a target is what stops the workers from starting.
 *
 * Restores in `finally`, so a failed setup leaves the environment clean too.
 * A value that changed rather than appeared is put back as well: dotenv never
 * overwrites, but its expansion step can rewrite a value containing `$`.
 */
export const withoutDotenvLeak = async (
  env: NodeJS.ProcessEnv,
  setup: () => Promise<void>,
): Promise<string[]> => {
  const before: NodeJS.ProcessEnv = { ...env };
  const reverted: string[] = [];

  try {
    await setup();
  } finally {
    const keys = new Set([...Object.keys(before), ...Object.keys(env)]);
    for (const key of keys) {
      if (CARRIED_OVER_FROM_DOTENV.has(key) || env[key] === before[key]) {
        continue;
      }

      if (before[key] !== undefined) {
        env[key] = before[key];
      } else {
        delete env[key];
      }
      reverted.push(key);
    }
  }

  return reverted;
};

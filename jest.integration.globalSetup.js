"use strict";

/**
 * `globalSetup` for the integration suite.
 *
 * A thin shim on purpose: the logic is in TypeScript, where it is type checked
 * by `yarn tsc` and linted by `yarn lint`, and this file only reaches it.
 *
 * Note what is *not* available here. Jest does not apply `setupFiles` to
 * `globalSetup`, so the envsafe placeholders from `jest.setup.env.js` are
 * absent and `process.env` holds only the real environment. That is correct
 * for this file's purpose - the target has to come from the shell or from CI,
 * never from a test default - and it is why the harness must not import
 * anything that validates `serverEnv` at module scope.
 *
 * It does not stay that way by itself. Requiring the harness loads
 * `@prisma/client`, which reads `.env` into this process, and the test workers
 * inherit this process's environment. `withoutDotenvLeak` undoes that once
 * setup is over, so a local run's workers start from the shell's environment
 * as CI's do (SCRUM-778). It is required first, and the harness inside it,
 * because the snapshot has to be taken before Prisma is.
 */

module.exports = async () => {
  const { withoutDotenvLeak } = require("./src/testing/integrationEnvironment");

  const reverted = await withoutDotenvLeak(process.env, async () => {
    const {
      prepareIntegrationDatabase,
    } = require("./src/testing/integrationDatabase");

    await prepareIntegrationDatabase();
  });

  if (reverted.length > 0) {
    console.log(
      `[integration-db] kept ${reverted.length} variable(s) loaded from .env ` +
        `out of the test workers`,
    );
  }
};

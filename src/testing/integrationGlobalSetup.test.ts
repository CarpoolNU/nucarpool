/**
 * The integration `globalSetup` must not hand the developer's `.env` to the
 * test workers (SCRUM-778).
 *
 * Requiring `@prisma/client` runs dotenv against the repository's `.env`, and
 * so does every `new PrismaClient()`. `globalSetup` does both, in Jest's
 * parent process, and the workers inherit that process's environment. Before
 * the fix, a local run therefore saw `NEXT_PUBLIC_ENV=staging` and every other
 * `.env` value, while CI - which has no `.env` - saw the envsafe placeholders,
 * and seventeen email tests failed locally only.
 *
 * The harness is replaced here by a stand-in that writes to `process.env` the
 * way Prisma does: once when the module is loaded, and again while the
 * database is prepared. A real `.env` cannot be used, because CI has none and
 * this test has to mean something there.
 */

type PreparedWith = Record<string, string | undefined>;

const HARNESS = "./integrationDatabase";

/** Values the stand-in "loads from .env", keyed by variable. */
const FROM_DOTENV_AT_LOAD = {
  NEXT_PUBLIC_ENV: "staging",
  SCRUM778_DOTENV_ONLY: "from-dotenv",
};
const FROM_DOTENV_IN_CONSTRUCTOR = "SCRUM778_DOTENV_CONSTRUCTOR";

let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  // `globalSetup` reports how many variables it kept out; not asserted here.
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  savedEnv = { ...process.env };
  // The shell this suite simulates has neither, as in CI. `jest.setup.env.js`
  // gives this process a placeholder `NEXT_PUBLIC_ENV`, which is removed so
  // the stand-in's "staging" is what dotenv would really have written.
  delete process.env.NEXT_PUBLIC_ENV;
  delete process.env.TEST_DATABASE_URL;
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, savedEnv);
});

/**
 * Runs the real `globalSetup` against the stand-in harness, and returns what
 * `prepareIntegrationDatabase` could see while it ran.
 */
const runGlobalSetup = async (
  options: { prepareFails?: boolean; dotenvTestDatabaseUrl?: string } = {},
): Promise<PreparedWith> => {
  const seen: PreparedWith = {};

  await jest.isolateModulesAsync(async () => {
    jest.doMock(HARNESS, () => {
      // Module load: what requiring `@prisma/client` does.
      for (const [key, value] of Object.entries(FROM_DOTENV_AT_LOAD)) {
        if (process.env[key] === undefined) {
          process.env[key] = value;
        }
      }
      if (
        options.dotenvTestDatabaseUrl !== undefined &&
        process.env.TEST_DATABASE_URL === undefined
      ) {
        process.env.TEST_DATABASE_URL = options.dotenvTestDatabaseUrl;
      }

      return {
        prepareIntegrationDatabase: async () => {
          // Construction: what `new PrismaClient()` does again.
          process.env[FROM_DOTENV_IN_CONSTRUCTOR] ??= "from-dotenv";
          seen.NEXT_PUBLIC_ENV = process.env.NEXT_PUBLIC_ENV;
          seen.SCRUM778_DOTENV_ONLY = process.env.SCRUM778_DOTENV_ONLY;
          if (options.prepareFails) {
            throw new Error("stand-in: database unreachable");
          }
        },
      };
    });

    const globalSetup =
      require("../../jest.integration.globalSetup") as () => Promise<void>;
    await globalSetup();
  });

  return seen;
};

describe("jest.integration.globalSetup keeps .env out of the test workers", () => {
  it("removes every variable that loading the harness added", async () => {
    await runGlobalSetup();

    expect(process.env.NEXT_PUBLIC_ENV).toBeUndefined();
    expect(process.env.SCRUM778_DOTENV_ONLY).toBeUndefined();
  });

  it("removes a variable added while the database was prepared", async () => {
    await runGlobalSetup();

    expect(process.env[FROM_DOTENV_IN_CONSTRUCTOR]).toBeUndefined();
  });

  it("removes them when preparing the database fails, too", async () => {
    await expect(runGlobalSetup({ prepareFails: true })).rejects.toThrow(
      "stand-in: database unreachable",
    );

    expect(process.env.NEXT_PUBLIC_ENV).toBeUndefined();
    expect(process.env[FROM_DOTENV_IN_CONSTRUCTOR]).toBeUndefined();
  });

  it("leaves them visible while the database is prepared", async () => {
    // The guard compares TEST_DATABASE_URL against the developer's own
    // DATABASE_URL in this phase; hiding `.env` here would weaken it.
    const seen = await runGlobalSetup();

    expect(seen.NEXT_PUBLIC_ENV).toBe("staging");
    expect(seen.SCRUM778_DOTENV_ONLY).toBe("from-dotenv");
  });

  it("never touches a variable the shell had already set", async () => {
    process.env.NEXT_PUBLIC_ENV = "development";

    await runGlobalSetup();

    expect(process.env.NEXT_PUBLIC_ENV).toBe("development");
  });

  it("carries over a TEST_DATABASE_URL that came from .env", async () => {
    // `src/server/db/README.md` tells developers to put it there, and the
    // workers need it: each one re-checks the target before connecting.
    const url = "mysql://root:pw@127.0.0.1:3306/nucarpool_test";

    await runGlobalSetup({ dotenvTestDatabaseUrl: url });

    expect(process.env.TEST_DATABASE_URL).toBe(url);
  });
});

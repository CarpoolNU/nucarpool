import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";

/**
 * Every installed `@trpc/*` package has to be the same release.
 *
 * tRPC peer-pins its packages to one another at exact versions:
 * `@trpc/react-query@11.36.7` and `@trpc/tanstack-react-query@11.36.7` each
 * ask for `@trpc/client` and `@trpc/server` at exactly `11.36.7`. Yarn
 * Classic only warns when a peer is unmet, so a split tree installs, builds
 * and passes every check.
 *
 * And it splits on its own. npm marks `@trpc/react-query` deprecated from
 * 11.29.0 on, and the weekly Dependabot `trpc` group PRs since then have
 * moved client, next and server and left react-query behind. SCRUM-763
 * realigned the four by hand; PR #696 split them again a week later, and
 * SCRUM-846 found `main` running react-query 11.29.7 against 11.32.2.
 * (`@trpc/next` was the fourth then; SCRUM-852 removed it.)
 *
 * This file turns that into a red check on the Dependabot branch itself.
 *
 * The checks that matter read the installed tree, not `package.json`. The
 * manifest is what a reviewer sees; the installed tree is what the app runs.
 * A caret range can be satisfied by a lockfile entry pointing anywhere inside
 * it, and a plain `yarn install` after editing one range resolves it to the
 * newest release, which splits the pins from the other side.
 *
 * The installed list comes from `node_modules/@trpc` rather than from a
 * hard-coded set, so any `@trpc/*` package is held to the same version from
 * the moment it is installed. The declared list is spelled out by name
 * instead: a list read from disk that comes back short would make every
 * comparison below agree vacuously, and adding or removing a package should
 * mean editing it.
 */

const repoRoot = __dirname;
const scopeDir = join(repoRoot, "node_modules", "@trpc");

interface Manifest {
  name: string;
  version: string;
  peerDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const readManifest = (path: string): Manifest =>
  JSON.parse(readFileSync(path, "utf8")) as Manifest;

const rootManifest = readManifest(join(repoRoot, "package.json"));

/** Every `@trpc/*` package `package.json` asks for, by name. */
const declared = Object.keys({
  ...rootManifest.dependencies,
  ...rootManifest.devDependencies,
})
  .filter((name) => name.startsWith("@trpc/"))
  .sort();

/** Every `@trpc/*` package installed at the top of the tree, by manifest. */
const installed: Manifest[] = existsSync(scopeDir)
  ? readdirSync(scopeDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(scopeDir, entry.name, "package.json"))
      .filter((path) => existsSync(path))
      .map(readManifest)
      .sort((a, b) => a.name.localeCompare(b.name))
  : [];

const installedVersion = new Map(installed.map((m) => [m.name, m.version]));

/**
 * `{ name: value }` mapped onto `{ name: reference }`, for an assertion whose
 * diff names exactly the packages that disagree with the reference.
 *
 * The reference is `@trpc/server`, the one package every other `@trpc/*`
 * peer-requires. It is a choice of what to print, not a claim that the server
 * is right: a failure means the four disagree, whichever side is stale.
 */
const allAs = (
  values: Record<string, string | undefined>,
): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.keys(values).map((name) => [name, values["@trpc/server"]]),
  );

describe("the tRPC packages", () => {
  it("are the four this app is built on", () => {
    // `src/utils/trpc.ts` mounts two React integrations side by side while
    // SCRUM-850 moves call sites from one to the other: the classic
    // `@trpc/react-query` and its replacement `@trpc/tanstack-react-query`,
    // both over `@trpc/client`. The last part of that migration drops
    // `@trpc/react-query`, and should come with an edit to this line.
    expect(declared).toEqual([
      "@trpc/client",
      "@trpc/react-query",
      "@trpc/server",
      "@trpc/tanstack-react-query",
    ]);
  });

  it("are all installed", () => {
    expect(declared.filter((name) => !installedVersion.has(name))).toEqual([]);
  });

  it("are all installed at one version", () => {
    // The assertion SCRUM-846 is about.
    const versions = Object.fromEntries(
      installed.map((m) => [m.name, m.version]),
    );

    expect(versions).toEqual(allAs(versions));
  });

  it("are all declared with one range", () => {
    // Implied by the check above once the lockfile is consistent, and here
    // for its message: on a Dependabot branch that skipped a package, this
    // names the line in `package.json` to edit.
    const ranges = Object.fromEntries(
      declared.map((name) => [
        name,
        rootManifest.dependencies?.[name] ??
          rootManifest.devDependencies?.[name],
      ]),
    );

    expect(ranges).toEqual(allAs(ranges));
  });
});

describe.each(installed.map((m) => [m.name, m] as const))(
  "the installed %s",
  (_name, manifest) => {
    const trpcPeers = Object.entries(manifest.peerDependencies ?? {}).filter(
      ([peer]) => peer.startsWith("@trpc/"),
    );

    if (trpcPeers.length === 0) {
      return;
    }

    it("has every @trpc peer installed at exactly the pinned version", () => {
      // The contract tRPC itself states, checked directly rather than
      // inferred from the versions agreeing. It compares strings, because
      // tRPC 11 pins its siblings exactly (11.29.7 and 11.36.7 both do). A
      // release that
      // switches to a range fails here on purpose, so whoever meets it
      // decides whether this file's premise still holds.
      const unmet = trpcPeers
        .map(([peer, wanted]) => ({
          peer,
          wanted,
          installed: installedVersion.get(peer),
        }))
        .filter(({ wanted, installed }) => installed !== wanted);

      expect(unmet).toEqual([]);
    });
  },
);

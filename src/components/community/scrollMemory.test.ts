import {
  entryBeingLeft,
  historyEntryKey,
  readScrollTop,
  saveScrollTop,
  scrollStorageKey,
} from "./scrollMemory";

/**
 * The save-and-restore helpers behind Community's Back position (SCRUM-798).
 * The hook that calls them, and the feed that opts in, are covered in
 * `feedScrollRestore.test.tsx`.
 */

/** A `Storage` backed by a Map. Only the two methods the helpers use. */
const memoryStorage = () => {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
};

const FEED = { key: "k1", asPath: "/community" };

describe("historyEntryKey", () => {
  it("reads the key Next's router writes into history.state", () => {
    expect(
      historyEntryKey({ __N: true, key: "k1", as: "/community", url: "" }),
    ).toBe("k1");
  });

  it.each([
    ["no state", null],
    ["a non-object", "k1"],
    ["a state without a key", { __N: true, as: "/community" }],
    ["an empty key", { key: "" }],
    ["a non-string key", { key: 7 }],
  ])("is null for %s", (_label, state) => {
    expect(historyEntryKey(state)).toBeNull();
  });
});

describe("scrollStorageKey", () => {
  it("separates two entries at the same URL", () => {
    expect(scrollStorageKey(FEED)).not.toBe(
      scrollStorageKey({ ...FEED, key: "k2" }),
    );
  });

  // `router.replace` keeps the entry's key, so the thread's delete flow turns
  // `/community/45` into `/community` under one key. The feed must not inherit
  // the thread's position.
  it("separates one entry before and after a replace", () => {
    expect(scrollStorageKey(FEED)).not.toBe(
      scrollStorageKey({ ...FEED, asPath: "/community/45" }),
    );
  });
});

describe("saveScrollTop and readScrollTop", () => {
  it("round-trips a position", () => {
    const storage = memoryStorage();
    saveScrollTop(storage, FEED, 2400);
    expect(readScrollTop(storage, FEED)).toBe(2400);
  });

  it("rounds a fractional position", () => {
    const storage = memoryStorage();
    saveScrollTop(storage, FEED, 2400.6);
    expect(readScrollTop(storage, FEED)).toBe(2401);
  });

  it("finds nothing for an entry that was never left", () => {
    const storage = memoryStorage();
    saveScrollTop(storage, FEED, 2400);
    expect(readScrollTop(storage, { ...FEED, key: "k2" })).toBeNull();
  });

  it("keeps zero as a position rather than reading it as absent", () => {
    const storage = memoryStorage();
    saveScrollTop(storage, FEED, 0);
    expect(readScrollTop(storage, FEED)).toBe(0);
  });

  it.each(["", "  ", "abc", "-5", "Infinity", "NaN"])(
    "treats a stored %p as absent",
    (raw) => {
      const storage = memoryStorage();
      storage.map.set(scrollStorageKey(FEED), raw);
      expect(readScrollTop(storage, FEED)).toBeNull();
    },
  );

  // A listener that throws from `routeChangeStart` aborts the navigation, so
  // a full or disabled `sessionStorage` must cost the position and nothing
  // more.
  it("swallows a storage that refuses the write", () => {
    const storage = {
      setItem: () => {
        throw new DOMException("QuotaExceededError");
      },
    };
    expect(() => saveScrollTop(storage, FEED, 100)).not.toThrow();
  });

  it("reads a storage that throws as nothing saved", () => {
    const storage = {
      getItem: (): string | null => {
        throw new DOMException("SecurityError");
      },
    };
    expect(readScrollTop(storage, FEED)).toBeNull();
  });
});

describe("entryBeingLeft", () => {
  const nextState = (key: string, as: string) => ({
    __N: true,
    key,
    as,
    url: as,
    options: {},
  });

  // A link or `router.push`: Next writes history after `routeChangeStart`, so
  // `history.state` is still the feed's own entry.
  it("uses history.state while it still describes the page on screen", () => {
    expect(
      entryBeingLeft(nextState("k1", "/community"), {
        key: "k1",
        asPath: "/community",
      }),
    ).toEqual(FEED);
  });

  // The first page of a visit: the router's initial `replaceState` lands after
  // a promise, so the key captured at render can be missing or left over from
  // before a reload. `history.state` is the authority whenever it applies.
  it("prefers history.state's key over one captured before it was written", () => {
    expect(
      entryBeingLeft(nextState("fresh", "/community"), {
        key: null,
        asPath: "/community",
      }),
    ).toEqual({ key: "fresh", asPath: "/community" });
    expect(
      entryBeingLeft(nextState("fresh", "/community"), {
        key: "stale",
        asPath: "/community",
      }),
    ).toEqual({ key: "fresh", asPath: "/community" });
  });

  // Back from the feed to a thread: the browser has already moved
  // `history.state` to the thread by the time `routeChangeStart` fires. Filing
  // the feed's position under the thread's key is the bug this guards.
  it("uses the key captured at render once history has moved on", () => {
    expect(
      entryBeingLeft(nextState("k0", "/community/45"), {
        key: "k1",
        asPath: "/community",
      }),
    ).toEqual(FEED);
  });

  it("is null when neither source has a key", () => {
    expect(
      entryBeingLeft(null, { key: null, asPath: "/community" }),
    ).toBeNull();
    expect(
      entryBeingLeft(nextState("k0", "/community/45"), {
        key: null,
        asPath: "/community",
      }),
    ).toBeNull();
  });
});

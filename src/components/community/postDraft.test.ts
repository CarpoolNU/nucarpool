import {
  clearPostDraft,
  postDraftStorageKey,
  readPostDraft,
  savePostDraft,
  type PostDraft,
} from "./postDraft";

/**
 * The post composer's draft, as kept in `sessionStorage` (SCRUM-811). The hook
 * that drives it is exercised through the page in `composers.test.tsx`; these
 * pin the storage rules that page relies on.
 */

/** A `Storage` stand-in: the node project has no `window`. */
const memoryStorage = () => {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
};

const DRAFT: PostDraft = {
  categorySlug: "rides",
  title: "Splitting a Zipcar",
  content: "Anyone heading to Waltham?",
};

describe("postDraftStorageKey", () => {
  it("keeps one draft per handle, so the next person on a tab sees none", () => {
    expect(postDraftStorageKey("avery")).not.toBe(postDraftStorageKey("riley"));
  });
});

describe("savePostDraft and readPostDraft", () => {
  it("round-trips a draft", () => {
    const storage = memoryStorage();
    savePostDraft(storage, "avery", DRAFT);

    expect(readPostDraft(storage, "avery")).toEqual(DRAFT);
  });

  it("does not hand one handle's draft to another", () => {
    const storage = memoryStorage();
    savePostDraft(storage, "avery", DRAFT);

    expect(readPostDraft(storage, "riley")).toBeNull();
  });

  it("keeps a draft over a length limit, since losing it is worse", () => {
    const storage = memoryStorage();
    const long = { ...DRAFT, content: "x".repeat(50_000) };
    savePostDraft(storage, "avery", long);

    expect(readPostDraft(storage, "avery")).toEqual(long);
  });

  it("removes the stored draft once title and body are both blank", () => {
    const storage = memoryStorage();
    savePostDraft(storage, "avery", DRAFT);
    savePostDraft(storage, "avery", {
      categorySlug: "rides",
      title: "  ",
      content: "\n",
    });

    expect(storage.items.size).toBe(0);
  });

  it("does not store a category on its own: that is not a draft", () => {
    const storage = memoryStorage();
    savePostDraft(storage, "avery", {
      categorySlug: "rides",
      title: "",
      content: "",
    });

    expect(storage.items.size).toBe(0);
  });

  it("never throws when storage refuses a write", () => {
    const storage = {
      ...memoryStorage(),
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };

    expect(() => savePostDraft(storage, "avery", DRAFT)).not.toThrow();
  });
});

describe("readPostDraft on what it cannot trust", () => {
  // Any script on the origin can write `sessionStorage`.
  it.each([
    ["not JSON", "{"],
    ["not an object", '"a string"'],
    ["null", "null"],
    ["a field that is not a string", '{"categorySlug":"rides","title":1}'],
  ])("treats %s as no draft", (_label, raw) => {
    const storage = memoryStorage();
    storage.setItem(postDraftStorageKey("avery"), raw);

    expect(readPostDraft(storage, "avery")).toBeNull();
  });

  it("treats a missing field as empty rather than discarding the rest", () => {
    const storage = memoryStorage();
    storage.setItem(postDraftStorageKey("avery"), '{"content":"Half a post"}');

    expect(readPostDraft(storage, "avery")).toEqual({
      categorySlug: "",
      title: "",
      content: "Half a post",
    });
  });

  it("never throws when storage refuses a read", () => {
    const storage = {
      ...memoryStorage(),
      getItem: () => {
        throw new Error("SecurityError");
      },
    };

    expect(readPostDraft(storage, "avery")).toBeNull();
  });
});

describe("clearPostDraft", () => {
  it("removes only that handle's draft", () => {
    const storage = memoryStorage();
    savePostDraft(storage, "avery", DRAFT);
    savePostDraft(storage, "riley", DRAFT);
    clearPostDraft(storage, "avery");

    expect(readPostDraft(storage, "avery")).toBeNull();
    expect(readPostDraft(storage, "riley")).toEqual(DRAFT);
  });
});

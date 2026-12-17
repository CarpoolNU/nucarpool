import {
  correctStoredDirectoryName,
  fromDirectoryOrder,
} from "./directoryName";

/**
 * SCRUM-870. Northeastern's directory writes staff display names surname
 * first — `Cho, Jonathan` — and the Azure AD `name` claim carries that form
 * into `User.name` unchanged. Every ADMIN and MANAGER signs in with a staff
 * account, so every one of them saw their own name backwards.
 */
describe("fromDirectoryOrder", () => {
  it("puts the given name first when the directory wrote the surname first", () => {
    expect(fromDirectoryOrder("Cho, Jonathan")).toBe("Jonathan Cho");
  });

  it("keeps every word of a multi-word given name or surname", () => {
    expect(fromDirectoryOrder("Van der Berg, Anna Marie")).toBe(
      "Anna Marie Van der Berg",
    );
  });

  it("tolerates missing or extra whitespace around the comma", () => {
    expect(fromDirectoryOrder("Cho,Jonathan")).toBe("Jonathan Cho");
    expect(fromDirectoryOrder("  Cho ,   Jonathan  ")).toBe("Jonathan Cho");
  });

  it("does not change letter case: it reorders, it does not rewrite", () => {
    expect(fromDirectoryOrder("cho, Jonathan")).toBe("Jonathan cho");
  });

  it("leaves a name with no comma exactly as it was — the student case", () => {
    expect(fromDirectoryOrder("Jonathan Cho")).toBe("Jonathan Cho");
  });

  it.each(["Smith, Jr.", "John Smith, Jr", "Jane Doe, PhD", "Ray Lee, III"])(
    "leaves %s alone, because what follows the comma is a suffix",
    (name) => {
      expect(fromDirectoryOrder(name)).toBe(name);
    },
  );

  it("leaves a name with more than one comma alone rather than guess", () => {
    expect(fromDirectoryOrder("Cho, Jonathan, Jr.")).toBe("Cho, Jonathan, Jr.");
  });

  it("leaves a name alone when either side of the comma is empty", () => {
    expect(fromDirectoryOrder("Cho,")).toBe("Cho,");
    expect(fromDirectoryOrder(", Jonathan")).toBe(", Jonathan");
  });

  it("passes null, undefined and the empty string through", () => {
    expect(fromDirectoryOrder(null)).toBeNull();
    expect(fromDirectoryOrder(undefined)).toBeUndefined();
    expect(fromDirectoryOrder("")).toBe("");
  });
});

describe("correctStoredDirectoryName", () => {
  const clientStub = () => {
    const update = jest.fn(async () => ({}));
    return {
      update,
      client: { user: { update } } as unknown as Parameters<
        typeof correctStoredDirectoryName
      >[0],
    };
  };

  it("rewrites a stored surname-first name on the signing-in user's own row", async () => {
    // NextAuth writes `name` only when it creates the user, so an account
    // created before this fix keeps the comma form until something rewrites it.
    const { client, update } = clientStub();

    await correctStoredDirectoryName(client, {
      id: "staff-1",
      name: "Cho, Jonathan",
    });

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: "staff-1" },
      data: { name: "Jonathan Cho" },
    });
  });

  it("writes nothing when the stored name is already in reading order", async () => {
    // The common case — every student, and every staff account once corrected.
    // A sign-in must not cost a write it does not need.
    const { client, update } = clientStub();

    await correctStoredDirectoryName(client, {
      id: "student-1",
      name: "Jonathan Cho",
    });

    expect(update).not.toHaveBeenCalled();
  });

  it("writes nothing for a user with no name on record", async () => {
    const { client, update } = clientStub();

    await correctStoredDirectoryName(client, { id: "user-1", name: null });
    await correctStoredDirectoryName(client, { id: "user-2" });

    expect(update).not.toHaveBeenCalled();
  });
});

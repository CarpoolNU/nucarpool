import {
  parseDigestRecipient,
  REPORT_DIGEST_SHARED_INBOX,
} from "./reportDigestRecipient";

/**
 * Where the weekly digest may go (SCRUM-818).
 *
 * The digest is sent to one configured address and never to the admin roster.
 * Every refusal below happens before a run claims anything, so a misconfigured
 * deployment fails loudly instead of mailing somebody it should not.
 */

describe("the shared inbox", () => {
  it("is NUCarpool@northeastern.edu", () => {
    expect(REPORT_DIGEST_SHARED_INBOX).toBe("NUCarpool@northeastern.edu");
  });
});

describe("refuses a missing or malformed REPORT_DIGEST_RECIPIENT, whatever the environment", () => {
  it.each(["production", "staging", "development"] as const)(
    "refuses an unset value on %s",
    (env) => {
      expect(() => parseDigestRecipient(undefined, env)).toThrow(
        /REPORT_DIGEST_RECIPIENT is not set/,
      );
    },
  );

  it("refuses an empty value", () => {
    expect(() => parseDigestRecipient("", "production")).toThrow(
      /REPORT_DIGEST_RECIPIENT is not set/,
    );
  });

  /**
   * Exactly one plain address. A list would put more than one inbox in
   * `ToAddresses`; a display name or stray whitespace is a sign the value was
   * pasted from somewhere and is not what the operator thinks it is.
   */
  it.each([
    ["a bare word", "nucarpool"],
    ["no domain", "NUCarpool@"],
    ["no local part", "@northeastern.edu"],
    ["no top-level domain", "NUCarpool@northeastern"],
    ["two @ signs", "NUCarpool@@northeastern.edu"],
    ["a comma-separated list", "a@gmail.com,b@gmail.com"],
    ["a semicolon-separated list", "a@gmail.com;b@gmail.com"],
    ["a space-separated list", "a@gmail.com b@gmail.com"],
    ["a display name", "NUCarpool <NUCarpool@northeastern.edu>"],
    ["leading whitespace", " NUCarpool@northeastern.edu"],
    ["trailing whitespace", "NUCarpool@northeastern.edu "],
    ["a trailing newline", "NUCarpool@northeastern.edu\n"],
    ["a domain label starting with a hyphen", "a@-gmail.com"],
  ])("refuses %s", (_label, value) => {
    expect(() => parseDigestRecipient(value, "development")).toThrow(
      /REPORT_DIGEST_RECIPIENT must be exactly one email address/,
    );
  });

  it("refuses an address longer than 254 characters", () => {
    const long = `${"a".repeat(64)}@${"b".repeat(190)}.com`;
    expect(long.length).toBeGreaterThan(254);

    expect(() => parseDigestRecipient(long, "development")).toThrow(
      /exactly one email address/,
    );
  });

  it("does not echo a malformed value back into the error", () => {
    // The value is configuration rather than a secret, but an error message
    // that repeats whatever was pasted can carry more than an address.
    expect(() =>
      parseDigestRecipient("a@gmail.com,b@gmail.com", "development"),
    ).toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining("b@gmail.com"),
      }),
    );
  });
});

describe("production sends only to the shared inbox", () => {
  it("accepts the shared inbox", () => {
    expect(
      parseDigestRecipient("NUCarpool@northeastern.edu", "production"),
    ).toBe("NUCarpool@northeastern.edu");
  });

  it("accepts it in any letter case, and returns it as configured", () => {
    expect(
      parseDigestRecipient("nucarpool@Northeastern.EDU", "production"),
    ).toBe("nucarpool@Northeastern.EDU");
  });

  it.each([
    ["an individual admin", "someone@northeastern.edu"],
    ["a gmail address", "nucarpool.admin@gmail.com"],
    ["a look-alike domain", "NUCarpool@northeastern.edu.example.com"],
  ])("refuses %s", (_label, value) => {
    expect(() => parseDigestRecipient(value, "production")).toThrow(
      /production digest may only go to NUCarpool@northeastern.edu/,
    );
  });
});

describe("staging can never reach the production shared inbox", () => {
  it.each([
    ["exactly", "NUCarpool@northeastern.edu"],
    ["in another letter case", "nucarpool@NORTHEASTERN.edu"],
  ])("refuses the shared inbox spelled %s", (_label, value) => {
    expect(() => parseDigestRecipient(value, "staging")).toThrow(
      /staging must not send the digest to the production shared inbox/,
    );
  });

  it("refuses any other address staging may not mail", () => {
    expect(() =>
      parseDigestRecipient("someone@northeastern.edu", "staging"),
    ).toThrow(/staging may only send to gmail.com addresses/);
  });

  it("accepts a gmail.com address", () => {
    expect(parseDigestRecipient("nucarpool.staging@gmail.com", "staging")).toBe(
      "nucarpool.staging@gmail.com",
    );
  });
});

/**
 * `development` is the default a local checkout runs under, so it is held to
 * the same rule as staging where the shared inbox is concerned: only a
 * production deployment may reach it.
 */
describe("development", () => {
  it("accepts any other single valid address", () => {
    expect(parseDigestRecipient("dev@example.com", "development")).toBe(
      "dev@example.com",
    );
  });

  it("refuses the production shared inbox", () => {
    expect(() =>
      parseDigestRecipient("NUCarpool@northeastern.edu", "development"),
    ).toThrow(
      /development must not send the digest to the production shared inbox/,
    );
  });
});

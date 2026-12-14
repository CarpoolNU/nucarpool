/**
 * `useRequestHandlers` — the accept/reject gate.
 *
 * If `handleAcceptRequest` resolved `undefined` whether the acceptance had
 * happened or not, `MessagePanel.handleAccept` could not tell success from
 * refusal and would send the acceptance email and close the conversation
 * either way. A driver with no seats left would get a toast explaining the
 * refusal while the rider gets mail saying they were accepted into a carpool
 * that was never created, and `sendAcceptanceNotification` is deliberately
 * not rate limited, so that would be a real email to a real person.
 *
 * It returns the boolean these tests pin: `true` only once a group write has
 * landed. Everything that tells either party the acceptance happened now hangs
 * off that value, so "resolves `false`" is the assertion that no email is sent
 * and the conversation stays open, and "no success toast" is the assertion that
 * nothing on the accepter's own screen claims otherwise either.
 *
 * Every hook it calls is mocked - `useMutation`, `useQueryClient`, `useTRPC` -
 * as is `react-toastify`, so `useRequestHandlers` runs as a plain function
 * outside React and nothing here reaches the network. This is a node suite,
 * with no DOM for `renderHook`. The options proxy and client the hook reads
 * are the invalidation recorder's: a real `@trpc/tanstack-react-query` proxy,
 * so each mutation's options carry the real mutation key the mock below routes
 * on. The click-through itself needs a
 * browser and is not covered here.
 */

import { Permission, RequestStatus, Role, Status } from "@prisma/client";
import type { Request as PrismaRequest } from "@prisma/client";
import { CURRENT_TERMS_VERSION } from "./termsAcceptance";
import { useRequestHandlers } from "./requestHandlers";
import type { EnhancedPublicUser, User } from "./types";
import { toastSpies } from "../testing/toastStub";
import { recordInvalidations } from "../testing/invalidationRecorder";

type MutationOptions = {
  onSuccess?: (data: unknown, variables: unknown) => void;
  onError?: (error: unknown) => void;
};

/**
 * Stands in for one `useMutation` result.
 *
 * `mutateAsync` records its variables and, like react-query, runs `onSuccess` or
 * `onError` before settling. The reject path matters as much as the resolve one:
 * `handleRejectRequest` leaves its toast to `onError` and swallows the rejection
 * itself, so a stub that only threw would make that look silent when it is not.
 */
const mockMutation = () => {
  const variables: unknown[] = [];
  let rejection: unknown = null;
  let options: MutationOptions = {};
  let isPending = false;

  const mutateAsync = jest.fn(async (received: unknown) => {
    variables.push(received);
    if (rejection !== null) {
      options.onError?.(rejection);
      throw rejection;
    }
    options.onSuccess?.(undefined, received);
  });

  return {
    variables,
    mutateAsync,
    useMutation: (received: MutationOptions = {}) => {
      options = received;
      return { mutateAsync, isPending };
    },
    /** Make every subsequent write reject, the way a server refusal does. */
    rejectWith: (error: unknown) => {
      rejection = error;
    },
    setPending: (value: boolean) => {
      isPending = value;
    },
    reset: () => {
      variables.length = 0;
      rejection = null;
      options = {};
      isPending = false;
      mutateAsync.mockClear();
    },
  };
};

const mockDeleteRequest = mockMutation();
const mockEditGroup = mockMutation();
const mockCreateGroup = mockMutation();

jest.mock("./trpc", () => ({
  useTRPC: () => mockRecorder.trpc,
}));

/**
 * Routes each `useMutation` to its stand-in by the procedure path in the
 * mutation key the real options proxy built.
 */
jest.mock("@tanstack/react-query", () => {
  const byPath: Record<string, () => ReturnType<typeof mockMutation>> = {
    "user.requests.delete": () => mockDeleteRequest,
    "user.groups.edit": () => mockEditGroup,
    "user.groups.create": () => mockCreateGroup,
  };
  return {
    ...jest.requireActual("@tanstack/react-query"),
    useQueryClient: () => mockRecorder.queryClient,
    useMutation: (options: MutationOptions & { mutationKey: string[][] }) => {
      const route = byPath[options.mutationKey[0].join(".")];
      if (!route) throw new Error(`unexpected mutation ${options.mutationKey}`);
      return route().useMutation(options);
    },
  };
});

/**
 * `react-toastify/unstyled`, matching what the module under test imports.
 * `jest.mock` keys on the specifier, so mocking `"react-toastify"` here would
 * intercept nothing and let the real toast run - which is how these 11 tests
 * failed when the imports moved.
 */
jest.mock("react-toastify/unstyled", () =>
  require("../testing/toastStub").buildToastMock(),
);

/*
 * Read after the import section, by which point the factory above has run -
 * the module under test imports `toast`, so requiring it builds the stub.
 * Named locally because these two spies are referenced a dozen times below.
 */
const mockToastError = toastSpies().error;
const mockToastSuccess = toastSpies().success;

/**
 * Which caches were invalidated, recorded rather than declared.
 *
 * A fixture of named spies behind a literal `utils` tree, one per cache,
 * cannot fail on a cache missing from the set altogether - only on one it
 * named and got wrong. The proxy materialises any path instead, so the
 * fixture states nothing and the assertion states the whole set.
 */
const mockRecorder = recordInvalidations();

/*
 * Called as a plain function, which the hooks rule cannot tell apart from a
 * call outside a component in real code. Here every hook it reaches is mocked
 * above, so there is no React state for the rule to protect.
 */
const handlers = () =>
  // eslint-disable-next-line react-hooks/rules-of-hooks
  useRequestHandlers();

/**
 * Everything a membership change makes stale, which is the list in
 * `src/utils/groups/invalidateMembershipCaches.ts`. Written out rather than
 * imported from it, so the assertion is not the code compared with itself.
 */
const MEMBERSHIP_CACHES = [
  "mapbox.geoJsonUserList.invalidate",
  "user.groups.me.invalidate",
  "user.me.invalidate",
  "user.recommendations.me.invalidate",
  "user.requests.me.invalidate",
];

const user = (overrides: Partial<User> = {}): User => ({
  id: "user-1",
  name: "Dana Driver",
  email: "driver@northeastern.edu",
  emailVerified: null,
  image: null,
  bio: "",
  preferredName: "Dana",
  pronouns: "they/them",
  permission: Permission.USER,
  isOnboarded: true,
  licenseSigned: true,
  licenseSignedAt: new Date("2026-01-01T00:00:00.000Z"),
  licenseVersion: CURRENT_TERMS_VERSION,
  dateCreated: new Date("2026-01-01T00:00:00.000Z"),
  dateModified: new Date("2026-01-01T00:00:00.000Z"),
  hasCarpoolSearch: true,
  role: Role.DRIVER,
  status: Status.ACTIVE,
  seatAvail: 3,
  companyName: "Acme",
  daysWorking: "1,1,1,1,1,0,0",
  startTime: null,
  endTime: null,
  coopStartDate: null,
  coopEndDate: null,
  carpoolId: null,
  groupNotes: null,
  groupMusicPreference: null,
  groupConversationStyle: null,
  startCoordLng: -71.1,
  startCoordLat: 42.3,
  startStreet: "1 Home St",
  startCity: "Boston",
  startState: "MA",
  startAddress: "1 Home St, Boston, MA",
  companyCoordLng: -71.2,
  companyCoordLat: 42.4,
  companyStreet: "2 Work Ave",
  companyCity: "Boston",
  companyState: "MA",
  companyAddress: "2 Work Ave, Boston, MA",
  ...overrides,
});

const otherUser = (
  overrides: Partial<EnhancedPublicUser> = {},
): EnhancedPublicUser => ({
  id: "user-2",
  name: "Robin Rider",
  email: "rider@northeastern.edu",
  image: null,
  bio: "",
  preferredName: "Robin",
  pronouns: "they/them",
  role: Role.RIDER,
  status: Status.ACTIVE,
  seatAvail: 0,
  companyName: "Acme",
  startAddress: "3 Other St, Boston, MA",
  startCoordLng: -71.15,
  startCoordLat: 42.35,
  companyAddress: "2 Work Ave, Boston, MA",
  companyCoordLng: -71.2,
  companyCoordLat: 42.4,
  daysWorking: "1,1,1,1,1,0,0",
  startTime: null,
  endTime: null,
  coopStartDate: null,
  coopEndDate: null,
  carpoolId: null,
  isFavorited: false,
  ...overrides,
});

const request: PrismaRequest = {
  id: "request-1",
  message: "Happy to share the drive",
  status: RequestStatus.PENDING,
  fromUserId: "user-2",
  toUserId: "user-1",
  conversationId: "conversation-1",
  dateCreated: new Date("2026-02-01T00:00:00.000Z"),
  notificationPendingSince: null,
  acceptanceNotificationPendingSince: null,
};

/** No group write of either shape reached the server. */
const expectNothingWritten = () => {
  expect(mockCreateGroup.mutateAsync).not.toHaveBeenCalled();
  expect(mockEditGroup.mutateAsync).not.toHaveBeenCalled();
};

beforeEach(() => {
  mockDeleteRequest.reset();
  mockEditGroup.reset();
  mockCreateGroup.reset();
  mockToastError.mockClear();
  mockToastSuccess.mockClear();
  mockRecorder.reset();
});

describe("handleAcceptRequest — a refused acceptance", () => {
  it("refuses a driver with no seats left, and reports it as not accepted", async () => {
    const { handleAcceptRequest } = handlers();

    const accepted = await handleAcceptRequest(
      user({ role: Role.DRIVER, seatAvail: 0 }),
      otherUser(),
      request,
    );

    // The `false` is the whole of the fix: it is what stops `MessagePanel`
    // emailing Robin to say they were accepted and closing the conversation.
    expect(accepted).toBe(false);
    expectNothingWritten();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(
      "You have no seats free right now, so you cannot accept Robin yet. Their request stays in your list — accept it once a seat opens up, or raise your seat count in your profile.",
    );
  });

  it("refuses a driver whose seat count went negative", async () => {
    // `=== 0` let this through to `groups.edit`, which refused it
    // with the same sentence from the server. Refusing here means the driver
    // is told before the email and the conversation close are attempted.
    const { handleAcceptRequest } = handlers();

    const accepted = await handleAcceptRequest(
      user({ role: Role.DRIVER, seatAvail: -1 }),
      otherUser(),
      request,
    );

    expect(accepted).toBe(false);
    expectNothingWritten();
    expect(mockToastError).toHaveBeenCalledWith(
      "You have no seats free right now, so you cannot accept Robin yet. Their request stays in your list — accept it once a seat opens up, or raise your seat count in your profile.",
    );
  });

  it("tells a full driver the request is still theirs to accept later", async () => {
    // New requests to a full driver are refused at the card now,
    // but a request already sent can only be explained — so this copy is the
    // whole of the fix for that population, and worth pinning.
    const { handleAcceptRequest } = handlers();

    await handleAcceptRequest(
      user({ role: Role.DRIVER, seatAvail: 0 }),
      otherUser(),
      request,
    );

    const [message] = mockToastError.mock.calls[0] as [string];
    expect(message).toContain("stays in your list");
    expect(message).toContain("raise your seat count");
  });

  it("refuses a driver whose rider is already in a group", async () => {
    const { handleAcceptRequest } = handlers();

    const accepted = await handleAcceptRequest(
      user({ role: Role.DRIVER, seatAvail: 3 }),
      otherUser({ carpoolId: "group-9" }),
      request,
    );

    expect(accepted).toBe(false);
    expectNothingWritten();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(
      "Robin is already in an existing carpool group. Ask them to leave that group before attempting to join yours.",
    );
  });

  it("refuses a rider who is already in a group", async () => {
    const { handleAcceptRequest } = handlers();

    const accepted = await handleAcceptRequest(
      user({ role: Role.RIDER, carpoolId: "group-9" }),
      otherUser({ role: Role.DRIVER, seatAvail: 2 }),
      request,
    );

    expect(accepted).toBe(false);
    expectNothingWritten();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(
      "You cannot join Robin's group until leaving your current carpool group.",
    );
  });
});

describe("handleAcceptRequest — an acceptance the server refuses", () => {
  it("reports it as not accepted rather than letting the rejection escape", async () => {
    mockCreateGroup.rejectWith(new Error("You already belong to a carpool."));
    const { handleAcceptRequest } = handlers();

    // Resolving rather than rejecting is the point: `handleAccept` is an async
    // onClick handler, so an escaping rejection would be an unhandled one.
    const accepted = await handleAcceptRequest(user(), otherUser(), request);

    expect(accepted).toBe(false);
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  it("shows the server's refusal as written", async () => {
    mockCreateGroup.rejectWith(new Error("You already belong to a carpool."));
    const { handleAcceptRequest } = handlers();

    await handleAcceptRequest(user(), otherUser(), request);

    // Not relabelled as "Something went wrong": the server is the authority on
    // whether the join is legal, and its message names a rule the user can act
    // on.
    expect(mockToastError).toHaveBeenCalledWith(
      "You already belong to a carpool.",
    );
  });

  it("falls back to a generic message when the rejection is not an Error", async () => {
    mockCreateGroup.rejectWith("not an error object");
    const { handleAcceptRequest } = handlers();

    const accepted = await handleAcceptRequest(user(), otherUser(), request);

    expect(accepted).toBe(false);
    expect(mockToastError).toHaveBeenCalledWith(
      "That request could not be accepted. Please try again.",
    );
  });
});

describe("handleAcceptRequest — the writes a real acceptance makes", () => {
  it("creates a group for a driver who has none, and reports success", async () => {
    const { handleAcceptRequest } = handlers();

    const accepted = await handleAcceptRequest(
      user({ role: Role.DRIVER, seatAvail: 3, carpoolId: null }),
      otherUser({ id: "rider-7" }),
      request,
    );

    expect(accepted).toBe(true);
    expect(mockCreateGroup.variables).toEqual([
      { driverId: "user-1", riderId: "rider-7" },
    ]);
    expect(mockEditGroup.mutateAsync).not.toHaveBeenCalled();
    expect(mockToastSuccess).toHaveBeenCalledWith(
      "Robin's request to carpool with you has been accepted.",
    );
  });

  it("adds the rider to a driver's existing group", async () => {
    const { handleAcceptRequest } = handlers();

    const accepted = await handleAcceptRequest(
      user({ role: Role.DRIVER, seatAvail: 2, carpoolId: "group-3" }),
      otherUser({ id: "rider-7" }),
      request,
    );

    expect(accepted).toBe(true);
    expect(mockEditGroup.variables).toEqual([
      { driverId: "user-1", riderId: "rider-7", add: true, groupId: "group-3" },
    ]);
    expect(mockCreateGroup.mutateAsync).not.toHaveBeenCalled();
  });

  it("puts the other user in the driver seat when the accepter is the rider", async () => {
    const { handleAcceptRequest } = handlers();

    const accepted = await handleAcceptRequest(
      user({ id: "rider-1", role: Role.RIDER, carpoolId: null }),
      otherUser({ id: "driver-4", role: Role.DRIVER, seatAvail: 2 }),
      request,
    );

    expect(accepted).toBe(true);
    expect(mockCreateGroup.variables).toEqual([
      { driverId: "driver-4", riderId: "rider-1" },
    ]);
  });

  it("joins the driver's existing group when the accepter is the rider", async () => {
    const { handleAcceptRequest } = handlers();

    const accepted = await handleAcceptRequest(
      user({ id: "rider-1", role: Role.RIDER, carpoolId: null }),
      otherUser({
        id: "driver-4",
        role: Role.DRIVER,
        seatAvail: 2,
        carpoolId: "group-5",
      }),
      request,
    );

    expect(accepted).toBe(true);
    expect(mockEditGroup.variables).toEqual([
      {
        driverId: "driver-4",
        riderId: "rider-1",
        add: true,
        groupId: "group-5",
      },
    ]);
  });

  it("invalidates the caches a new group has just made stale", async () => {
    const { handleAcceptRequest } = handlers();

    await handleAcceptRequest(user(), otherUser(), request);

    // The whole set, not a subset: `requests.me` and `user.me` for the
    // request's status and the accepter's own carpoolId and seat count;
    // `groups.me` for the member list; and the two discovery queries, which an
    // accept makes wrong in the other direction - without invalidating them,
    // the accepter would keep a full list of drivers they can no longer
    // connect to.
    //
    // Each exactly once, since the two discovery queries are the expensive
    // ones: `recommendations.me` runs the full scoring pass and
    // `geoJsonUserList` is metered against the Mapbox quota.
    expect([...mockRecorder.calls].sort()).toEqual(MEMBERSHIP_CACHES);
  });

  /**
   * A driver already in a group accepts a second rider. That is `groups.edit`,
   * not `groups.create`, and `carpoolId` does not change - so nothing remounts
   * and nothing refetches on its own. With `refetchOnMount` and
   * `refetchOnWindowFocus` both false globally (`utils/trpc.ts`), My Group
   * would otherwise serve its cached pre-accept membership for the rest of the
   * session: the new rider absent from the list and from "Preview Group
   * Route".
   *
   * `useGroupMembership.ts` calls the *same* `groups.edit` procedure and does
   * invalidate `groups.me`, so both call sites are asserted here rather than
   * only this one - the two must not be allowed to disagree.
   */
  it("invalidates the group when a rider joins a driver's existing group", async () => {
    const { handleAcceptRequest } = handlers();

    const accepted = await handleAcceptRequest(
      user({ carpoolId: "group-1" }),
      otherUser(),
      request,
    );

    expect(accepted).toBe(true);
    expect(mockEditGroup.mutateAsync).toHaveBeenCalledTimes(1);
    expect(mockCreateGroup.mutateAsync).not.toHaveBeenCalled();
    // The same set as `groups.create` above. Both mutations share one
    // `onSuccess`, and the whole point of the shared helper is that the two
    // shapes of group write cannot answer this differently.
    expect([...mockRecorder.calls].sort()).toEqual(MEMBERSHIP_CACHES);
  });
});

describe("handleRejectRequest", () => {
  /**
   * Reject and Withdraw Request are two buttons on one handler. A single
   * sentence for both would report, when withdrawing your own request, that
   * the *other* person's request to *you* had been deleted: the wrong
   * person, the wrong direction, and a claim they had asked you when you had
   * asked them.
   */
  it("says the request was withdrawn when the caller is the sender", async () => {
    const { handleRejectRequest } = handlers();
    const sentByCaller: PrismaRequest = {
      ...request,
      fromUserId: "user-1",
      toUserId: "user-2",
    };

    await handleRejectRequest(user(), otherUser(), sentByCaller);

    expect(mockToastSuccess).toHaveBeenCalledWith(
      "Your carpool request to Robin has been withdrawn.",
    );
  });

  it("still says deleted when the caller is the recipient", async () => {
    // The unchanged half. The default fixture points user-2 → user-1, which is
    // the incoming case, so this is the sentence Reject has always printed.
    const { handleRejectRequest } = handlers();

    await handleRejectRequest(user(), otherUser(), request);

    expect(mockToastSuccess).toHaveBeenCalledWith(
      "Robin's request to carpool with you has been deleted.",
    );
  });

  it("deletes the request and reports it", async () => {
    const { handleRejectRequest } = handlers();

    await handleRejectRequest(user(), otherUser(), request);

    expect(mockDeleteRequest.variables).toEqual([
      { invitationId: "request-1" },
    ]);
    expect(mockToastSuccess).toHaveBeenCalledWith(
      "Robin's request to carpool with you has been deleted.",
    );
  });

  it("does not claim success when the delete fails", async () => {
    mockDeleteRequest.rejectWith(new Error("NOT_FOUND"));
    const { handleRejectRequest } = handlers();

    // Resolves rather than rejects, for the same onClick reason as accept.
    await handleRejectRequest(user(), otherUser(), request);

    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(
      "Something went wrong: NOT_FOUND",
    );
  });

  /*
   * The over-invalidation control, and the reason the accept assertions mean
   * something. A rejection changes no membership, so it keeps its own narrower
   * pair and must not pick up the shared set - in particular not
   * `geoJsonUserList`, which is metered against the Mapbox quota. If the
   * shared helper leaked into this handler, this is what would say so.
   */
  it("invalidates only what a rejection changed, not the membership set", async () => {
    const { handleRejectRequest } = handlers();

    await handleRejectRequest(user(), otherUser(), request);

    expect([...mockRecorder.calls].sort()).toEqual([
      "user.recommendations.me.invalidate",
      "user.requests.me.invalidate",
    ]);
  });
});

describe("isMutating", () => {
  it("is false when nothing is in flight", () => {
    expect(handlers().isMutating).toBe(false);
  });

  it("is true while the delete is in flight", () => {
    mockDeleteRequest.setPending(true);

    expect(handlers().isMutating).toBe(true);
  });

  it("is true while the group edit is in flight", () => {
    mockEditGroup.setPending(true);

    expect(handlers().isMutating).toBe(true);
  });

  it("is true while the group create is in flight", () => {
    mockCreateGroup.setPending(true);

    expect(handlers().isMutating).toBe(true);
  });
});

/**
 * A pair who can no longer carpool.
 *
 * `user.requests.me` does not drop these requests: hiding one would not stop
 * it blocking new requests, and would leave the sender no way to withdraw it.
 * Because the request stays, the accept path has to answer for it - and it
 * cannot go through, because the branches below treat "I am not a DRIVER" as
 * "they are". Two riders would have named one of themselves as the driver;
 * two drivers would have spent a seat filing another driver as a rider.
 *
 * `groups.create` and `groups.edit` refuse the same pairs server-side. This is
 * the fast half, and the only one that can name whose role moved.
 */
describe("handleAcceptRequest - a pair who can no longer carpool", () => {
  const incompatible: [string, Role, Role][] = [
    ["two drivers", Role.DRIVER, Role.DRIVER],
    ["two riders", Role.RIDER, Role.RIDER],
    ["the counterpart has switched to VIEWER", Role.RIDER, Role.VIEWER],
    ["the accepter is in VIEWER mode", Role.VIEWER, Role.RIDER],
  ];

  it.each(incompatible)(
    "resolves false and writes nothing when %s",
    async (_label, mine, theirs) => {
      const { handleAcceptRequest } = handlers();

      const accepted = await handleAcceptRequest(
        user({ role: mine, carpoolId: null, seatAvail: 3 }),
        otherUser({ role: theirs, carpoolId: null }),
        request,
      );

      // False is what stops MessagePanel emailing the other person to say they
      // were accepted into a group that was never created.
      expect(accepted).toBe(false);
      expectNothingWritten();
      expect(mockToastSuccess).not.toHaveBeenCalled();
    },
  );

  it("explains which roles are the problem, and names the other person", async () => {
    const { handleAcceptRequest } = handlers();

    await handleAcceptRequest(
      user({ role: Role.RIDER, carpoolId: null }),
      otherUser({ role: Role.RIDER, preferredName: "Robin" }),
      request,
    );

    expect(mockToastError).toHaveBeenCalledTimes(1);
    const [message] = mockToastError.mock.calls[0] as [string];
    expect(message).toContain("Robin");
    expect(message).toContain("both riders");
  });

  it("is checked before the seat and membership rules, which would misread it", async () => {
    // Two drivers, the accepter with no seats. The seat message would be true
    // but beside the point - filling the car would not make this pair a
    // carpool - and for two riders the `else` branch reports a group conflict
    // the other person does not have.
    const { handleAcceptRequest } = handlers();

    await handleAcceptRequest(
      user({ role: Role.DRIVER, seatAvail: 0 }),
      otherUser({ role: Role.DRIVER }),
      request,
    );

    expect(mockToastError).toHaveBeenCalledTimes(1);
    const [message] = mockToastError.mock.calls[0] as [string];
    expect(message).toContain("both drivers");
    // The seat refusal must not be what they hear: it is the role that is
    // wrong, and no seat count would fix it. Pinned against the current
    // wording rather than the wording it replaced, which would have
    // made this assertion vacuous.
    expect(message).not.toContain("no seats free");
  });

  it("still accepts a compatible driver and rider, both ungrouped", async () => {
    const { handleAcceptRequest } = handlers();

    const accepted = await handleAcceptRequest(
      user({ role: Role.DRIVER, seatAvail: 3, carpoolId: null }),
      otherUser({ role: Role.RIDER, carpoolId: null }),
      request,
    );

    expect(accepted).toBe(true);
    expect(mockCreateGroup.mutateAsync).toHaveBeenCalledTimes(1);
  });

  it("does not stop either party clearing the request instead", async () => {
    // The way out of the dead end, so it must not inherit the accept gate.
    const { handleRejectRequest } = handlers();

    await handleRejectRequest(
      user({ role: Role.RIDER }),
      otherUser({ role: Role.RIDER }),
      request,
    );

    expect(mockDeleteRequest.variables).toEqual([
      { invitationId: "request-1" },
    ]);
    expect(mockToastSuccess).toHaveBeenCalledTimes(1);
  });
});

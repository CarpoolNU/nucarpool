/**
 * The handle gate.
 *
 * **Shown when a student reaches a write surface**, which is the moment the
 * handle first means anything to them. Asking for one at sign-in would be a
 * form standing between a reader and the thing they came to read, for a name
 * they cannot yet see the purpose of.
 *
 * **Two choices, and nothing typed (SCRUM-867).** The student takes either
 * their first name, which the server derives from their own account, or a
 * pseudonym the server generates. Each option shows the handle it would give
 * before anything is claimed, so the claim cannot be refused for a typing
 * mistake and the five-a-day `HANDLE_CLAIM` budget is spent only on a real
 * attempt. "Give me another" asks `handleChoices` again, which draws on its
 * own `HANDLE_SUGGEST` budget and never on a claim.
 *
 * **Neither option is chosen for the student.** The first name is public and
 * permanent, so it is never the default; the pseudonym is not preselected
 * either, so that a student cannot claim without reading the choice.
 *
 * It states what a person needs before choosing: the handle is permanent, the
 * first-name option shows their first name to everyone in Community, and a
 * pseudonym is not anonymity. Spec §13.5 requires the last to be said plainly.
 *
 * **What the footer must keep saying (SCRUM-749).** Each clause is a fact
 * about the code, and a rewrite that drops one overpromises:
 *
 * - **Admins can unmask.** `community.moderation.identify` serves any `ADMIN`
 *   or `MANAGER` who holds a handle. The footer says "NUCarpool admins", not
 *   "Northeastern staff": the permission is granted inside NUCarpool, and the
 *   people holding it are not necessarily university employees.
 * - **Only from a report.** `identify` takes a report id and nothing else, so
 *   there is no lookup by handle.
 * - **Every look is recorded.** `ModerationService.identify` writes its audit
 *   row before it resolves the account, so no unmasking goes unlogged.
 * - **Database access and correlation.** Spec §13.5 names both. The mapping
 *   from handle to account is an ordinary row, and a handle does nothing about
 *   writing style or posting times.
 *
 * Product UI — merges into NUCarpool.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTRPC } from "../../utils/trpc";
import { readableError } from "./readableError";
import { ErrorNote, LoadFailed } from "./shell";

type Choice = "firstName" | "pseudonym";

export const HandleGate = ({
  reason,
  onClaimed,
}: {
  /** What the person was trying to do, so the gate reads as a step not a wall. */
  reason: string;
  onClaimed: () => Promise<unknown> | void;
}) => {
  const [choice, setChoice] = useState<Choice | null>(null);
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  // Fetched once per gate, and again only when asked. Each fetch costs one
  // `HANDLE_SUGGEST`, so nothing here refetches on its own: not on focus, not
  // on reconnect, and not when the gate is opened again from the cache.
  const choices = useQuery(
    trpc.community.profiles.handleChoices.queryOptions(undefined, {
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: false,
    }),
  );

  const claim = useMutation(
    trpc.community.profiles.create.mutationOptions({
      onSuccess: async () => {
        setChoice(null);
        // The previews belong to a student without a handle; once one is
        // claimed they describe nothing, and must not be served from cache to
        // a later gate.
        queryClient.removeQueries(
          trpc.community.profiles.handleChoices.pathFilter(),
        );
        await queryClient.invalidateQueries(
          trpc.community.profiles.me.pathFilter(),
        );
        await onClaimed();
      },
      onError: (error) => {
        // Somebody took the pseudonym between the preview and the claim. A
        // fresh one replaces it, so the student's next press is not refused
        // for the same reason.
        if (choice === "pseudonym" && error.data?.code === "CONFLICT") {
          void choices.refetch();
        }
      },
    }),
  );

  const options = choices.data;
  const firstNameOffered = options?.firstName != null;

  return (
    <section className="rounded-lg border border-gray-200 p-5">
      <h2
        tabIndex={-1}
        className="font-montserrat text-base font-bold outline-none"
      >
        Choose a handle to {reason}
      </h2>
      <p className="mt-1 max-w-prose text-sm text-gray-600">
        Your handle is the name other students see on everything you write in
        Community. You can&apos;t change it later, so choose carefully.
      </p>

      {options === undefined ? (
        choices.isError ? (
          <LoadFailed
            heading="Couldn't load your handle options"
            message={readableError(choices.error.message)}
            busy={choices.isFetching}
            onRetry={() => void choices.refetch()}
          />
        ) : (
          <p className="mt-4 text-sm text-gray-500" role="status">
            Loading your handle options…
          </p>
        )
      ) : (
        <form
          className="mt-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (choice === "firstName") {
              claim.mutate({ kind: "firstName" });
            } else if (choice === "pseudonym") {
              claim.mutate({ kind: "pseudonym", handle: options.pseudonym });
            }
          }}
        >
          <fieldset className="space-y-4">
            <legend className="sr-only">Handle</legend>

            <div className="flex items-start gap-3">
              <input
                type="radio"
                id="handle-choice-first-name"
                name="handle-choice"
                value="firstName"
                checked={choice === "firstName"}
                disabled={!firstNameOffered}
                onChange={() => setChoice("firstName")}
                aria-describedby="handle-choice-first-name-note"
                className="accent-northeastern-red mt-1"
              />
              <div className="min-w-0">
                <label
                  htmlFor="handle-choice-first-name"
                  className={`text-sm font-bold ${
                    firstNameOffered ? "text-gray-900" : "text-gray-400"
                  }`}
                >
                  Use my first name
                  {firstNameOffered ? (
                    <>
                      :{" "}
                      <span data-testid="first-name-preview">
                        {options.firstName}
                      </span>
                    </>
                  ) : null}
                </label>
                <p
                  id="handle-choice-first-name-note"
                  className="mt-0.5 max-w-prose text-sm text-gray-600"
                >
                  {firstNameOffered
                    ? "Every Community member will see your first name as your handle, permanently. Nothing else from your carpool profile is shown."
                    : "Your first name can't be made into a handle: handles use only the letters A to Z, and a few words are kept for staff. Choose a pseudonym instead."}
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <input
                type="radio"
                id="handle-choice-pseudonym"
                name="handle-choice"
                value="pseudonym"
                checked={choice === "pseudonym"}
                onChange={() => setChoice("pseudonym")}
                aria-describedby="handle-choice-pseudonym-note"
                className="accent-northeastern-red mt-1"
              />
              <div className="min-w-0">
                <label
                  htmlFor="handle-choice-pseudonym"
                  className="text-sm font-bold text-gray-900"
                >
                  Use a pseudonym:{" "}
                  <span data-testid="pseudonym-preview">
                    {options.pseudonym}
                  </span>
                </label>
                <p
                  id="handle-choice-pseudonym-note"
                  className="mt-0.5 max-w-prose text-sm text-gray-600"
                >
                  Other students see this name instead of yours.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    if (!choices.isFetching) void choices.refetch();
                  }}
                  aria-disabled={choices.isFetching}
                  className="focus-visible:outline-northeastern-red mt-1 rounded text-sm font-bold text-gray-700 underline hover:text-gray-900 focus-visible:outline-2 focus-visible:outline-offset-2"
                >
                  {choices.isFetching ? "Finding another…" : "Give me another"}
                </button>
              </div>
            </div>
          </fieldset>

          <p className="mt-4 max-w-prose text-sm text-gray-600">
            Either way, a handle is not anonymity. NUCarpool admins can see
            whose account a handle belongs to when they review a report, and
            every time they look, it is recorded. People who run
            NUCarpool&apos;s systems can also find it, and others may recognize
            you from what you write or when you post.
          </p>

          <button
            type="submit"
            disabled={claim.isPending || choice === null}
            className="bg-northeastern-red font-montserrat mt-4 rounded-md px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-[#a60d26] disabled:opacity-40"
          >
            {claim.isPending ? "Claiming…" : "Claim handle"}
          </button>
        </form>
      )}

      {/* A failed "Give me another" keeps the pseudonym already shown, which
          is still claimable, and says why no new one came. */}
      {options !== undefined && choices.isError ? (
        <ErrorNote>{choices.error.message}</ErrorNote>
      ) : null}
      {claim.error ? <ErrorNote>{claim.error.message}</ErrorNote> : null}
    </section>
  );
};

/**
 * What a page draws where the gate would go, when `profiles.me` failed.
 *
 * **The gate is for `null`, and only `null`** (SCRUM-810). `profiles.me`
 * answers `null` for a student with no handle; `undefined` means the answer has
 * not arrived — still loading, paused offline, or failed. The pages used to
 * draw the gate on `!me.data`, which reads all four the same way, so a member
 * whose request dropped was asked to choose the handle they already have, with
 * no way to ask again short of a reload. This is the failed case's own state:
 * it says the check failed, and retries it.
 *
 * **A failure with data in hand is not this.** React Query keeps the last
 * answer when a refetch fails, so a page that holds a profile goes on using it;
 * callers reach this only through `me.data === undefined`.
 */
export const MembershipLoadFailed = ({
  me,
}: {
  me: {
    error: { message: string } | null;
    isFetching: boolean;
    refetch: () => Promise<unknown>;
  };
}) => (
  <LoadFailed
    heading="Couldn't check your handle"
    message={readableError(me.error?.message)}
    busy={me.isFetching}
    onRetry={() => void me.refetch()}
  />
);

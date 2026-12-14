import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { EnhancedPublicUser, Message } from "../../utils/types";
import { format, isSameDay } from "date-fns";
import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useTRPC, realTimeQueryOptions } from "../../utils/trpc";
import { UserContext } from "../../utils/userContext";
import { conversationChannel } from "../../utils/pusherChannels";
import {
  acquirePusherClient,
  releasePusherClient,
} from "../../utils/pusherClient";
import Spinner from "../Spinner";
import { QueryError } from "../QueryError";
import { toQueryState } from "../../utils/queryState";

interface MessageContentProps {
  selectedUser: EnhancedPublicUser;
}

const MessageContent = ({ selectedUser }: MessageContentProps) => {
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const user = useContext(UserContext);

  const request = useMemo(
    () => selectedUser.incomingRequest || selectedUser.outgoingRequest,
    [selectedUser.incomingRequest, selectedUser.outgoingRequest],
  );

  /**
   * The thread's own paginated source.
   *
   * Fetched independently of `user.requests.me`, whose payload is bounded to
   * one message per card: the thread needs its own source, which also means
   * it is not refetched wholesale every time the user navigates back to `/`.
   *
   * "Next page" is *older*, because the procedure returns newest-first. Pages
   * are concatenated newest-page-first, so flattening walks backwards through
   * history and has to be reversed per page to end up in render order.
   *
   * `realTimeQueryOptions` adds the focus refetch, and it is what makes this
   * thread survive a locked phone. The Pusher effect below only ever *appends*
   * live events; it has no path that re-reads history, so anything sent while
   * iOS Safari had the socket torn down was simply absent until the user closed
   * and reopened the conversation. Refetching on focus closes that gap in
   * place, and the merge effect below folds the recovered messages in beside
   * whatever did arrive live.
   */
  const threadQuery = useInfiniteQuery(
    trpc.user.messages.conversation.infiniteQueryOptions(
      { requestId: request?.id ?? "" },
      {
        enabled: !!request?.id,
        getNextPageParam: (lastPage) => lastPage.nextCursor,
        refetchOnMount: "always",
        ...realTimeQueryOptions,
      },
    ),
  );

  const fetchedMessages = useMemo(
    () =>
      (threadQuery.data?.pages ?? [])
        .slice()
        .reverse()
        .flatMap((page) => page.messages),
    [threadQuery.data?.pages],
  );

  const [conversationMessages, setConversationMessages] = useState<Message[]>(
    [],
  );

  // Persist default date r
  const defaultDateCreatedRef = useRef(new Date());

  const initialMessage = useMemo(() => {
    const dateCreated = request?.dateCreated || defaultDateCreatedRef.current;
    return {
      id: "initial",
      content: request?.message || "",
      conversationId: "initial",
      userId: request?.fromUserId || "",
      dateCreated,
      isRead: true,
    };
  }, [request?.message, request?.dateCreated, request?.fromUserId]);

  /**
   * Fetched pages are the source of truth; Pusher only ever appends to the tail.
   * Merging by id rather than replacing, so a message that arrived in real time
   * is not dropped when an older page lands and the pages array changes.
   */
  useEffect(() => {
    setConversationMessages((live) => {
      const seen = new Set(fetchedMessages.map((message) => message.id));
      const liveOnly = live.filter((message) => !seen.has(message.id));
      return [...fetchedMessages, ...liveOnly];
    });
  }, [fetchedMessages]);

  useEffect(() => {
    const requestId = request?.id;
    if (!requestId) return;

    // Shared client, created on first acquire and disconnected when the last
    // holder releases it. Private channel: Pusher will not join it
    // until /api/pusher/auth signs the subscription for this session
    const pusher = acquirePusherClient();

    const channelName = conversationChannel(requestId);
    const messageChannel = pusher.subscribe(channelName);

    // Authorization is a new failure mode; without this it would fail silently
    // and look like messaging had simply stopped updating.
    messageChannel.bind("pusher:subscription_error", (status: unknown) => {
      console.error(`Could not subscribe to ${channelName}`, status);
    });

    messageChannel.bind("sendMessage", (data: { newMessage: Message }) => {
      setConversationMessages((prevMessages) => {
        if (prevMessages.some((m) => m.id === data.newMessage.id)) {
          return prevMessages;
        }
        return [...prevMessages, data.newMessage];
      });
    });

    return () => {
      messageChannel.unbind("sendMessage");
      messageChannel.unbind("pusher:subscription_error");
      pusher.unsubscribe(channelName);
      releasePusherClient();
    };
  }, [request?.id]);

  const allMessages = useMemo(() => {
    if (request?.message) {
      return [initialMessage, ...conversationMessages];
    }
    return [...conversationMessages];
  }, [initialMessage, conversationMessages, request?.message]);

  /**
   * Which message ids `markMessagesAsRead` has **confirmed**, and which are
   * out with a call that has not come back yet.
   *
   * A single ref holding one id list, advanced immediately after `mutate`
   * regardless of outcome, would get this wrong: a failed call would record
   * its ids as handled anyway, the guard below would then see an unchanged
   * list and do nothing, and those messages would stay unread until the
   * component remounts - with `onError` only logging, and the unread badge
   * still counting them.
   *
   * Two sets rather than one list, because they answer different questions.
   * `confirmed` is what must never be sent again. `inFlight` is what must not
   * be sent *concurrently* - it also makes the effect idempotent under
   * StrictMode's double mount - and is released rather than confirmed on
   * failure, so the next run of this effect retries those ids.
   */
  const confirmedMessageIdsRef = useRef<Set<string>>(new Set());
  const inFlightMessageIdsRef = useRef<Set<string>>(new Set());

  const onSuccess = useCallback(
    (_data: unknown, variables: { messageIds: string[] }) => {
      for (const id of variables.messageIds) {
        confirmedMessageIdsRef.current.add(id);
        inFlightMessageIdsRef.current.delete(id);
      }
      queryClient.invalidateQueries(
        trpc.user.messages.getUnreadMessageCount.pathFilter(),
      );
      queryClient.invalidateQueries(trpc.user.requests.me.pathFilter());
    },
    [queryClient, trpc],
  );

  const onError = useCallback(
    (error: any, variables: { messageIds: string[] }) => {
      // Released, not confirmed. Retried the next time this effect runs - a
      // new message over Pusher, a refetch, or a conversation switch - rather
      // than immediately, which with the mutation's own state change as the
      // trigger would be an unbounded retry loop against a failing server.
      for (const id of variables.messageIds) {
        inFlightMessageIdsRef.current.delete(id);
      }
      console.error("Failed to mark messages as read:", error);
    },
    [],
  );

  // `mutate` only, not the whole result object: React Query builds it fresh
  // every render, so the object in this effect's dependency array re-ran it on
  // every render and left the guard below doing all the work. `mutate` itself
  // is `useCallback`-stable for the component's lifetime.
  const { mutate: markMessagesAsRead } = useMutation(
    useMemo(
      () =>
        trpc.user.messages.markMessagesAsRead.mutationOptions({
          onSuccess,
          onError,
        }),
      [trpc, onSuccess, onError],
    ),
  );

  useEffect(() => {
    if (!user) return;

    const unsentMessageIds = allMessages
      .filter(
        (message) =>
          !message.isRead &&
          message.userId !== user.id &&
          !confirmedMessageIdsRef.current.has(message.id) &&
          !inFlightMessageIdsRef.current.has(message.id),
      )
      .map((message) => message.id);

    if (unsentMessageIds.length === 0) return;

    for (const id of unsentMessageIds) {
      inFlightMessageIdsRef.current.add(id);
    }
    markMessagesAsRead({ messageIds: unsentMessageIds });
  }, [user, allMessages, markMessagesAsRead]);

  // Group messages by date.
  // Annotated rather than inferred: `currentDate` is only ever assigned inside
  // the forEach callback below, and TypeScript's control-flow analysis does not
  // track that, so the evolving-array type came out as `{ date: null }` and
  // every use of `date` was silently typed `never`.
  const messagesByDate: {
    date: Date | null;
    messages: typeof allMessages;
  }[] = [];
  let currentDate: Date | null = null;
  let currentMessages: typeof allMessages = [];

  allMessages.forEach((message) => {
    const messageDate = message.dateCreated
      ? new Date(message.dateCreated)
      : new Date();

    if (!currentDate || !isSameDay(currentDate, messageDate)) {
      if (currentMessages.length > 0) {
        messagesByDate.push({ date: currentDate, messages: currentMessages });
      }
      currentDate = messageDate;
      currentMessages = [message];
    } else {
      currentMessages.push(message);
    }
  });

  if (currentMessages.length > 0) {
    messagesByDate.push({ date: currentDate, messages: currentMessages });
  }

  const currentUserId = user?.id;

  const scrollToBottom = useCallback(() => {
    if (messagesEndRef.current) {
      const container = messagesEndRef.current.closest(".overflow-y-auto");
      if (container) {
        container.scrollTop = container.scrollHeight;
      }
    }
  }, []);

  /**
   * Only follow the tail, never a prepend.
   *
   * Keying this on any change to `allMessages` would yank the reader from
   * the message they scrolled back to down to the newest one on a "load
   * older" prepend — the opposite of what they asked for. Keyed on the id
   * of the *last* message instead, so appends scroll and prepends do not.
   */
  const lastMessageId = allMessages[allMessages.length - 1]?.id;

  useEffect(() => {
    scrollToBottom();
  }, [lastMessageId, scrollToBottom]);

  /**
   * Three answers, not one.
   *
   * Rendering the message list unconditionally would make "nobody has
   * written anything", "still loading" and "the request failed" one
   * pixel-identical empty white panel - with a live send box above it offering
   * to add to a conversation that might not have loaded.
   *
   * The empty case is not an edge case, it is the normal first paint.
   * `requests.create` stores the opening text as a `Message` rather than in
   * `request.message`, so `request?.message` is `""` for every modern row and
   * `allMessages` is empty until this query resolves - which, with
   * `refetchOnMount: "always"`, is every single open.
   *
   * Error before loading, per `toQueryState`. A thread with no request behind
   * it leaves the query gated, which React Query reports as `ready`, so it
   * lands on the empty copy rather than on a spinner with nothing to wait for.
   */
  const threadState = toQueryState(threadQuery);

  /**
   * `messages.conversation` throws `FORBIDDEN` both for a blocked pair
   * and for a caller who was never a participant, and neither
   * refusal will ever clear by retrying — it is a permanent state, not a
   * transient outage. `QueryError`'s "problem on our side" framing and Retry
   * button are wrong for it, so it is carved out before falling into the
   * generic failure treatment below. `NON_RETRYABLE_CODES` in
   * `utils/trpc.ts` reads `error?.data?.code` the same way, and
   * `errorMasking.ts` never rewrites a `FORBIDDEN` message, so the server's
   * own wording is safe to show verbatim.
   */
  const isForbidden =
    (threadQuery.error as { data?: { code?: string } } | null)?.data?.code ===
    "FORBIDDEN";

  if (threadState.status !== "ready" || allMessages.length === 0) {
    return (
      <div className="flex h-full flex-1 flex-col items-center justify-center overflow-x-hidden overflow-y-auto bg-white p-4">
        {threadState.status === "error" ? (
          isForbidden ? (
            <p
              role="status"
              className="text-center text-lg font-light text-gray-700"
            >
              {threadQuery.error?.message}
            </p>
          ) : (
            <QueryError
              subject="this conversation"
              onRetry={threadState.retry}
            />
          )
        ) : threadState.status === "loading" ? (
          <Spinner />
        ) : (
          <p className="text-center text-lg font-light text-gray-700">
            No messages yet. Say hello to start the conversation.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full flex-1 flex-col overflow-x-hidden overflow-y-auto bg-white p-4">
      {/* Older history is fetched on request rather than shipped with every
          Requests-tab load. Rendered only when the server said
          another page exists, so a short thread shows nothing at all. */}
      {threadQuery.hasNextPage && (
        <div className="mb-2 flex justify-center">
          <button
            type="button"
            onClick={() => void threadQuery.fetchNextPage()}
            disabled={threadQuery.isFetchingNextPage}
            className="hover:text-northeastern-red focus-visible:outline-northeastern-red rounded-full px-4 py-1 text-sm text-gray-600 underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:no-underline disabled:opacity-60"
          >
            {threadQuery.isFetchingNextPage
              ? "Loading older messages…"
              : "Load older messages"}
          </button>
        </div>
      )}
      {messagesByDate.map(({ date, messages }, dateIndex) => (
        // React keys must be strings or numbers; `date` is a Date (and typed
        // nullable), so it needs coercing rather than using it directly.
        <div key={date ? date.toISOString() : `group-${dateIndex}`}>
          <div className="my-2 text-center text-sm text-gray-500">
            {date ? format(date, "EEEE, MMMM d, yyyy") : ""}
          </div>
          {messages.map((message, messageIndex) => {
            const isFromCurrentUser = message.userId === currentUserId;
            const messageTime = message.dateCreated
              ? format(new Date(message.dateCreated), "h:mm aa")
              : "";

            // Add ref to the last message of the last date group
            const isLastMessage =
              dateIndex === messagesByDate.length - 1 &&
              messageIndex === messages.length - 1;

            return (
              <div
                key={message.id}
                ref={isLastMessage ? messagesEndRef : null}
                className={`mb-4 flex flex-col ${
                  isFromCurrentUser
                    ? "desktop:pr-10 items-end pr-4"
                    : "desktop:pl-10 items-start pl-4"
                }`}
              >
                <span className="mb-1 text-xs text-gray-500">
                  {messageTime}
                </span>
                {/* `whitespace-pre-line` keeps the newlines the composer already
                    stores. SendBar sets `white-space: pre-wrap` on the input box,
                    so a Shift+Enter on desktop or a plain Enter on mobile puts a
                    literal newline in `message.content` — and this element would
                    collapse it to a space if left at the initial `normal`. `pre-line`
                    rather than `pre-wrap` because the content arrives trim()-ed
                    from a contentEditable that accumulates incidental spaces:
                    keep the line breaks, still collapse the runs of spaces. */}
                {/*
                  The 50% cap is a readability rule for a wide panel, and on a
                  narrow one it is a height multiplier: the bubble does not
                  widen, it wraps. Measured, the same 26-character message is
                  44px tall against a 1040px panel and 112px against the 267px
                  one a landscape phone gets - four lines inside a conversation
                  box with 83px to show it in, so the message the cap is
                  meant to keep readable could not be read at all.

                  So the cap follows the rest of the panel's chrome onto
                  `message-panel-tall:`, and below that it falls back to the
                  85% the mobile tree already uses rather than to no cap - a
                  bubble spanning the full column loses the left-right
                  asymmetry that says who sent it. Measured at 667x375 that is
                  64px, which fits.
                */}
                <div
                  className={`message-panel-tall:max-w-[50%] max-w-[85%] rounded-lg px-4 py-2 text-base break-words whitespace-pre-line lg:text-xl ${
                    isFromCurrentUser
                      ? "bg-northeastern-red text-white"
                      : "bg-gray-200 text-black"
                  }`}
                >
                  {message.content}
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
};

export default MessageContent;

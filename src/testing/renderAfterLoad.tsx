import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";

/**
 * Renders a page that holds a full-screen `Spinner` until its `user.me` query
 * resolves, inside a fresh `QueryClientProvider`, and returns once the spinner
 * has gone.
 *
 * For suites first written against the classic proxy, whose literal `useQuery`
 * result had `data` on the very first render. Through `useTRPC()` the query is
 * TanStack's own (SCRUM-855), so the first render is the spinner and the data
 * arrives a tick later, as it does in the app.
 *
 * The spinner is asserted present before the wait for it to go, so the wait
 * cannot pass on a page that never loaded anything.
 *
 * One client for the life of the render, held by the `wrapper`, which React
 * Testing Library keeps across a `rerender`.
 */
export const renderAfterLoad = async (ui: ReactElement) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );

  const view = render(ui, { wrapper: Wrapper });

  expect(screen.getByText("Loading...")).toBeInTheDocument();
  await waitFor(() =>
    expect(screen.queryByText("Loading...")).not.toBeInTheDocument(),
  );

  return view;
};

/**
 * `useGetDirections`: the route line a View Route click draws.
 *
 * Two options ride on its directions fetch, and both are things a move between
 * tRPC integrations can drop without a type error:
 *
 *  - `staleTime: 0`. The fetch is imperative, and `fetchQuery` serves a cached
 *    entry that is still fresh - so a second look at the same pair must not be
 *    handed the first look's line. **Today that is React Query's default
 *    anyway**, and `defaultQueryOptions` sets no `staleTime`, so deleting the
 *    option passes this file; the "asks again" case pins the behaviour, and
 *    would start failing if a global `staleTime` were added without it.
 *  - `retry: false`. The app's shared retry policy treats a failed directions
 *    call as transient and would spend three more metered Mapbox requests on
 *    it before the user hears anything.
 *
 * The `QueryClient` is built from the app's own `defaultQueryOptions`, reached
 * with `requireActual` because the module is mocked, so the retry case is up
 * against the policy it opts out of rather than against React Query's default.
 *
 * `queryFn` is counted from inside the client - see `trpcHarness.ts`.
 */

import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import polyline from "@mapbox/polyline";
import type { Map as MapboxMap } from "mapbox-gl";
import React from "react";
import { useGetDirections } from "./viewRoute";
import { resetTrpcSpies, trpcSpies } from "../../testing/trpcHarness";
import { toastSpies } from "../../testing/toastStub";

jest.mock("mapbox-gl", () => ({ __esModule: true, default: {} }));

jest.mock("react-toastify/unstyled", () =>
  require("../../testing/toastStub").buildToastMock(),
);

jest.mock("../trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    // Reads `directionsResult` lazily, when the client runs it - after this
    // module has finished evaluating. See `trpcHarness.ts`.
    "mapbox.getDirections": { query: () => directionsResult() },
  }),
);

/** A two-point route, encoded the way the Mapbox Directions API returns it. */
const ROUTE = {
  routes: [
    {
      geometry: polyline.encode([
        [42.36, -71.06],
        [42.34, -71.09],
      ]),
    },
  ],
};

let directionsResult: () => unknown = () => ROUTE;

/** What `drawRoute` touches: no layer exists yet, so it adds one. */
const fakeMap = () =>
  ({
    getLayer: jest.fn(() => undefined),
    getSource: jest.fn(),
    addLayer: jest.fn(),
  }) as unknown as MapboxMap & { addLayer: jest.Mock };

const POINTS: [number, number][] = [
  [-71.06, 42.36],
  [-71.09, 42.34],
];

const directionsFetches = () => trpcSpies("mapbox.getDirections").queryFn;

let queryClient: QueryClient;

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

beforeEach(() => {
  resetTrpcSpies();
  toastSpies().error.mockClear();
  directionsResult = () => ROUTE;

  const { defaultQueryOptions } = jest.requireActual("../trpc");
  queryClient = new QueryClient({
    defaultOptions: { queries: defaultQueryOptions },
  });
});

afterEach(() => {
  queryClient.clear();
});

describe("useGetDirections", () => {
  it("draws the route the directions call returns", async () => {
    const map = fakeMap();

    renderHook(() => useGetDirections({ points: POINTS, map }), { wrapper });

    await waitFor(() => expect(map.addLayer).toHaveBeenCalledTimes(1));
    expect(directionsFetches()).toHaveBeenCalledTimes(1);
    expect(directionsFetches().mock.calls[0][0]).toEqual({ points: POINTS });
  });

  it("asks again for a pair it has already drawn", async () => {
    // A View Route click sets a fresh `points` array even for the same two
    // people, which is what re-runs the effect. Served from a fresh cache
    // entry instead, that second run would draw the first run's line.
    const map = fakeMap();
    const { rerender } = renderHook(
      ({ points }) => useGetDirections({ points, map }),
      { wrapper, initialProps: { points: POINTS } },
    );
    await waitFor(() => expect(map.addLayer).toHaveBeenCalledTimes(1));

    rerender({ points: [...POINTS] });

    await waitFor(() => expect(directionsFetches()).toHaveBeenCalledTimes(2));
  });

  it("reports a failed call after one attempt rather than retrying it", async () => {
    // The toast is what the user is waiting on, and the shared policy would
    // hold it back behind three more attempts and their backoff - long enough
    // that this `waitFor` would time out before it arrived.
    directionsResult = () => {
      throw new Error("Mapbox is down");
    };
    const map = fakeMap();

    renderHook(() => useGetDirections({ points: POINTS, map }), { wrapper });

    await waitFor(() => expect(toastSpies().error).toHaveBeenCalledTimes(1));
    expect(directionsFetches()).toHaveBeenCalledTimes(1);
    expect(map.addLayer).not.toHaveBeenCalled();
  });

  it("asks for nothing before there are points to route between", async () => {
    const map = fakeMap();

    renderHook(() => useGetDirections({ points: [], map }), { wrapper });

    // Settles anything the effect might have started before asserting it
    // started nothing, so the negative is not true merely by being early.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(directionsFetches()).not.toHaveBeenCalled();
  });
});

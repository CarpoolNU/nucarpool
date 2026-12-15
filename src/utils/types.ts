import { Permission, RequestStatus, Role } from "@prisma/client";
import { Status } from "@prisma/client";
import type { AppRouter } from "../server/router";
import { inferRouterOutputs } from "@trpc/server";

type RouterOutput = inferRouterOutputs<AppRouter>;
/**
 * Admin dashboard shapes.
 *
 * The dashboard renders from finished aggregates the router returns; it does
 * not download tables and reduce them in the browser. These describe that
 * contract.
 */

/** Everything `UserManagement` needs to list users and change a permission. */
export type AdminUser = {
  id: string;
  /** Nullable because `User.email` is, and `getAllUsers` returns it as read. */
  email: string | null;
  permission: Permission;
  /**
   * The user's single `CarpoolSearch`, or an empty array for someone who never
   * onboarded. Nested rather than flattened, unlike the `user.me` shape, because
   * this list is read straight from Prisma by `getAllUsers` and nothing merges
   * it — see the data-model note in `CLAUDE.md` about flat in the frontend not
   * meaning flat in storage.
   *
   * Present so the user-management screen can tell whether `setUserToViewer`
   * applies to a row: it does not for a user who is already a VIEWER, and the
   * server refuses it for one who is in a carpool group.
   */
  carpoolSearches: { role: Role; carpoolId: string | null }[];
};

/** One row of `AdminAuditLog`, as `getAuditLog` returns it. */
export type AdminAuditLogEntry =
  RouterOutput["user"]["admin"]["getAuditLog"]["entries"][number];

/** The narrow per-user projection `summariseUsers` reduces, one row per user. */
export type AdminUserRow = {
  isOnboarded: boolean;
  role: Role;
  status: Status;
  daysWorking: string;
  carpoolId: string | null;
};

/**
 * One city's row in the drivers-vs-riders chart, as `summariseSupplyByCity`
 * builds it. `city` is the label to draw: a normalised city name, or the
 * `Unknown`/`Other` bucket name that `kind` says it is.
 *
 * `ridersPerDriver` is `null` where there is no driver to divide by, never
 * `Infinity` - it does not survive JSON, and "no driver" is what `stranded`
 * already says. `stranded` is decided here once so the chart, the table and
 * the CSV cannot disagree about which cities it marks.
 */
export type AdminSupplyRow = {
  city: string;
  kind: "city" | "unknown" | "other";
  drivers: number;
  riders: number;
  openSeats: number;
  ridersPerDriver: number | null;
  stranded: boolean;
};

/** One `GROUP BY` row from the database, before city names are normalised. */
export type AdminSupplyQueryRow = {
  city: string;
  drivers: number;
  riders: number;
  openSeats: number;
};

/**
 * One weekday's row in the drivers-vs-riders-by-day chart, as
 * `summariseDaysByWeekday` builds it. `day` is the full name, `Sunday` first,
 * because that is the index order of `daysWorking`.
 *
 * `stranded` is decided once, here, so the chart, the table and the CSV cannot
 * disagree about which days they mark: riders are available and no driver is.
 */
export type AdminWeekdayRow = {
  day: string;
  drivers: number;
  riders: number;
  stranded: boolean;
};

/**
 * Active drivers and riders by the weekday they are available, plus the ones
 * who named no weekday at all.
 *
 * `unspecified` is a head count of people, not a day: a person who works
 * Monday and Tuesday is in two `days` rows and in `unspecified` never, and one
 * who works no day is in `unspecified` only. So `days` cannot be summed to the
 * population, and `unspecified` is what keeps the population reconcilable.
 */
export type AdminDaysByWeekday = {
  days: AdminWeekdayRow[];
  unspecified: { drivers: number; riders: number };
};

/** Active/Inactive x Onboarded/Not, split by role. */
export type AdminUserCounts = {
  totalAO: number;
  totalANO: number;
  totalIO: number;
  totalINO: number;
  driverAO: number;
  driverANO: number;
  driverIO: number;
  driverINO: number;
  riderAO: number;
  riderANO: number;
  riderIO: number;
  riderINO: number;
  viewerAO: number;
  viewerANO: number;
  viewerIO: number;
  viewerINO: number;
};

export type ConversationStats = {
  totalConversationCount: number;
  totalWithMsgCount: number;
  avgConvWithMsg: number;
  avgMsg: number;
};

/**
 * The three counts the admin request funnel is drawn from. A snapshot of the
 * platform *now*, never a history: a `Request` row and its group are erased
 * when a pair parts, so nothing here can be read as a lifetime rate.
 *
 * `ridersInGroup` counts riders and not every member. One accepted request
 * joins a rider to a group whose driver has no request of their own to be
 * counted, so a count of every member would exceed the accepted requests
 * before it by construction. See `buildFunnelStages`.
 */
export type RequestFunnel = {
  requestsSent: number;
  requestsAccepted: number;
  ridersInGroup: number;
};

/** What `user.admin.getDashboardStats`/`getDashboardSeries` resolve, for the CSV export. */
export type AdminDashboardStats =
  RouterOutput["user"]["admin"]["getDashboardStats"];
export type AdminDashboardSeries =
  RouterOutput["user"]["admin"]["getDashboardSeries"];
export type AdminCampaignSeries =
  RouterOutput["user"]["admin"]["getCampaignSeries"];
export type AdminCampaignExport =
  RouterOutput["user"]["admin"]["getCampaignExport"];
/** One Data-tab export's dataset: the PDF and every CSV are built from it (SCRUM-832). */
export type AdminReportDataset =
  RouterOutput["user"]["admin"]["getReportDataset"];

export type OnboardingFormInputs = {
  role: Role;
  status: Status;
  seatAvail?: number;
  companyName?: string;
  companyAddress?: string;
  startAddress?: string;
  preferredName?: string;
  pronouns?: string;
  daysWorking?: boolean[];
  startTime?: Date | null;
  endTime?: Date | null;
  coopStartDate?: Date | null;
  coopEndDate?: Date | null;
  bio?: string;
};
export type UserInfo = {
  role: Role;
  status: Status;
  seatAvail: number;
  companyName: string;
  startAddress: string;
  preferredName: string;
  pronouns: string;
  startTime: Date | null;
  endTime: Date | null;
  coopStartDate: Date | null;
  coopEndDate: Date | null;
  bio: string;
  companyCoordLng: number;
  companyCoordLat: number;
  startCoordLng: number;
  startCoordLat: number;
  companyAddress: string;
  daysWorking: boolean[];
  startStreet: string;
  startCity: string;
  startState: string;
  companyStreet: string;
  companyCity: string;
  companyState: string;
};
export type FiltersState = {
  days: number;
  flexDays: number;
  startDistance: number;
  endDistance: number;
  daysWorking: string;
  startTime: number;
  endTime: number;
  startDate: Date;
  endDate: Date;
  dateOverlap: number;
  favorites: boolean;
  messaged: boolean;
};

export type MapUser = {
  id: string;
  name: string | null;
  email: string | null;
  role: Role;
  status: Status;
  seatAvail: number;
  companyName: string;
  daysWorking: string;
  startTime: Date | null;
  endTime: Date | null;
  coopStartDate: Date | null;
  coopEndDate: Date | null;
  preferredName: string;
  companyAddress: string;
  companyCoordLng: number;
  companyCoordLat: number;
  startCoordLat: number;
  startCoordLng: number;
  carpoolId: string | null;
};

// PublicUser - describes a user's public data
// This represents merged data from User + CarpoolSearch + Location
export type PublicUser = {
  id: string;
  name: string | null;
  /**
   * Present only when the viewer already has a mutual relationship with this
   * user - the same carpool group, or a request between them that was
   * *accepted*. A request the viewer merely sent proves nothing about the
   * person it names, because anyone can create one unilaterally; see
   * `convertRequestCounterpart`.
   *
   * Optional rather than nullable-and-always-set on purpose: `email` is
   * supplied only by `convertCarpoolSearchToPublicWithExactHome`, never by the
   * bulk-list endpoints that return every active user's data to any signed-in
   * viewer. Making it optional is what lets the type system tell the two
   * payloads apart, rather than leaving the distinction to whoever remembers
   * it.
   */
  email?: string | null;
  image: string | null;
  bio: string;
  preferredName: string;
  pronouns: string;
  role: Role;
  status: Status;
  seatAvail: number;
  companyName: string;
  startAddress: string;
  startCoordLng: number;
  startCoordLat: number;
  companyAddress: string;
  companyCoordLng: number;
  companyCoordLat: number;
  daysWorking: string;
  startTime: Date | null;
  endTime: Date | null;
  coopStartDate: Date | null;
  coopEndDate: Date | null;
  carpoolId: string | null;
};

export type Request = {
  id: string;
  message: string;
  /**
   * PENDING until the request is accepted, ACCEPTED afterwards.
   * Declining deletes the row, so there is no third state. An ACCEPTED request
   * is kept because the pair's conversation hangs off it.
   */
  status: RequestStatus;
  fromUserId: string;
  toUserId: string;
  fromUser: PublicUser | null;
  toUser: PublicUser | null;
  conversation?: Conversation | null;
  conversationId: string | null;
  dateCreated: Date;
};

export type ValidRequest = Omit<Request, "fromUser" | "toUser"> & {
  fromUser: PublicUser;
  toUser: PublicUser;
};

export type EnhancedPublicUser = PublicUser & {
  isFavorited: boolean;
  incomingRequest?: ValidRequest;
  outgoingRequest?: ValidRequest;
};

/**
 * User type returned from user.me query
 * This represents a User with CarpoolSearch and Location data merged in
 * via the adapter pattern in the backend
 */
export type User = {
  id: string;
  name: string | null;
  email: string | null;
  emailVerified: Date | null;
  image: string | null;
  bio: string;
  preferredName: string;
  pronouns: string;
  permission: Permission;
  isOnboarded: boolean;
  licenseSigned: boolean;
  /**
   * When the terms were accepted and which wording was accepted. Both null for
   * every row that accepted before these columns existed, which is the only
   * thing that separates that untrusted cohort from a real acceptance. Read
   * them through `needsTermsAcceptance` in `src/utils/termsAcceptance.ts`
   * rather than comparing versions at a call site.
   */
  licenseSignedAt: Date | null;
  licenseVersion: string | null;
  dateCreated: Date;
  dateModified: Date;
  // Fields merged from CarpoolSearch
  /**
   * Whether the user has a `CarpoolSearch` row at all, as opposed to `role`
   * falling back to `VIEWER` because there is none yet.
   */
  hasCarpoolSearch: boolean;
  role: Role;
  status: Status;
  seatAvail: number;
  companyName: string;
  daysWorking: string;
  startTime: Date | null;
  endTime: Date | null;
  coopStartDate: Date | null;
  coopEndDate: Date | null;
  carpoolId: string | null;
  /**
   * Group ride preferences. Real columns; null and `""` both read as empty,
   * resolved through `resolveGroupDetails`.
   */
  groupNotes: string | null;
  groupMusicPreference: string | null;
  groupConversationStyle: string | null;
  // Fields merged from Location (homeLocation)
  startCoordLng: number;
  startCoordLat: number;
  startStreet: string;
  startCity: string;
  startState: string;
  startAddress: string;
  // Fields merged from Location (companyLocation)
  companyCoordLng: number;
  companyCoordLat: number;
  companyStreet: string;
  companyCity: string;
  companyState: string;
  companyAddress: string;
};

export type GeoJsonUsers = RouterOutput["mapbox"]["geoJsonUserList"];

export type CarpoolAddress = {
  place_name: string;
  center: [longitude: number, latitude: number];
  street?: string;
  city?: string;
  state?: string;
};
export type CarpoolFeature = {
  id: string;
  place_name: string;
  center: [number, number];
  street?: string;
  city?: string;
  state?: string;
  // feature properties
  geometry?: any;
  properties?: any;
  type?: string;
};

export type ButtonInfo = {
  text: string;
  onPress: (user: PublicUser) => void;
  color: string;
};

type Admin = {
  iso_3166_1_alpha3: string;
  iso_3166_1: string;
};

export type Conversation = {
  id: string;
  requestId: string;
  messages: Message[];
};

export type Message = {
  id: string;
  conversationId: string;
  content: string;
  isRead: boolean;
  userId: string;
  dateCreated: Date;
};

type Notification = {
  details: {
    message: string;
  };
  subtype: string;
  type: string;
  geometry_index_end: number;
  geometry_index_start: number;
};

type Leg = {
  via_waypoints: any[]; // Replace with appropriate type
  admins: Admin[];
  notifications: Notification[];
  weight_typical: number;
  duration_typical: number;
  weight: number;
  duration: number;
  steps: any[]; // Replace with appropriate type
  distance: number;
  summary: string;
};

type Waypoint = {
  distance: number;
  name: string;
  location: [number, number];
};

type Route = {
  weight_typical: number;
  duration_typical: number;
  weight_name: string;
  weight: number;
  duration: number;
  distance: number;
  legs: Leg[];
  geometry: string;
};

export type DirectionsResponse = {
  routes: Route[];
  waypoints: Waypoint[];
  code: string;
  uuid: string;
};

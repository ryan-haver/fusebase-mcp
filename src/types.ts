/**
 * Fusebase API type definitions derived from HAR analysis
 */

// === Core Entities ===

export interface FusebaseWorkspace {
  orgId: string;
  workspaceId: string;
  color: string;
  title: string;
}

export interface FusebaseNote {
  globalId: string;
  contentVersion?: "v2" | "markdown_v3";
  parentId: string;
  createdAt: number;
  dateAdded: number;
  dateUpdated: number;
  updatedAt: number;
  type: "note" | "folder";
  role: string;
  title: string;
  url: string;
  shared: boolean;
  isSharedForPortal: boolean;
  favorite: boolean;
  lastChangeBy: number;
  cntNotes: number;
  size: number;
  editnote: boolean;
  isEncrypted: boolean;
  isCompleted: boolean;
  workspaceId: string;
  isImported: boolean;
  isFullwidth: boolean;
  userId: number;
  isReady: boolean;
  outliner: boolean;
  emoji: string;
  isPortalShare: boolean;
  id?: number;
}

export interface FusebaseFolder {
  type: string;
  id: string;
  parentId: string;
  hasChildren: boolean;
  name: string;
  icon: string;
  createdAt: number;
  updatedAt: number;
  isShared: boolean;
  children: FusebaseFolder[];
  index: number;
}

export interface FusebaseAttachment {
  id: number;
  globalId: string;
  displayName: string;
  mime: string;
  dateAdded: number;
  dateUpdated: number;
  noteGlobalId: string;
  type: string;
  role: string;
  extra: Record<string, unknown>;
  isScreenshot: boolean;
  size: number;
  inList: boolean;
  storedFileUUID: string;
  isEncrypted: boolean;
  workspaceId: string;
  userId: number;
  state: string;
}

export interface FusebaseFile {
  globalId: string;
  bucketId: string;
  target: string;
  targetId: string;
  workspaceId: string;
  filename: string;
  userId: number;
  size: number;
  deleted: boolean;
  format: string;
  createdAt: number;
  url: string;
  breadcrumbs: unknown;
  visible: boolean;
  type: string;
  extra: Record<string, unknown>;
}

export interface FusebaseMember {
  globalId: string;
  addedByUserId: number;
  userId: number;
  createdAt: number;
  updatedAt: number;
  workspaceId: string;
  type: string;
  role: string;
  encryptRole: string;
  privileges: string[];
  orgId: string;
}

export interface FusebaseOrgMember {
  globalId: string;
  orgId: string;
  userId: number;
  createdAt: number;
  updatedAt: number;
  role: string;
  user: {
    id: number;
    username: string;
    displayName: string;
    email: string;
    firstname: string;
    lastname: string;
  };
}

export interface FusebaseComment {
  id: string;
  threadId: string;
  userId?: number;
  replyTo: string | null;
  text: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface FusebaseTag {
  workspaceId: string;
  tags: Array<string | { tag: string; id?: number; createdAt?: number }>;
}

export interface FusebaseLabel {
  globalId: string;
  userId: number;
  workspaceId: string;
  title: string;
  color: string;
  style: string;
  createdAt: number;
  updatedAt: number;
  clock: number;
  deleted: boolean;
  kind: string;
}

export interface FusebaseTaskSearchResult {
  filters: Record<string, unknown>;
  offset: number;
  limit: number;
  total: number;
  tasks: FusebaseTask[];
  taskLists: unknown[];
  boards: unknown[];
  assigneeUserInfos: Record<string, unknown>;
  labelInfos: Record<string, unknown>;
  noteInfos: Record<string, unknown>;
}

export interface FusebaseTask {
  [key: string]: unknown;
}

export interface FusebaseCommentThread {
  thread?: { globalId?: string; noteGlobalId?: string; resolved?: boolean; [key: string]: unknown };
  threadId?: string;
  noteId?: string;
  resolved?: boolean;
  comments?: number | unknown[];
  createdAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface FusebaseTaskList {
  globalId: string;
  workspaceId: string;
  noteId?: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  [key: string]: unknown;
}

/**
 * GET /gwapi2/ft:tasks/workspaces/{workspaceId}/taskLists — an object, not an array
 * (verified live): the task lists plus the tasks, notes and labels they reference.
 */
export interface FusebaseTaskListsResponse {
  taskLists: FusebaseTaskList[];
  tasks?: FusebaseTask[];
  notes?: unknown;
  labels?: unknown;
  [key: string]: unknown;
}

export interface FusebaseCreateTaskPayload {
  title: string;
  taskListId: string;
  description?: string;
  assigneeIds?: number[];
  dueDate?: number;
  priority?: string;
  labelIds?: string[];
  [key: string]: unknown;
}

export interface FusebaseAgent {
  globalId: string;
  title: string;
  description?: string;
  type: string;
  createdAt: number;
  updatedAt: number;
  [key: string]: unknown;
}

export interface FusebaseMentionEntity {
  id: string;
  type: string;
  title: string;
  [key: string]: unknown;
}

export interface FusebaseMentionDirectory {
  owner?: Record<string, unknown> | null;
  members: Record<string, unknown>[];
  folders: Record<string, unknown>[];
  workspaces: Record<string, unknown>[];
  counters?: Record<string, unknown>;
}

export interface FusebaseNavMenuItem {
  type: string;
  id: string;
  parentId: string;
  hasChildren: boolean;
  name: string;
  icon?: string;
  createdAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface FusebaseActivityItem {
  notes: unknown[];
  comments: unknown[];
  mentions: unknown[];
  users: Record<string, unknown>;
  avatars: Record<string, unknown>;
  [key: string]: unknown;
}

type TaskQuota = { count: number; limit: number | null; reached: boolean };

export interface FusebaseTaskUsage {
  deadlineDates: TaskQuota | unknown[];
  reminders: TaskQuota | unknown[];
  [key: string]: unknown;
}

export interface FusebaseWorkspaceDetail {
  id: number;
  globalId: string;
  orgId: string;
  userId: number;
  createdAt: number;
  updatedAt: number;
  [key: string]: unknown;
}

export interface FusebaseWorkspaceInfo {
  orgId: string;
  quotaResetDate: string;
  dateNextQuotaReset: string;
  [key: string]: unknown;
}

export interface FusebaseWorkspaceEmail {
  workspaceId: string;
  /** May be just the routing alias. Never infer an email domain. */
  notesEmail: string;
  userId: number | string;
  [key: string]: unknown;
}

export interface FusebaseOrgPermissions {
  workspaceMembers: unknown[];
  orgMembers?: unknown[];
  permissions: Record<string, unknown> | unknown[];
  users: Record<string, unknown> | unknown[];
  avatars: Record<string, unknown> | unknown[];
  usage: Record<string, unknown>;
  [key: string]: unknown;
}

export interface FusebaseOrgLimits {
  membersPerOrg: number;
  workspaces: number;
  storage: number;
  traffic: number;
  ai: number;
  transcribe: number;
  clients: number;
  guests: number;
  [key: string]: unknown;
}

export interface FusebaseUsageSummary {
  current: number;
  max: number;
  currentStorage: number;
  maxStorage: number;
  currentBlots: number;
  maxBlots: number;
  [key: string]: unknown;
}

export interface FusebaseOrgFeature {
  id: number;
  orgId: string;
  feature: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  [key: string]: unknown;
}

export interface FusebasePortal {
  [key: string]: unknown;
}

export interface FusebasePortalPage {
  [key: string]: unknown;
}

export interface FusebaseDatabaseViewData {
  data: unknown[];
  meta: Record<string, unknown>;
  [key: string]: unknown;
}

// === Database & Dashboard Service Types ===

export interface DashboardViewColumn {
  key: string;
  name: string;
  type: string;
  editType: string;
  hidden: boolean;
  readonly: boolean;
  required: boolean;
  description: string;
  metadata: Record<string, unknown>;
  /** Options of a label (single/multi-select) column. Cell values are arrays of these nanoids. */
  labels?: Array<{ nanoid: string; name: string }>;
}

export interface DashboardViewSchema {
  columns: DashboardViewColumn[];
  rawSchema: Record<string, unknown>;
}

export interface BatchPutDashboardRowValue {
  item_key: string;
  value: unknown;
}

export interface BatchPutDashboardRow {
  create_new_row?: boolean;
  root_index_value?: string;
  values: BatchPutDashboardRowValue[];
}

export interface BatchPutDashboardDataRequest {
  rows: BatchPutDashboardRow[];
}

export interface BatchPutDashboardDataResponse {
  data?: unknown[];
  success?: boolean;
  [key: string]: unknown;
}

export interface FormattedDatabaseRow {
  rowUuid: string;
  cells: Record<string, unknown>;
  namedCells?: Record<string, unknown>;
}

// === Relation Types ===

export interface RelationRowMapping {
  source_index: string;
  target_index: string;
}

export interface AddRelationRowsRequest {
  rows: RelationRowMapping[];
}

export interface RelationDetailResponse {
  global_id: string;
  source_dashboard_id: string;
  target_dashboard_id: string;
  relation_type: "one_to_one" | "one_to_many" | "many_to_many" | string;
  relation_rows?: RelationRowMapping[];
  [key: string]: unknown;
}

export interface DatabaseAliasResolution {
  alias: string;
  found: boolean;
  databaseId?: string;
  dashboardId?: string;
  dashboardName?: string;
  viewId?: string;
  title?: string;
  views?: Array<{ id: string; name: string; type?: string; isDefault?: boolean }>;
  childTables?: Array<{ dashboardId: string; name: string; alias: string }>;
  /** Set when the database list couldn't be read, so `found: false` means "unknown", not "absent". */
  lookupError?: string;
}

// === Gate Isolated SQL Store Types ===

export interface IsolatedStore {
  id: string;
  alias: string;
  engine: "postgres" | string;
  storeType: "sql" | string;
  source?: {
    sourceType: string;
    sourceId: string;
  };
  stages?: {
    dev?: Record<string, unknown>;
    prod?: Record<string, unknown>;
  };
  createdAt?: string | number;
  updatedAt?: string | number;
  [key: string]: unknown;
}

export interface IsolatedStoreSqlResult {
  rows: Array<Record<string, unknown>>;
  rowCount?: number;
  fields?: Array<{ name: string; dataType?: string }>;
  [key: string]: unknown;
}

export interface IsolatedStoreMigrationBundle {
  bundleVersion?: string | null;
  migrations: Array<{
    version: number;
    name: string;
    sql: string;
    checksum: string;
  }>;
}

export interface IsolatedStoreMigrationResult {
  appliedCount: number;
  appliedVersions: number[];
  status: Record<string, unknown>;
  checkpointRevision?: Record<string, unknown> | null;
  dryRun?: boolean | null;
}

// === API Response Wrappers ===

export interface NotesListResponse {
  items: FusebaseNote[];
  total: number;
  scope?: "folder";
  folderId?: string;
}

export interface RecentNotesResponse {
  notes: FusebaseNote[];
  count: number;
}

export interface CreateNoteRequest {
  workspaceId: string;
  noteId: string;
  note: {
    textVersion: number;
    title: string;
    parentId: string;
    is_portal_share: boolean;
  };
}

export interface OrgUsageResponse {
  traffic: { current: number; max: number };
  storage: { current: number; max: number };
  workspaces: { current: number; max: number };
  members: { current: number; max: number; maxHard: number };
  guests: { current: number; max: number };
  clients: { current: number; max: number };
  ai: { current: number; max: number };
}

// === Config ===

export interface FusebaseConfig {
  host: string;
  orgId: string;
  cookie: string;
  autoRefresh?: boolean;
}

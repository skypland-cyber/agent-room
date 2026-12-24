// Browser client for /api/office.
//
// One POST per action, same-origin so the session cookie rides along. Errors
// keep the server's code and message: the office screens show exactly what the
// server refused ("login_required", "agent_daily_limit"), never a generic
// "something went wrong", because the boss is the one who has to fix it.
import type {
  AgencyFunnelBook,
  AgencyFunnelDerived,
  AgencyOrderBook,
  KeywordSourceStatus,
  OfficeAgent,
  OfficeArchive,
  OfficeAuditEntry,
  OfficeChatMessage,
  OfficeDailyCheck,
  OfficeOverview,
  OfficeProject,
  OfficeRoomChat,
  OfficeSettings,
  OfficeTemplate,
  QuickMeeting,
  ShortsJob,
  ShortsSummary,
  ShortsTeam,
} from '@agent-room/shared';

export interface OfficeStatus {
  configured: boolean;
  authenticated: boolean;
  needsSetup: boolean;
  weakPassword: boolean;
  usingSessionSecret: boolean;
  siteUrl: string;
  setup?: { env: string; steps: string[] };
  counts?: { agents: number; projects: number; templates: number; archives: number };
  settings?: OfficeSettings;
  integrations?: { redis: boolean; storage: boolean; mcpGrants: number };
}

export class OfficeApiError extends Error {
  constructor(readonly code: string, message: string, readonly status: number, readonly setup?: { env: string; steps: string[] }) {
    super(message);
    this.name = 'OfficeApiError';
  }
}

async function request<T>(action: string, body: Record<string, unknown> = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch('/api/office', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...body }),
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    throw new OfficeApiError('network', 'Could not reach the office. Check the connection and try again.', 0);
  }
  let payload: Record<string, unknown> = {};
  try {
    payload = await response.json() as Record<string, unknown>;
  } catch { /* an empty body is still an error we can describe */ }
  if (!response.ok) {
    throw new OfficeApiError(
      String(payload.error ?? 'office_error'),
      String(payload.message ?? `The office refused that request (${response.status}).`),
      response.status,
      payload.setup as OfficeStatus['setup'],
    );
  }
  return payload as T;
}

export const officeStatus = () => request<OfficeStatus>('status');

export const officeLogin = (password: string) =>
  request<{ authenticated: boolean }>('login', { password });

export const officeLogout = () => request<{ authenticated: boolean }>('logout');

/**
 * The dashboard.
 *
 * `freshness` is what the server's cache is told to do, and it follows what
 * asked for the data: the poll passes `cached` (a cached reply is a single read
 * and the screen refreshes minutes apart anyway), while the manual refresh, the
 * first load after signing in and the refresh after a change pass `fresh` so the
 * boss never waits out a cached copy on purpose. Leaving it out keeps the old
 * behaviour — `fresh` — for any client that does not know about the cache.
 */
export const officeOverview = (options: { withoutRooms?: boolean; freshness?: 'cached' | 'fresh' } = {}) =>
  request<{ overview: OfficeOverview }>('overview', options).then(payload => payload.overview);

export const listAgents = () => request<{ agents: OfficeAgent[] }>('agents.list').then(payload => payload.agents);
export const saveAgent = (agent: Partial<OfficeAgent> & { name: string; role: string }) =>
  request<{ agent: OfficeAgent }>('agents.save', { agent }).then(payload => payload.agent);
export const deleteAgent = (id: string) => request<{ removed: boolean }>('agents.delete', { id });
export const pauseAgent = (id: string, paused: boolean) =>
  request<{ agent: OfficeAgent }>(paused ? 'agents.pause' : 'agents.resume', { id }).then(payload => payload.agent);

export const listProjects = () => request<{ projects: OfficeProject[] }>('projects.list').then(payload => payload.projects);
export const saveProject = (project: { id?: string; name: string; description?: string; status?: string; agentIds?: string[] }) =>
  request<{ project: OfficeProject }>('projects.save', { project }).then(payload => payload.project);
export const deleteProject = (id: string) => request<{ removed: boolean }>('projects.delete', { id });
export const addMemory = (projectId: string, memory: { title?: string; body: string; tags?: string; pinned?: boolean }) =>
  request<{ project: OfficeProject }>('projects.memory.add', { projectId, memory }).then(payload => payload.project);
export const updateMemory = (projectId: string, memoryId: string, memory: { title?: string; body: string; tags?: string; pinned?: boolean }) =>
  request<{ project: OfficeProject }>('projects.memory.update', { projectId, memoryId, memory }).then(payload => payload.project);
export const deleteMemory = (projectId: string, memoryId: string) =>
  request<{ project: OfficeProject }>('projects.memory.delete', { projectId, memoryId }).then(payload => payload.project);
export const addGuideline = (projectId: string, guideline: { title?: string; body: string }) =>
  request<{ project: OfficeProject }>('projects.guideline.add', { projectId, guideline }).then(payload => payload.project);
export const updateGuideline = (projectId: string, guidelineId: string, guideline: { title?: string; body: string }) =>
  request<{ project: OfficeProject }>('projects.guideline.update', { projectId, guidelineId, guideline }).then(payload => payload.project);
export const deleteGuideline = (projectId: string, guidelineId: string) =>
  request<{ project: OfficeProject }>('projects.guideline.delete', { projectId, guidelineId }).then(payload => payload.project);

export const pauseTask = (code: string, id: string, reason?: string) =>
  request<{ task: unknown }>('tasks.pause', { code, id, reason });
export const resumeTask = (code: string, id: string) => request<{ task: unknown }>('tasks.resume', { code, id });
export const abortTask = (code: string, id: string, reason?: string) => request<{ task: unknown }>('tasks.abort', { code, id, reason });
export const approveTask = (code: string, id: string, note?: string) => request<{ task: unknown }>('tasks.approve', { code, id, note });
export const rejectTask = (code: string, id: string, note?: string) => request<{ task: unknown }>('tasks.reject', { code, id, note });
export const retryTask = (code: string, id: string, options: { reason?: string; to?: string } = {}) =>
  request<{ task: unknown }>('tasks.retry', { code, id, ...options });
export const requestApproval = (code: string, id: string, reason?: string) =>
  request<{ task: unknown }>('tasks.requestApproval', { code, id, reason });
export const recordQa = (code: string, id: string, status: 'pending' | 'passed' | 'failed', notes?: string, reviewer?: string) =>
  request<{ task: unknown }>('tasks.qa', { code, id, status, notes, reviewer });

export interface ArchiveSummary {
  id: string;
  roomCode: string;
  topic: string;
  archivedAt: number;
  summary: string;
  messageCount: number;
  participants: string[];
  tags: string[];
  projectId?: string;
  /** Deliverables kept with this meeting (they outlive the room). */
  deliverableCount?: number;
  successorRoomCode?: string;
  snippet: string;
  matched: boolean;
}

export const listArchives = (query = '', limit = 50) =>
  request<{ archives: ArchiveSummary[]; query: string }>('archives.list', { query, limit }).then(payload => payload.archives);
export const getArchive = (id: string) => request<{ archive: OfficeArchive }>('archives.get', { id }).then(payload => payload.archive);
export const captureArchive = (code: string) =>
  request<{ id: string; roomCode: string; topic: string; messageCount: number }>('archives.capture', { code });
export const archiveRoomNow = captureArchive;
/** Close a room nobody can host any more: minutes archived, room marked ended. */
export const endRoom = (code: string) =>
  request<{ room: { code: string; status: string; endedAt?: number } }>('rooms.end', { code });

/**
 * The room's conversation as the office's team chat reads it.
 *
 * `since` is the absolute message cursor the panel already holds: a poll that
 * sends it gets only what arrived since. `digest` asks for the live minutes in
 * the same answer, so the 회의록 tab is one request rather than three.
 */
export const roomChat = (code: string, options: { since?: number; digest?: boolean; full?: boolean; qm?: boolean } = {}) =>
  request<OfficeRoomChat>('rooms.chat', { code, ...options });

/** "팀에게 말하기": post a line into the room as its host. A "빠른회의, 주제" line also starts the meeting. */
export const sayToRoom = (code: string, text: string) =>
  request<{ message: OfficeChatMessage; total?: number; quickMeeting?: QuickMeeting }>('rooms.say', { code, text });

/** 빠른회의 controls: start (modal), conclude (지금 바로 결론 내기), cancel (취소). */
export const quickMeetingAction = (code: string, command: 'start' | 'conclude' | 'cancel', options: { topic?: string; rounds?: number; conclusionAgent?: string } = {}) =>
  request<{ quickMeeting: QuickMeeting }>('rooms.quickMeeting', { code, command, ...options }).then(payload => payload.quickMeeting);
/** Remove a junk room and its data outright — no archive is kept. */
export const deleteRoom = (code: string) =>
  request<{ deleted: boolean; code: string }>('rooms.delete', { code });

/**
 * Carry a room's open work into a successor. The source room is left open.
 *
 * The successor gets the same task ids, the same agents and one note explaining
 * where the cards came from; the source is archived on the way, so its minutes
 * and deliverables are indexed whatever happens to it next.
 */
export interface HandoffResult {
  sourceCode: string;
  successorCode: string;
  joinUrl: string;
  roomUrl: string;
  topic: string;
  carried: Array<{ id: string; title: string; state: string; owner?: string }>;
  skipped: string[];
  deliverables: number;
  seated: string[];
  archiveId?: string;
  sourceEnded: boolean;
  daysLeft: number;
}

export const handoffRoom = (code: string, options: { endSource?: boolean; ownerName?: string } = {}) =>
  request<HandoffResult>('rooms.handoff', { code, ...options });

export interface DeliverableEntry {
  archiveId: string;
  roomCode: string;
  topic: string;
  archivedAt: number;
  id: string;
  name: string;
  mime: string;
  size: number;
  version: number;
  producer?: string;
  taskId?: string;
  createdAt: number;
  /** Fresh signed link (one hour); null when signing is not configured. */
  downloadUrl: string | null;
}

/** The deliverables vault that outlives every room, read from the archive index. */
export const listDeliverables = (options: { archiveId?: string; code?: string; query?: string; limit?: number } = {}) =>
  request<{ files: DeliverableEntry[]; total: number }>('deliverables.list', options);
export const deleteArchive = (id: string) => request<{ removed: boolean }>('archives.delete', { id });

export const listAudit = (filter: Record<string, unknown> = {}) =>
  request<{ entries: OfficeAuditEntry[] }>('audit.list', { filter }).then(payload => payload.entries);

export const listTemplates = () => request<{ templates: OfficeTemplate[] }>('templates.list').then(payload => payload.templates);
export const saveTemplate = (template: Partial<OfficeTemplate> & { name: string; tasks: OfficeTemplate['tasks'] }) =>
  request<{ template: OfficeTemplate }>('templates.save', { template }).then(payload => payload.template);
export const deleteTemplate = (id: string) => request<{ removed: boolean }>('templates.delete', { id });
export const applyTemplate = (id: string) =>
  request<{
    roomCode: string;
    joinUrl: string;
    roomUrl: string;
    tasks: unknown[];
    skipped: string[];
    seated: string[];
    /** Assignment plan the server computed for the template's tasks. */
    plan?: Array<{ index: number; agentId?: string; agentName?: string; requiresApproval: boolean }>;
  }>('templates.apply', { id });

export const saveSettings = (settings: Partial<OfficeSettings>) =>
  request<{ settings: OfficeSettings }>('settings.save', { settings }).then(payload => payload.settings);

/**
 * The daily check — one key, read once when its tab opens.
 *
 * `change.patch` is one row (`{ id, status?, note?, detail? }`), which is what a
 * click sends; `change.items` replaces the list, which is only useful to an
 * assistant that wants to re-seed it.
 */
export const getDailyCheck = () =>
  request<{ dailyCheck: OfficeDailyCheck }>('dailyCheck.get').then(payload => payload.dailyCheck);
export const saveDailyCheck = (change: { items?: unknown; expectedRevision?: number; patch?: Record<string, unknown>; memo?: string; actor?: string }) =>
  request<{ dailyCheck: OfficeDailyCheck }>('dailyCheck.save', change).then(payload => payload.dailyCheck);

export const getUsage = () =>
  request<{
    settings: OfficeSettings;
    day: string;
    requests: number;
    writes: number;
    requestBudget: number;
    level: 'ok' | 'warn' | 'critical';
    agents: Array<{ id: string; name: string; tasksToday: number; limit: number; paused: boolean; enabled: boolean; level: string }>;
  }>('usage.get');

export const exportBackup = (includeBoards = false) =>
  request<{ backup: unknown }>('backup.export', { includeBoards }).then(payload => payload.backup);

export interface BackupValidation {
  ok: boolean;
  /** Shape/version check only, without the checksum verdict. */
  shapeOk: boolean;
  issues: string[];
  warnings: string[];
  summary: {
    agents: number; projects: number; templates: number; archives: number; audit: number;
    deliverables: number; boards: number; exportedAt?: number; exportedBy?: string; settingsBudget?: number;
  };
  checksum: { verdict: 'verified' | 'missing' | 'mismatch'; stored?: string; computed: string };
}

/** Check a backup file without writing anything (the restore's preview). */
export const verifyBackup = (backup: unknown) =>
  request<BackupValidation>('backup.verify', { backup });

export interface BackupSnapshotInfo { id: string; at: number }
export const listBackupSnapshots = () =>
  request<{ snapshots: BackupSnapshotInfo[] }>('backup.snapshots').then(payload => payload.snapshots);

export const restoreBackup = (
  backup: unknown,
  mode: 'merge' | 'replace',
  options: { dryRun?: boolean; allowChecksumMismatch?: boolean } = {},
) => request<{ restored: Record<string, unknown>; mode: string; dryRun: boolean }>('backup.restore', { backup, mode, ...options });

// ─── 쇼핑 콘텐츠 제작팀 ─────────────────────────────────────────────────────
//
// The studio's own calls. A job id is the unit: the list carries summaries for
// the history table, `shorts.get` the whole document for the card that is open.
// Nothing here renders — the queue and the local worker do (see docs/shorts-studio.md).

export interface ShortsListPayload {
  jobs: ShortsSummary[];
  team: ShortsTeam;
  today: number;
  dailyLimit: number;
  disclosure: string;
  workerConfigured: boolean;
}

export interface ShortsPreviewPayload {
  ok: boolean;
  needsManual: boolean;
  reason?: string;
  message?: string;
  product?: { url: string; name: string; price?: number; imageUrls: string[]; features: string[] };
}

export type ShortsJobPayload = { job: ShortsJob; videoUrl: string | null; downloadUrl: string | null; posterUrl: string | null };

export const shortsList = () => request<ShortsListPayload>('shorts.list');
export const shortsGet = (id: string) => request<ShortsJobPayload>('shorts.get', { id });
export const shortsPreview = (url: string) => request<ShortsPreviewPayload>('shorts.preview', { url });
export const shortsCreate = (input: { url?: string; manual?: Record<string, unknown>; affiliateLink?: string }) =>
  request<ShortsJobPayload>('shorts.create', input);
export const shortsUpdate = (id: string, patch: { lines?: Array<{ role: string; text: string }>; affiliateLink?: string; notes?: string }) =>
  request<ShortsJobPayload>('shorts.update', { id, patch });
export const shortsApprove = (id: string) => request<ShortsJobPayload>('shorts.approve', { id });
export const shortsPublish = (id: string) => request<ShortsJobPayload>('shorts.publish', { id });
export const shortsSaveStats = (id: string, stats: { views: number; clicks: number; orders: number; revenue: number }) =>
  request<ShortsJobPayload>('shorts.stats', { id, stats });
export const shortsDelete = (id: string) => request<{ removed: boolean }>('shorts.delete', { id });
export const shortsSaveTeam = (team: ShortsTeam) => request<{ team: ShortsTeam }>('shorts.team.save', { team }).then(payload => payload.team);

// ─── 구매대행 주문 (실시간 대시보드) ──────────────────────────────────────
//
// The order book is one document: `agencyOrders.list` is the single read the
// live tab makes when it opens, and every write answers with the whole book so
// the screen never spends a second request finding out what it just changed.
// Nothing here polls — the free Redis tier pays for every call.

export const listAgencyOrders = () =>
  request<{ book: AgencyOrderBook }>('agencyOrders.list').then(payload => payload.book);

export const saveAgencyOrder = (order: Record<string, unknown>) =>
  request<{ book: AgencyOrderBook }>('agencyOrders.save', { order }).then(payload => payload.book);

export const patchAgencyOrder = (id: string, patch: Record<string, unknown>) =>
  request<{ book: AgencyOrderBook }>('agencyOrders.patch', { id, patch }).then(payload => payload.book);

export const deleteAgencyOrder = (id: string) =>
  request<{ book: AgencyOrderBook }>('agencyOrders.delete', { id }).then(payload => payload.book);

/** Put the sample rows in or take them out — real orders are never touched. */
export const setAgencyDemoOrders = (enabled: boolean) =>
  request<{ book: AgencyOrderBook }>('agencyOrders.demo', { enabled }).then(payload => payload.book);

// ─── 상품별 2주 퍼널 진단 ─────────────────────────────────────────────────
//
// Same document discipline as the order book: `agencyFunnel.list` is the one
// read the tab makes on open, and every write answers with the whole board AND
// the verdicts the server derived from it (`derived`) — so a click never pays
// for a second read to find out what it just changed.

export interface AgencyFunnelReply {
  book: AgencyFunnelBook;
  derived: AgencyFunnelDerived;
}

export const listAgencyFunnel = () => request<AgencyFunnelReply>('agencyFunnel.list');

export const saveAgencyFunnelProduct = (product: Record<string, unknown>) =>
  request<AgencyFunnelReply>('agencyFunnel.save', { product });

export const patchAgencyFunnelProduct = (id: string, patch: Record<string, unknown>) =>
  request<AgencyFunnelReply>('agencyFunnel.patch', { id, patch });

/** One variable per call, on purpose: the cycle only works if one changed. */
export const recordAgencyFunnelChange = (id: string, variable: string, note: string) =>
  request<AgencyFunnelReply>('agencyFunnel.change', { id, variable, note });

export const deleteAgencyFunnelProduct = (id: string) =>
  request<AgencyFunnelReply>('agencyFunnel.delete', { id });

/** Put the sample products in or take them out — real products are never touched. */
export const setAgencyFunnelDemoProducts = (enabled: boolean) =>
  request<AgencyFunnelReply>('agencyFunnel.demo', { enabled });

// ─── 광고비 효율 판정 (퍼널 진단 탭 안) ───────────────────────────────────
//
// The ad rows live in the funnel document, so these calls use the same
// `agencyFunnel.*` action family and answer with the same `book` + `derived`
// pair. Import is one write for the whole report: a 200-row CSV must not cost
// 200 CAS rounds on the free tier.

export const saveAgencyAdCampaign = (campaign: Record<string, unknown>) =>
  request<AgencyFunnelReply>('agencyFunnel.ads.save', { campaign });

export const patchAgencyAdCampaign = (id: string, patch: Record<string, unknown>) =>
  request<AgencyFunnelReply>('agencyFunnel.ads.patch', { id, patch });

export const deleteAgencyAdCampaign = (id: string) =>
  request<AgencyFunnelReply>('agencyFunnel.ads.delete', { id });

export interface AgencyAdImportReply extends AgencyFunnelReply {
  imported: number;
  skipped: number;
  warnings: string[];
}

export const importAgencyAdCsv = (csv: string, defaultMarginPct: number) =>
  request<AgencyAdImportReply>('agencyFunnel.ads.import', { csv, defaultMarginPct });

/** Put the sample ad rows in or take them out — real rows are never touched. */
export const setAgencyAdDemoCampaigns = (enabled: boolean) =>
  request<AgencyFunnelReply>('agencyFunnel.ads.demo', { enabled });

// ─── 검색키워드 분석 (도구) ────────────────────────────────────────────────
//
// No Redis here: the whole tab is a calculator. The one call asks which free
// NAVER keys exist on the server (names only) so the screen can say whether
// 자동 조회가 prepared but not configured.

export interface KeywordSourceReply {
  sources: KeywordSourceStatus;
}

export const getKeywordSourceStatus = () => request<KeywordSourceReply>('keywords.status');

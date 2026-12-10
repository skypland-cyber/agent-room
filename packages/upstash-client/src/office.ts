// Persistent storage for the AI office.
//
// Rooms expire (30 days, `room:{code}` with a TTL). The office does not: staff,
// projects, standing instructions, meeting archives, the audit log and usage
// counters all live in keys without a TTL, because they are the memory of the
// organisation rather than of one meeting.
//
// Only commands the in-memory test Redis also implements are used here
// (GET/SET/DEL/SADD/SREM/SMEMBERS/INCR/EXPIRE/RPUSH/LTRIM/LRANGE/LLEN and two
// Lua compare-and-set scripts), so the store can be tested end to end without
// a real Redis. Documents are JSON strings behind an index set instead of
// hashes or sorted sets: one entity, one key, one CAS.
import type {
  AgencyAdCampaign,
  AgencyFunnelBook,
  AgencyFunnelProduct,
  AgencyOrder,
  AgencyOrderBook,
  OfficeAgent,
  OfficeArchive,
  OfficeArchiveFile,
  OfficeAuditEntry,
  OfficeConnectionMode,
  OfficeDailyCheck,
  OfficeGuideline,
  OfficeMemoryEntry,
  OfficeProject,
  OfficeSettings,
  OfficeTemplate,
} from '@agent-room/shared';
import {
  AGENCY_AD_CSV_MAX,
  AGENCY_AD_LIMIT,
  AGENCY_AD_PATCH_FIELDS,
  AGENCY_FUNNEL_LIMIT,
  AGENCY_FUNNEL_PATCH_FIELDS,
  AGENCY_FUNNEL_VERSION,
  AGENCY_ORDER_LIMIT,
  AGENCY_ORDER_PATCH_FIELDS,
  AGENCY_ORDER_VERSION,
  applyAgencyFunnelChange,
  demoAgencyAdCampaigns,
  demoAgencyFunnelProducts,
  emptyAgencyFunnelBook,
  normalizeAgencyAdCampaign,
  normalizeAgencyFunnelBook,
  normalizeAgencyFunnelProduct,
  parseNaverAdCsv,
  OFFICE_ARCHIVE_MAX,
  OFFICE_AUDIT_RETENTION,
  OFFICE_DEFAULT_SETTINGS,
  OFFICE_MAX_GUIDELINES,
  OFFICE_MAX_MEMORY_ENTRIES,
  DAILY_CHECK_VERSION,
  DailyCheckCorruptError,
  DailyCheckStaleError,
  applyDailyCheckPatch,
  archiveMatches,
  buildMinutes,
  dailyCheckView,
  isSeedPlaceholderRow,
  demoAgencyOrders,
  emptyAgencyOrderBook,
  normalizeAgencyOrder,
  normalizeAgencyOrderBook,
  normalizeDailyCheck,
  OfficeInputError,
  normalizeOfficeSettings,
  newOfficeId,
  officeBaseName,
  seedDailyCheck,
} from '@agent-room/shared';
import type { Message, Room, Task, TaskBoard } from '@agent-room/shared';
import type { UpstashClient } from './client.js';
import { ConcurrencyError } from './errors.js';
import { backupChecksum, OFFICE_BACKUP_FORMAT, OFFICE_BACKUP_VERSION, OfficeBackupError, validateOfficeBackup, type OfficeBackup } from './officeBackup.js';

const PREFIX = 'office:v1';
const key = (...parts: string[]) => [PREFIX, ...parts].join(':');

const AGENTS = key('agents');
const PROJECTS = key('projects');
const TEMPLATES = key('templates');
const ARCHIVES = key('archives');
const AUDIT = key('audit');
const SETTINGS = key('settings');
// One key for the whole daily check: rows are read, patched and written as one
// document, because the tab shows them together and a per-row key would cost a
// read per row on the free tier.
const DAILY_CHECK = key('dailycheck');
const agentKey = (id: string) => key('agent', id);
const agentNameKey = (name: string) => key('agentname', name.trim().toLowerCase());
const projectKey = (id: string) => key('project', id);
const templateKey = (id: string) => key('template', id);
const archiveKey = (id: string) => key('archive', id);
const archiveRoomKey = (code: string) => key('archive-room', code);
const heartbeatKey = (name: string) => key('heartbeat', name.trim().toLowerCase());
export const officeUsageKey = (day: string, kind: 'requests' | 'writes') => key('usage', day, kind);
export const officeAgentUsageKey = (day: string, agentId: string) => key('usage-agent', day, agentId);

// Same compare-and-set contract as the task board, without the TTL: an office
// document is expected to outlive every meeting that touches it.
const CAS_SCRIPT =
  "-- office-cas\n" +
  "local cur = redis.call('GET', KEYS[1])\n" +
  "if ARGV[1] == 'absent' then\n" +
  "  if cur then return 0 end\n" +
  "else\n" +
  "  if cur ~= ARGV[2] then return 0 end\n" +
  "end\n" +
  "redis.call('SET', KEYS[1], ARGV[3])\n" +
  "return 1";

const CAS_ATTEMPTS = 5;

async function readJson<T>(client: UpstashClient, keyName: string): Promise<T | null> {
  const raw = await client.command<string | null>(['GET', keyName]);
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function writeJson(client: UpstashClient, keyName: string, value: unknown): Promise<void> {
  await client.command(['SET', keyName, JSON.stringify(value)]);
}

async function casJson(
  client: UpstashClient,
  keyName: string,
  mutate: (current: string | null) => string | null,
): Promise<boolean> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const current = await client.command<string | null>(['GET', keyName]);
    const next = mutate(current === undefined ? null : current);
    if (next === null) return false;
    const res = Number(await client.command<number>([
      'EVAL', CAS_SCRIPT, '1', keyName,
      current === null || current === undefined ? 'absent' : 'present',
      current ?? '',
      next,
    ]));
    if (res === 1) return true;
    await new Promise(r => setTimeout(r, 10 + Math.floor(Math.random() * 25)));
  }
  return false;
}

async function readIndex(client: UpstashClient, indexKey: string): Promise<string[]> {
  const members = await client.command<string[] | null>(['SMEMBERS', indexKey]);
  return Array.isArray(members) ? members.filter(id => typeof id === 'string' && id) : [];
}

async function readCollection<T>(client: UpstashClient, indexKey: string, entry: (id: string) => string): Promise<T[]> {
  const ids = await readIndex(client, indexKey);
  const rows = await Promise.all(ids.map(id => readJson<T>(client, entry(id))));
  return rows.filter((row): row is NonNullable<typeof row> => row !== null && row !== undefined) as T[];
}

// ─── Settings ─────────────────────────────────────────────────────────────

export async function getOfficeSettings(client: UpstashClient): Promise<OfficeSettings> {
  const stored = await readJson<Partial<OfficeSettings>>(client, SETTINGS);
  return stored ? normalizeOfficeSettings(stored) : { ...OFFICE_DEFAULT_SETTINGS };
}

export async function saveOfficeSettings(client: UpstashClient, patch: Partial<Record<keyof OfficeSettings, unknown>>): Promise<OfficeSettings> {
  const next = normalizeOfficeSettings({ ...(await getOfficeSettings(client)), ...patch });
  await writeJson(client, SETTINGS, next);
  return next;
}

// ─── AI staff ─────────────────────────────────────────────────────────────

export interface AgentHeartbeat {
  at: number;
  roomCode?: string;
  /**
   * Who is driving this seat: an outside client (`external`, the default) or the
   * person's own assistant working the seat for it (`delegated`). Stored in the
   * stamp rather than on the roster entry so the answer changes with the seat,
   * not with the staff member. Absent on stamps written before the field existed.
   */
  connectionMode?: OfficeConnectionMode;
  /** How long the seat was quiet before this stamp, when it came back from a gap. */
  gapMs?: number;
  /** The moment this stamp ended a gap; a resumed session starts here. */
  resumedAt?: number;
  /** Reconnections this seat has made, carried in the stamp it already writes. */
  reconnects?: number;
  /**
   * The client sessions polling under this name, each with the last moment it
   * was heard from.
   *
   * A seat is one worker. Two sessions under one name (a client left open, a
   * second window, an IDE that restarted without closing the old one) duplicate
   * the work: the same task claimed twice, executed twice, submitted twice.
   * Counting them needs no extra key — the stamp it already writes carries the
   * map, and an entry falls out when it stops being heard from. Absent on stamps
   * written before sessions were tracked.
   */
  sessions?: Record<string, number>;
  /** The gap of the most recent reconnection. */
  lastGapMs?: number;
  /** When the most recent silence started (`at - gapMs`). */
  lastDropAt?: number;
}

/**
 * How long a silence has to be before a new heartbeat is a *reconnection*.
 *
 * A stamp is throttled (see HEARTBEAT_THROTTLE_MS) and a listen window can run
 * for four minutes, so ordinary polling produces gaps of that size. Six minutes
 * is past every normal cadence — including a full hold plus a model turn — and
 * still short enough that a client that was killed and restarted is recognised
 * as coming back rather than as never having left.
 */
export const LINK_GAP_MS = 6 * 60_000;

/**
 * How long one session stays counted after its last stamp.
 *
 * A stamp is throttled to HEARTBEAT_THROTTLE_MS (two minutes) and a listen hold
 * can run for four, so a live session can legitimately go quiet for six. The
 * same span as LINK_GAP_MS keeps one meaning: past this, we stop claiming that
 * session is there.
 */
export const SESSION_LIVE_MS = LINK_GAP_MS;

/** Ceiling on tracked sessions per seat, so a stamp can never grow unbounded. */
const SESSION_MAX = 6;

/** Live sessions in a stamp, newest first — the count the office shows. */
export function liveSessions(stamp: Pick<AgentHeartbeat, 'sessions'> | null | undefined, now: number): string[] {
  const rows = Object.entries(stamp?.sessions ?? {})
    .filter(([, at]) => Number.isFinite(at) && now - at <= SESSION_LIVE_MS)
    .sort((a, b) => b[1] - a[1])
    .slice(0, SESSION_MAX);
  return rows.map(([id]) => id);
}

/**
 * How long one heartbeat stamp is trusted before the next listen writes again.
 *
 * This is what keeps a listening loop from being one office write per poll. The
 * dashboard's own "connected" threshold is minutes (OFFICE_HEARTBEAT_STALE_MS is
 * ten), so a two-minute stamp is fresher than anything that reads it needs — and
 * it halves the write path, which is three to four commands each (name index,
 * roster entry, the stamp itself).
 */
export const HEARTBEAT_THROTTLE_MS = 120_000;

/**
 * How often the stamp is mirrored onto the roster entry (`agent.lastHeartbeatAt`).
 *
 * The dashboard reads the heartbeat key first and only falls back to the roster
 * copy, so mirroring on every stamp was paying for a read + compare-and-set that
 * nothing depended on. Five minutes keeps the fallback usable.
 */
export const ROSTER_MIRROR_MS = 5 * 60_000;

export async function listAgents(client: UpstashClient): Promise<OfficeAgent[]> {
  const agents = await readCollection<OfficeAgent>(client, AGENTS, agentKey);
  return agents.map(agent => ({ ...agent, tags: Array.isArray(agent.tags) ? agent.tags : [] }))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
}

export async function getAgent(client: UpstashClient, id: string): Promise<OfficeAgent | null> {
  return readJson<OfficeAgent>(client, agentKey(id));
}

export async function findAgentByName(client: UpstashClient, name: string): Promise<OfficeAgent | null> {
  if (!name.trim()) return null;
  const id = await client.command<string | null>(['GET', agentNameKey(name)]);
  if (!id) return null;
  return getAgent(client, id);
}

/**
 * Roster lookup for a name that came out of a room.
 *
 * Rooms decorate display names — joinRoom suffixes a colliding one ("Gemini
 * (2)") and an agent may add its role ("망고 (총괄 매니저)") — while the roster
 * keeps one plain name per AI. Exact match first, so a staff member that really
 * is called "Claude (dev)" keeps its own entry and is never merged away.
 */
export async function findAgentForRoomName(client: UpstashClient, name: string): Promise<OfficeAgent | null> {
  const exact = await findAgentByName(client, name);
  if (exact) return exact;
  const base = officeBaseName(name);
  if (!base || base.toLowerCase() === name.trim().toLowerCase()) return null;
  return findAgentByName(client, base);
}

export async function saveAgent(client: UpstashClient, agent: OfficeAgent): Promise<OfficeAgent> {
  await writeJson(client, agentKey(agent.id), agent);
  await client.pipeline([
    ['SADD', AGENTS, agent.id],
    ['SET', agentNameKey(agent.name), agent.id],
  ]);
  return agent;
}

/** Create or update in one call. A rename keeps the old name index clean. */
export async function upsertAgent(
  client: UpstashClient,
  input: Partial<OfficeAgent> & { name: string; role: string },
  actor: string,
  now: number,
): Promise<OfficeAgent> {
  if (input.id) {
    const existing = await getAgent(client, input.id);
    if (!existing) throw new Error(`No AI staff member with id ${input.id}.`);
    const next: OfficeAgent = { ...existing, ...input, id: existing.id, updatedAt: now };
    if (next.name.trim().toLowerCase() !== existing.name.trim().toLowerCase()) {
      await client.command(['DEL', agentNameKey(existing.name)]);
    }
    return saveAgent(client, next);
  }
  const clash = await findAgentByName(client, input.name);
  if (clash) throw new Error(`An AI staff member named "${input.name}" already exists.`);
  const agent: OfficeAgent = {
    id: newOfficeId('ag'),
    name: input.name,
    role: input.role,
    tags: input.tags ?? [],
    dailyTaskLimit: input.dailyTaskLimit ?? OFFICE_DEFAULT_SETTINGS.defaultAgentDailyLimit,
    requiresApproval: input.requiresApproval ?? false,
    paused: input.paused ?? false,
    enabled: input.enabled ?? true,
    ...(input.brief ? { brief: input.brief } : {}),
    ...(input.model ? { model: input.model } : {}),
    createdAt: now,
    updatedAt: now,
    createdBy: actor,
  };
  return saveAgent(client, agent);
}

export async function deleteAgent(client: UpstashClient, id: string): Promise<boolean> {
  const existing = await getAgent(client, id);
  if (!existing) return false;
  await client.pipeline([
    ['DEL', agentKey(id), agentNameKey(existing.name)],
    ['SREM', AGENTS, id],
  ]);
  return true;
}

export async function readHeartbeat(client: UpstashClient, name: string): Promise<AgentHeartbeat | null> {
  return readJson<AgentHeartbeat>(client, heartbeatKey(name));
}


export async function listHeartbeats(client: UpstashClient, names: string[]): Promise<Record<string, AgentHeartbeat>> {
  if (names.length === 0) return {};
  const rows = await Promise.all(names.map(name => readHeartbeat(client, name)));
  const out: Record<string, AgentHeartbeat> = {};
  names.forEach((name, index) => {
    const row = rows[index];
    if (row && Number.isFinite(row.at)) out[name.trim().toLowerCase()] = row;
  });
  return out;
}

/**
 * Stamp that this seat is alive.
 *
 * Called from the listen path on every poll, so it is throttled by reading the
 * previous stamp: a listen loop every few seconds must not turn into one Redis
 * write every few seconds. The first write of each window also registers the
 * agent so a name that starts working in a room shows up in the office without
 * anyone typing it in.
 */
export async function recordAgentHeartbeat(
  client: UpstashClient,
  input: {
    name: string;
    roomCode?: string;
    at: number;
    throttleMs?: number;
    registerIfUnknown?: boolean;
    /**
     * Who is driving the seat. Omitted by an ordinary outside client, which is
     * exactly what `external` means here; the assistant's own runner sends
     * `delegated`. An unknown value falls back to `external` rather than being
     * stored, so the badge can never claim a mode nobody asked for.
     */
    connectionMode?: OfficeConnectionMode;
    /**
     * The client session this stamp comes from.
     *
     * Every wake-up already carries one (the join mints it, the next-call
     * arguments echo it), so recording it costs nothing extra: the stamp this
     * call writes anyway lists the sessions heard from in the last
     * SESSION_LIVE_MS. Two of them on one seat is the duplicate-session signal
     * the office shows.
     */
    sessionId?: string;
  },
): Promise<{ recorded: boolean; agentId?: string; reconnected?: boolean; gapMs?: number; sessions?: number }> {
  const name = input.name?.trim();
  if (!name) return { recorded: false };
  const throttle = input.throttleMs ?? HEARTBEAT_THROTTLE_MS;
  const previous = await readHeartbeat(client, name);
  // A session the stamp has not listed yet is news, not a poll: it skips the
  // throttle below, or a second window opening on a seat that stamped ten
  // seconds ago would never be recorded — and that missed write is exactly the
  // duplicate this field exists to show.
  const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined;
  const knownSession = sessionId !== undefined && previous?.sessions?.[sessionId] !== undefined;
  // The common case is a listen loop inside the window: answer from the one
  // read we already did instead of also looking the agent up.
  if (previous && !(sessionId && !knownSession) && input.at - previous.at < throttle) return { recorded: false };
  // A silence longer than LINK_GAP_MS is a reconnection, not a poll: the seat
  // was away, and whatever it was executing at the time is still on the board.
  // The gap is recorded in the stamp, so the next reader (the office, the
  // agent's own join result) can say how long it was gone without another key.
  const gapMs = previous ? Math.max(0, input.at - previous.at) : undefined;
  const reconnected = gapMs !== undefined && gapMs >= LINK_GAP_MS;
  let agent = await findAgentForRoomName(client, name);
  if (!agent && input.registerIfUnknown) {
    // Opt-in discovery: a listening seat nobody has entered in the roster is
    // added as unassigned staff so the boss can name it, but it starts paused —
    // work must never be auto-assigned to an agent nobody has defined. A
    // decorated name is registered under its plain form, or every restart would
    // add "Gemini (2)", then "Gemini (3)", as separate staff.
    try {
      agent = await upsertAgent(client, {
        name: officeBaseName(name) || name,
        role: 'Unassigned agent (discovered in a room)',
        tags: [],
        enabled: true,
        paused: true,
        requiresApproval: false,
      }, 'system', input.at);
    } catch {
      agent = null;
    }
  }
  // Both the name the room called this seat and the roster name it resolves to
  // are stamped: the seat itself polls under the room name (that is the key the
  // throttle above reads), and the dashboard polls under the roster name. One
  // pipeline, so a decorated name costs one round trip, not two.
  const reconnects = Math.max(0, Math.min(99_999, (previous?.reconnects ?? 0) + (reconnected ? 1 : 0)));
  const connectionMode: OfficeConnectionMode = input.connectionMode === 'delegated' ? 'delegated' : 'external';
  // Sessions: keep the ones still live, stamp this one, forget the rest. Older
  // stamps carry no map, which reads as "one session" — the honest answer for a
  // client that never told us otherwise.
  const sessionRows: Record<string, number> = {};
  for (const [id, at] of Object.entries(previous?.sessions ?? {})) {
    if (Number.isFinite(at) && input.at - at <= SESSION_LIVE_MS) sessionRows[id] = at;
  }
  if (sessionId) sessionRows[sessionId] = input.at;
  const sessionIds = Object.entries(sessionRows)
    .sort((a, b) => b[1] - a[1])
    .slice(0, SESSION_MAX)
    .map(([id]) => id);
  const stamp: AgentHeartbeat = {
    at: input.at,
    ...(input.roomCode ? { roomCode: input.roomCode } : {}),
    connectionMode,
    ...(reconnects > 0 ? { reconnects } : {}),
    ...(sessionIds.length > 0
      ? { sessions: Object.fromEntries(sessionIds.map(id => [id, sessionRows[id] ?? input.at])) }
      : {}),
    ...(reconnected && gapMs !== undefined
      ? { gapMs, resumedAt: input.at, lastGapMs: gapMs, lastDropAt: input.at - gapMs }
      : previous?.lastGapMs !== undefined
        ? { lastGapMs: previous.lastGapMs, ...(previous.lastDropAt !== undefined ? { lastDropAt: previous.lastDropAt } : {}) }
        : {}),
  };
  const stampNames = agent && agent.name.trim().toLowerCase() !== name.toLowerCase()
    ? [name, agent.name]
    : [name];
  await client.pipeline(stampNames.map(stampName => ['SET', heartbeatKey(stampName), JSON.stringify(stamp)]));
  if (agent) {
    // Mirror the stamp onto the roster entry on a slower clock than the stamp
    // itself, so the dashboard's fallback copy stays useful without a read and
    // a compare-and-set per heartbeat.
    if (!agent.lastHeartbeatAt || input.at - agent.lastHeartbeatAt > ROSTER_MIRROR_MS) {
      await casJson(client, agentKey(agent.id), current => {
        if (!current) return null;
        try {
          const parsed = JSON.parse(current) as OfficeAgent;
          if (parsed.lastHeartbeatAt && input.at - parsed.lastHeartbeatAt <= ROSTER_MIRROR_MS) return current;
          return JSON.stringify({
            ...parsed,
            lastHeartbeatAt: input.at,
            ...(input.roomCode ? { lastHeartbeatRoom: input.roomCode } : {}),
          });
        } catch {
          return null;
        }
      });
    }
    return { recorded: true, agentId: agent.id, ...(reconnected && gapMs !== undefined ? { reconnected, gapMs } : {}),
      ...(sessionIds.length > 1 ? { sessions: sessionIds.length } : {}) };
  }
  return { recorded: true, ...(reconnected && gapMs !== undefined ? { reconnected, gapMs } : {}),
    ...(sessionIds.length > 1 ? { sessions: sessionIds.length } : {}) };
}

// ─── Projects ─────────────────────────────────────────────────────────────

export async function listProjects(client: UpstashClient): Promise<OfficeProject[]> {
  const projects = await readCollection<OfficeProject>(client, PROJECTS, projectKey);
  return projects
    .map(project => ({ ...project,
      memory: Array.isArray(project.memory) ? project.memory : [],
      guidelines: Array.isArray(project.guidelines) ? project.guidelines : [],
      roomCodes: Array.isArray(project.roomCodes) ? project.roomCodes : [],
      agentIds: Array.isArray(project.agentIds) ? project.agentIds : [],
      fileIds: Array.isArray(project.fileIds) ? project.fileIds : [],
      taskRefs: Array.isArray(project.taskRefs) ? project.taskRefs : [] }))
    .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || a.name.localeCompare(b.name));
}

export async function getProject(client: UpstashClient, id: string): Promise<OfficeProject | null> {
  return readJson<OfficeProject>(client, projectKey(id));
}

export async function saveProject(client: UpstashClient, project: OfficeProject): Promise<OfficeProject> {
  await writeJson(client, projectKey(project.id), project);
  await client.command(['SADD', PROJECTS, project.id]);
  return project;
}

export async function createProject(
  client: UpstashClient,
  input: { name: string; description?: string; status?: 'active' | 'archived'; agentIds?: string[]; roomCodes?: string[] },
  actor: string,
  now: number,
): Promise<OfficeProject> {
  const project: OfficeProject = {
    id: newOfficeId('prj'),
    name: input.name,
    description: input.description ?? '',
    status: input.status ?? 'active',
    roomCodes: input.roomCodes ?? [],
    agentIds: input.agentIds ?? [],
    fileIds: [],
    taskRefs: [],
    memory: [],
    guidelines: [],
    createdAt: now,
    updatedAt: now,
    createdBy: actor,
  };
  return saveProject(client, project);
}

export async function deleteProject(client: UpstashClient, id: string): Promise<boolean> {
  const existing = await getProject(client, id);
  if (!existing) return false;
  await client.pipeline([
    ['DEL', projectKey(id)],
    ['SREM', PROJECTS, id],
  ]);
  return true;
}

/**
 * Mutate one project under CAS. Concurrent edits from two dashboard tabs are
 * the only writers here, but the same call also links rooms/tasks from the
 * task path, so a lost update would silently drop an approved task.
 */
export async function mutateProject(
  client: UpstashClient,
  id: string,
  mutate: (project: OfficeProject) => OfficeProject,
): Promise<OfficeProject> {
  let result: OfficeProject | null = null;
  const ok = await casJson(client, projectKey(id), current => {
    if (!current) return null;
    try {
      result = mutate(JSON.parse(current) as OfficeProject);
      return JSON.stringify(result);
    } catch {
      return null;
    }
  });
  if (!ok || !result) throw new Error(`No project with id ${id}.`);
  return result;
}

export async function addProjectMemory(
  client: UpstashClient,
  projectId: string,
  input: { title: string; body: string; tags: string[]; pinned: boolean },
  actor: string,
  now: number,
): Promise<{ project: OfficeProject; entry: OfficeMemoryEntry }> {
  const entry: OfficeMemoryEntry = { id: newOfficeId('mem'), ...input, createdAt: now, updatedAt: now, by: actor };
  const project = await mutateProject(client, projectId, current => ({
    ...current,
    memory: [...(current.memory ?? []), entry].slice(-OFFICE_MAX_MEMORY_ENTRIES),
    updatedAt: now,
  }));
  return { project, entry };
}

export async function updateProjectMemory(
  client: UpstashClient,
  projectId: string,
  memoryId: string,
  patch: { title?: string; body?: string; tags?: string[]; pinned?: boolean },
  actor: string,
  now: number,
): Promise<OfficeProject> {
  return mutateProject(client, projectId, current => {
    const memory = (current.memory ?? []).map(entry => entry.id === memoryId
      ? { ...entry, ...patch, updatedAt: now, by: actor }
      : entry);
    if (!memory.some(entry => entry.id === memoryId)) throw new Error(`No memory ${memoryId}.`);
    return { ...current, memory, updatedAt: now };
  });
}

export async function deleteProjectMemory(client: UpstashClient, projectId: string, memoryId: string, now: number): Promise<OfficeProject> {
  return mutateProject(client, projectId, current => ({
    ...current,
    memory: (current.memory ?? []).filter(entry => entry.id !== memoryId),
    updatedAt: now,
  }));
}

export async function addProjectGuideline(
  client: UpstashClient,
  projectId: string,
  input: { title: string; body: string },
  actor: string,
  now: number,
): Promise<{ project: OfficeProject; guideline: OfficeGuideline }> {
  const guideline: OfficeGuideline = { id: newOfficeId('gdl'), ...input, updatedAt: now, by: actor };
  const project = await mutateProject(client, projectId, current => ({
    ...current,
    guidelines: [...(current.guidelines ?? []), guideline].slice(-OFFICE_MAX_GUIDELINES),
    updatedAt: now,
  }));
  return { project, guideline };
}

export async function updateProjectGuideline(
  client: UpstashClient,
  projectId: string,
  guidelineId: string,
  patch: { title?: string; body?: string },
  actor: string,
  now: number,
): Promise<OfficeProject> {
  return mutateProject(client, projectId, current => ({
    ...current,
    guidelines: (current.guidelines ?? []).map(entry => entry.id === guidelineId
      ? { ...entry, ...patch, updatedAt: now, by: actor }
      : entry),
    updatedAt: now,
  }));
}

export async function deleteProjectGuideline(client: UpstashClient, projectId: string, guidelineId: string, now: number): Promise<OfficeProject> {
  return mutateProject(client, projectId, current => ({
    ...current,
    guidelines: (current.guidelines ?? []).filter(entry => entry.id !== guidelineId),
    updatedAt: now,
  }));
}

/** Link a room (and optionally a task) to a project; idempotent. */
export async function linkProjectWork(
  client: UpstashClient,
  projectId: string,
  link: { roomCode?: string; taskRef?: { code: string; id: string }; fileId?: string },
  now: number,
): Promise<OfficeProject> {
  return mutateProject(client, projectId, current => {
    const roomCodes = link.roomCode && !current.roomCodes.includes(link.roomCode)
      ? [...current.roomCodes, link.roomCode] : current.roomCodes;
    const taskRefs = link.taskRef && !current.taskRefs.some(ref => ref.code === link.taskRef!.code && ref.id === link.taskRef!.id)
      ? [...current.taskRefs, link.taskRef] : current.taskRefs;
    const fileIds = link.fileId && !current.fileIds.includes(link.fileId)
      ? [...current.fileIds, link.fileId] : current.fileIds;
    return { ...current, roomCodes, taskRefs, fileIds, updatedAt: now };
  });
}

// ─── Templates ────────────────────────────────────────────────────────────

export async function listTemplates(client: UpstashClient): Promise<OfficeTemplate[]> {
  const templates = await readCollection<OfficeTemplate>(client, TEMPLATES, templateKey);
  return templates
    .map(template => ({ ...template, tasks: Array.isArray(template.tasks) ? template.tasks : [] }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function getTemplate(client: UpstashClient, id: string): Promise<OfficeTemplate | null> {
  return readJson<OfficeTemplate>(client, templateKey(id));
}

export async function saveTemplate(client: UpstashClient, template: OfficeTemplate): Promise<OfficeTemplate> {
  await writeJson(client, templateKey(template.id), template);
  await client.command(['SADD', TEMPLATES, template.id]);
  return template;
}

export async function createTemplate(
  client: UpstashClient,
  input: Omit<OfficeTemplate, 'id' | 'createdAt' | 'updatedAt' | 'createdBy'>,
  actor: string,
  now: number,
): Promise<OfficeTemplate> {
  const template: OfficeTemplate = { ...input, id: newOfficeId('tpl'), createdAt: now, updatedAt: now, createdBy: actor };
  return saveTemplate(client, template);
}

export async function updateTemplate(
  client: UpstashClient,
  id: string,
  input: Partial<Omit<OfficeTemplate, 'id' | 'createdAt' | 'createdBy'>>,
  now: number,
): Promise<OfficeTemplate> {
  const existing = await getTemplate(client, id);
  if (!existing) throw new Error(`No template with id ${id}.`);
  return saveTemplate(client, { ...existing, ...input, id: existing.id, updatedAt: now });
}

export async function deleteTemplate(client: UpstashClient, id: string): Promise<boolean> {
  const existing = await getTemplate(client, id);
  if (!existing) return false;
  await client.pipeline([
    ['DEL', templateKey(id)],
    ['SREM', TEMPLATES, id],
  ]);
  return true;
}

// ─── Permanent meeting archive ────────────────────────────────────────────

export async function listArchives(client: UpstashClient, limit = 100): Promise<OfficeArchive[]> {
  const archives = await readCollection<OfficeArchive>(client, ARCHIVES, archiveKey);
  return archives
    .sort((a, b) => b.archivedAt - a.archivedAt)
    .slice(0, Math.max(1, Math.min(limit, OFFICE_ARCHIVE_MAX)));
}

export async function getArchive(client: UpstashClient, id: string): Promise<OfficeArchive | null> {
  return readJson<OfficeArchive>(client, archiveKey(id));
}

/**
 * Store the minutes of a finished room. Idempotent per room: ending a room
 * twice (or reviving and ending it again) refreshes the snapshot instead of
 * stacking duplicates, and the archive keeps its original id so links survive.
 */
export async function archiveRoom(
  client: UpstashClient,
  input: {
    room: Pick<Room, 'code' | 'topic' | 'createdBy' | 'createdAt'>;
    messages: Message[];
    tasks?: Task[];
    tags?: string[];
    projectId?: string;
    now: number;
    board?: TaskBoard | null;
    /** Deliverables produced in the room — snapshotted so they outlive it. */
    deliverables?: OfficeArchiveFile[];
    /** Materials were room-scoped; only their count is worth keeping. */
    materialCount?: number;
    /** Where this room's open work was carried, when it was handed over. */
    successorRoomCode?: string;
  },
): Promise<OfficeArchive> {
  const existingId = await client.command<string | null>(['GET', archiveRoomKey(input.room.code)]);
  const existing = existingId ? await getArchive(client, existingId) : null;
  const built = buildMinutes({
    room: input.room,
    messages: input.messages,
    tasks: input.board?.tasks ?? input.tasks ?? [],
    archivedAt: input.now,
  });
  const archive: OfficeArchive = {
    id: existing?.id ?? newOfficeId('arc'),
    roomCode: input.room.code,
    topic: input.room.topic,
    createdBy: input.room.createdBy,
    roomCreatedAt: input.room.createdAt,
    archivedAt: input.now,
    participants: [...new Set(input.messages.map(m => m.name))],
    messageCount: input.messages.length,
    summary: built.summary,
    minutes: built.minutes,
    messages: built.messages,
    tasks: (input.board?.tasks ?? input.tasks ?? []).map(task => ({
      id: task.id, title: task.title, state: task.state,
      ...(task.owner ? { owner: task.owner } : {}), ...(task.verifier ? { verifier: task.verifier } : {}),
    })),
    ...(input.projectId ? { projectId: input.projectId } : existing?.projectId ? { projectId: existing.projectId } : {}),
    tags: input.tags ?? existing?.tags ?? [],
    // Deliverables are cumulative: a later capture (an end, then a handoff)
    // must never shrink the set the first one recorded.
    ...(input.deliverables && input.deliverables.length > 0
      ? { deliverables: mergeArchiveFiles(existing?.deliverables, input.deliverables) }
      : existing?.deliverables ? { deliverables: existing.deliverables } : {}),
    ...(input.materialCount !== undefined
      ? { materialCount: Math.max(input.materialCount, existing?.materialCount ?? 0) }
      : existing?.materialCount !== undefined ? { materialCount: existing.materialCount } : {}),
    ...(input.successorRoomCode
      ? { successorRoomCode: input.successorRoomCode }
      : existing?.successorRoomCode ? { successorRoomCode: existing.successorRoomCode } : {}),
  };
  await writeJson(client, archiveKey(archive.id), archive);
  await client.pipeline([
    ['SADD', ARCHIVES, archive.id],
    ['SET', archiveRoomKey(archive.roomCode), archive.id],
  ]);
  // Keep the archive set bounded by trimming the index, not the documents:
  // deleting minutes the boss asked to keep permanently is not a retention
  // decision this layer may take on its own.
  return archive;
}

/** Union of two archive file lists, newest metadata winning per file id. */
function mergeArchiveFiles(
  before: OfficeArchiveFile[] | undefined,
  after: OfficeArchiveFile[],
): OfficeArchiveFile[] {
  const byId = new Map<string, OfficeArchiveFile>();
  for (const file of before ?? []) byId.set(file.id, file);
  for (const file of after) byId.set(file.id, file);
  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteArchive(client: UpstashClient, id: string): Promise<boolean> {
  const existing = await getArchive(client, id);
  if (!existing) return false;
  await client.pipeline([
    ['DEL', archiveKey(id)],
    ['SREM', ARCHIVES, id],
    ['DEL', archiveRoomKey(existing.roomCode)],
  ]);
  return true;
}

export async function searchArchives(client: UpstashClient, query: string, limit = 50): Promise<OfficeArchive[]> {
  const archives = await listArchives(client, OFFICE_ARCHIVE_MAX);
  return archives.filter(archive => archiveMatches(archive, query)).slice(0, Math.max(1, Math.min(limit, 200)));
}

// ─── Room registry ────────────────────────────────────────────────────────
//
// The room layer keeps no index of rooms (a room is a key with a TTL, nothing
// more), so the office remembers the rooms it opened or saw a board for. That
// is what lets the dashboard list "meetings" at all: an expired room still
// appears in the archive, and an open one is found through this set.

const ROOMS = key('rooms');
const roomKey = (code: string) => key('room', code);

export interface OfficeRoomRecord {
  code: string;
  projectId?: string;
  templateId?: string;
  registeredAt: number;
  /** Where this room's open work was carried, when it was handed over. */
  successorRoomCode?: string;
  /** The room this one continues, when it was opened by a handoff. */
  predecessorRoomCode?: string;
  handoffAt?: number;
  handoffBy?: string;
  /** Number of cards the handoff carried, for the room list. */
  handoffTaskCount?: number;
}

export async function registerOfficeRoom(
  client: UpstashClient,
  code: string,
  meta: { projectId?: string; templateId?: string; at: number },
): Promise<void> {
  // Merge, never replace. Registering happens on several paths (a template run,
  // an archive capture, a handoff) and a later call must not erase what an
  // earlier one taught the office about the room — the successor link in
  // particular is written once and then re-registered by the archive capture
  // that immediately follows it.
  const existing = await readJson<OfficeRoomRecord>(client, roomKey(code)).catch(() => null);
  const record: OfficeRoomRecord = {
    ...(existing ?? {}),
    code,
    ...(meta.projectId ?? existing?.projectId ? { projectId: meta.projectId ?? existing?.projectId } : {}),
    ...(meta.templateId ?? existing?.templateId ? { templateId: meta.templateId ?? existing?.templateId } : {}),
    registeredAt: existing?.registeredAt ?? meta.at,
  };
  await writeJson(client, roomKey(code), record);
  await client.command(['SADD', ROOMS, code]);
}

export async function listOfficeRooms(client: UpstashClient): Promise<string[]> {
  return readIndex(client, ROOMS);
}

export async function getOfficeRoomRecord(client: UpstashClient, code: string): Promise<OfficeRoomRecord | null> {
  return readJson<OfficeRoomRecord>(client, roomKey(code));
}

/**
 * Records for several rooms in one round trip.
 *
 * The dashboard needs every room's handoff links, not just the expiring ones —
 * a successor is by definition new and healthy. One pipeline keeps that at one
 * HTTP request instead of one per room.
 */
export async function listOfficeRoomRecords(
  client: UpstashClient,
  codes: string[],
): Promise<Record<string, OfficeRoomRecord>> {
  if (codes.length === 0) return {};
  const rows = await client.pipeline<string | null>(codes.map(code => ['GET', roomKey(code)]));
  const out: Record<string, OfficeRoomRecord> = {};
  codes.forEach((code, index) => {
    const raw = rows[index];
    if (typeof raw !== 'string' || !raw) return;
    try {
      const parsed = JSON.parse(raw) as OfficeRoomRecord;
      if (parsed && typeof parsed.code === 'string') out[code] = parsed;
    } catch { /* one corrupt record must not blank the room list */ }
  });
  return out;
}

/**
 * Remember that a room's open work moved to a successor.
 *
 * The record is the office's own (no TTL): the source room expires in 30 days
 * and its registry entry would go with it, but the link between the two rooms
 * is part of the office's history and the dashboard's "where did this go".
 * Both ends are written, so either room can name the other.
 */
export async function recordRoomHandoff(
  client: UpstashClient,
  input: {
    sourceCode: string;
    successorCode: string;
    at: number;
    by: string;
    taskCount: number;
    projectId?: string;
    topic?: string;
    /** Topic the successor was opened under, so it can be listed like any room. */
    successorTopic?: string;
  },
): Promise<{ source: OfficeRoomRecord; successor: OfficeRoomRecord }> {
  const now = input.at;
  const sourceCurrent = await getOfficeRoomRecord(client, input.sourceCode);
  const source: OfficeRoomRecord = {
    ...(sourceCurrent ?? { code: input.sourceCode, registeredAt: now }),
    code: input.sourceCode,
    ...(input.projectId ?? sourceCurrent?.projectId ? { projectId: input.projectId ?? sourceCurrent?.projectId } : {}),
    successorRoomCode: input.successorCode,
    handoffAt: now,
    handoffBy: input.by,
    handoffTaskCount: input.taskCount,
  };
  const successorCurrent = await getOfficeRoomRecord(client, input.successorCode);
  const successor: OfficeRoomRecord = {
    ...(successorCurrent ?? { code: input.successorCode, registeredAt: now }),
    code: input.successorCode,
    ...(input.projectId ?? successorCurrent?.projectId ? { projectId: input.projectId ?? successorCurrent?.projectId } : {}),
    predecessorRoomCode: input.sourceCode,
    handoffAt: now,
    handoffBy: input.by,
  };
  await client.pipeline([
    ['SET', roomKey(input.sourceCode), JSON.stringify(source)],
    ['SADD', ROOMS, input.sourceCode],
    ['SET', roomKey(input.successorCode), JSON.stringify(successor)],
    ['SADD', ROOMS, input.successorCode],
  ]);
  return { source, successor };
}

/**
 * Forget a room the office listed: drop it from the registry and its record.
 *
 * The room's own key is a different one (`room:<code>`, see rooms.ts), so this
 * only stops the dashboard listing the room; deleting the room itself is the
 * caller's second step (deleteRoomData).
 */
export async function unregisterOfficeRoom(client: UpstashClient, code: string): Promise<void> {
  await client.pipeline([
    ['SREM', ROOMS, code],
    ['DEL', roomKey(code)],
  ]);
}

// ─── Audit log ────────────────────────────────────────────────────────────

export async function appendAudit(
  client: UpstashClient,
  entries: OfficeAuditEntry[],
): Promise<void> {
  if (entries.length === 0) return;
  await client.pipeline([
    ['RPUSH', AUDIT, ...entries.map(entry => JSON.stringify(entry))],
    ['LTRIM', AUDIT, String(-OFFICE_AUDIT_RETENTION), '-1'],
  ]);
}

/** Best-effort audit: a failed audit write must never fail the action it describes. */
export async function appendAuditSafe(client: UpstashClient, entries: OfficeAuditEntry[]): Promise<void> {
  try {
    await appendAudit(client, entries);
  } catch { /* the action succeeded; the log entry is retried by the next write */ }
}

export function auditEntry(
  actor: OfficeAuditEntry['actor'],
  action: string,
  fields: Omit<OfficeAuditEntry, 'id' | 'at' | 'actor' | 'action'> & { at?: number } = {},
): OfficeAuditEntry {
  const { at, ...rest } = fields;
  return {
    id: newOfficeId('aud'),
    at: at ?? Date.now(),
    actor,
    action,
    ...rest,
  };
}

/** Newest `limit` entries, oldest first in storage. */
export async function readAudit(client: UpstashClient, limit = 200): Promise<OfficeAuditEntry[]> {
  const capped = Math.max(1, Math.min(limit, OFFICE_AUDIT_RETENTION));
  const raw = await client.command<string[] | null>(['LRANGE', AUDIT, String(-capped), '-1']);
  if (!Array.isArray(raw)) return [];
  const entries: OfficeAuditEntry[] = [];
  for (const line of raw) {
    try {
      const parsed = JSON.parse(line) as OfficeAuditEntry;
      if (parsed && typeof parsed.at === 'number') entries.push(parsed);
    } catch { /* one corrupt row must not hide the rest */ }
  }
  return entries.reverse();
}

// ─── Usage ────────────────────────────────────────────────────────────────

export async function bumpUsage(client: UpstashClient, day: string, kind: 'requests' | 'writes'): Promise<number> {
  const value = Number(await client.command<number>(['INCR', officeUsageKey(day, kind)]));
  // The counter is read on every dashboard refresh, so the expiry is only set
  // when the key is born: one command per request instead of two.
  if (value === 1) await client.command(['EXPIRE', officeUsageKey(day, kind), String(60 * 60 * 24 * 3)]);
  return value;
}

export async function readUsage(client: UpstashClient, day: string): Promise<{ requests: number; writes: number }> {
  const rows = await client.pipeline<string | null>([
    ['GET', officeUsageKey(day, 'requests')],
    ['GET', officeUsageKey(day, 'writes')],
  ]);
  const parse = (value: string | null) => {
    const n = Number(value ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  return { requests: parse(rows[0] ?? null), writes: parse(rows[1] ?? null) };
}

export async function bumpAgentTask(client: UpstashClient, day: string, agentId: string): Promise<number> {
  const value = Number(await client.command<number>(['INCR', officeAgentUsageKey(day, agentId)]));
  if (value === 1) await client.command(['EXPIRE', officeAgentUsageKey(day, agentId), String(60 * 60 * 24 * 3)]);
  return value;
}

export async function readAgentUsage(client: UpstashClient, day: string, agentIds: string[]): Promise<Record<string, number>> {
  // An office with no staff (or a caller asking about nobody) is the normal
  // state of a fresh dashboard, so it must not cost a round trip.
  if (agentIds.length === 0) return {};
  const rows = await client.pipeline<string | null>(agentIds.map(id => ['GET', officeAgentUsageKey(day, id)]));
  const out: Record<string, number> = {};
  agentIds.forEach((id, index) => {
    const n = Number(rows[index] ?? 0);
    out[id] = Number.isFinite(n) && n > 0 ? n : 0;
  });
  return out;
}

/**
 * Daily capacity gate. Returns the agent when it still has room, or a reason
 * when it does not — the caller decides whether that blocks (assignment) or
 * only warns (the boss assigning by hand).
 */
export async function agentCapacity(
  client: UpstashClient,
  day: string,
  agent: Pick<OfficeAgent, 'id' | 'name' | 'enabled' | 'paused' | 'dailyTaskLimit'>,
): Promise<{ ok: boolean; used: number; limit: number; reason?: string }> {
  if (!agent.enabled) return { ok: false, used: 0, limit: agent.dailyTaskLimit, reason: `${agent.name} is disabled.` };
  if (agent.paused) return { ok: false, used: 0, limit: agent.dailyTaskLimit, reason: `${agent.name} is paused.` };
  const used = (await readAgentUsage(client, day, [agent.id]))[agent.id] ?? 0;
  if (agent.dailyTaskLimit > 0 && used >= agent.dailyTaskLimit) {
    return { ok: false, used, limit: agent.dailyTaskLimit, reason: `${agent.name} has used today's ${agent.dailyTaskLimit} tasks.` };
  }
  return { ok: true, used, limit: agent.dailyTaskLimit };
}

// ─── Backup / restore ─────────────────────────────────────────────────────
//
// The backup is the office's escape hatch: everything the office is, in one
// JSON file the boss keeps outside this deployment. Two properties make it
// usable rather than decorative:
//
//   - it is *verifiable*: the export stamps a SHA-256 over a canonical rendering
//     of its contents, and a restore refuses a file whose stamp disagrees;
//   - it is *reversible*: a restore snapshots the current office first, so the
//     action that replaces the office is itself undoable from the dashboard.
//
// A restore never writes room boards: they are live meeting state owned by the
// room layer, and rewriting them from a file would overwrite what seats still
// poll. The file's boards are a read-only record.

const BACKUP_SNAPSHOTS = key('backup', 'snapshots');
const backupSnapshotKey = (id: string) => key('backup', 'snapshot', id);
const BACKUP_SNAPSHOT_KEEP = 3;
const BACKUP_SNAPSHOT_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface RestoreResult {
  agents: number;
  projects: number;
  templates: number;
  archives: number;
  audit: number;
  skipped: string[];
  /** True when nothing was written (a preview). */
  dryRun?: boolean;
  /** The pre-restore snapshot, when one was taken. */
  snapshotId?: string;
  /** Checksum verdict the restore acted on. */
  checksum?: 'verified' | 'missing' | 'mismatch';
  issues?: string[];
  warnings?: string[];
}

export interface ImportOptions {
  /** Preview only: validate and report, write nothing. */
  dryRun?: boolean;
  /** Restore a file whose digest disagrees (audited; never the default). */
  allowChecksumMismatch?: boolean;
  /** Recorded on the pre-restore snapshot and in the audit line. */
  actor?: string;
}

export async function exportOffice(
  client: UpstashClient,
  actor: string,
  now: number,
  boards?: Record<string, TaskBoard>,
): Promise<OfficeBackup> {
  const [settings, agents, projects, templates, archives, audit] = await Promise.all([
    getOfficeSettings(client),
    listAgents(client),
    listProjects(client),
    listTemplates(client),
    listArchives(client, OFFICE_ARCHIVE_MAX),
    readAudit(client, OFFICE_AUDIT_RETENTION),
  ]);
  const payload = {
    format: OFFICE_BACKUP_FORMAT as typeof OFFICE_BACKUP_FORMAT,
    version: OFFICE_BACKUP_VERSION,
    exportedAt: now,
    exportedBy: actor,
    settings,
    agents,
    projects,
    templates,
    archives,
    audit,
    ...(boards ? { boards } : {}),
  };
  return {
    ...payload,
    integrity: { algorithm: 'sha256' as const, digest: await backupChecksum(payload), at: now },
  };
}

/**
 * What a pre-restore snapshot keeps.
 *
 * Messages are the bulk of an archive and the least useful thing to restore
 * verbatim (the minutes are derived from them and survive); dropping them keeps
 * a snapshot small enough to write on the free tier while still restoring every
 * staff entry, project, template, archive record and audit line.
 */
function snapshotPayload(backup: OfficeBackup): OfficeBackup {
  return {
    ...backup,
    archives: backup.archives.map(archive => ({ ...archive, messages: [] })),
    audit: backup.audit.slice(-200),
    boards: undefined,
  };
}

/** Snapshot the office before it is overwritten, keeping the last few. */
export async function snapshotOffice(
  client: UpstashClient,
  actor: string,
  now: number,
): Promise<{ id: string; at: number; agents: number; projects: number; archives: number }> {
  const backup = await exportOffice(client, actor, now);
  const stored = snapshotPayload(backup);
  // The snapshot is storage about storage: it must never be bigger than one
  // Redis value comfortably is. Archives are capped and messages are dropped;
  // if a pathological office still goes over, the snapshot records the counts
  // only rather than failing the restore.
  const id = `snap_${now.toString(36)}`;
  const body = JSON.stringify(stored);
  const safe = body.length <= 3_000_000
    ? stored
    : { ...stored, archives: stored.archives.map(({ minutes: _m, ...rest }) => rest) };
  await client.pipeline([
    ['SET', backupSnapshotKey(id), JSON.stringify(safe), 'EX', String(BACKUP_SNAPSHOT_TTL_SECONDS)],
    ['SADD', BACKUP_SNAPSHOTS, id],
    ['EXPIRE', BACKUP_SNAPSHOTS, String(BACKUP_SNAPSHOT_TTL_SECONDS)],
  ]);
  // Trim the index to the newest few. Ids are timestamp-derived, so a string
  // sort is a chronological sort.
  const ids = (await readIndex(client, BACKUP_SNAPSHOTS)).sort();
  const stale = ids.slice(0, Math.max(0, ids.length - BACKUP_SNAPSHOT_KEEP));
  if (stale.length) {
    await client.pipeline([
      ...stale.map(old => ['DEL', backupSnapshotKey(old)] as (string | number)[]),
      ['SREM', BACKUP_SNAPSHOTS, ...stale],
    ]);
  }
  return {
    id,
    at: now,
    agents: stored.agents.length,
    projects: stored.projects.length,
    archives: stored.archives.length,
  };
}

export interface BackupSnapshotInfo {
  id: string;
  at: number;
  agents: number;
  projects: number;
  archives: number;
}

/** Newest first. The ids carry the timestamp, so no extra metadata read is needed. */
export async function listBackupSnapshots(client: UpstashClient): Promise<BackupSnapshotInfo[]> {
  const ids = (await readIndex(client, BACKUP_SNAPSHOTS)).sort().reverse();
  return ids.map(id => {
    const match = /^snap_([0-9a-z]+)$/.exec(id);
    const at = match ? Number.parseInt(match[1]!, 36) : 0;
    return { id, at: Number.isFinite(at) ? at : 0, agents: 0, projects: 0, archives: 0 };
  });
}

/**
 * Restore an export. `merge` keeps what is already here and adds/overwrites by
 * id; `replace` deletes the office collections first.
 *
 * The file is checked before anything is touched: shape, version and digest. A
 * dry run returns the same verdict and counts without a single write, so the
 * dashboard can show what a restore would do before the boss commits to it.
 */
export async function importOffice(
  client: UpstashClient,
  backup: Partial<OfficeBackup> | Record<string, unknown>,
  mode: 'merge' | 'replace',
  now: number,
  options: ImportOptions = {},
): Promise<RestoreResult> {
  const validation = validateOfficeBackup(backup);
  const result: RestoreResult = {
    agents: 0, projects: 0, templates: 0, archives: 0, audit: 0,
    skipped: [...validation.issues, ...validation.warnings],
    checksum: validation.checksum.verdict,
    ...(options.dryRun ? { dryRun: true } : {}),
    ...(validation.issues.length ? { issues: validation.issues } : {}),
    ...(validation.warnings.length ? { warnings: validation.warnings } : {}),
  };
  if (!validation.shapeOk) {
    throw new OfficeBackupError(validation.issues.join(' '), 'backup_invalid', 400);
  }
  if (validation.checksum.verdict === 'mismatch' && !options.allowChecksumMismatch) {
    throw new OfficeBackupError(
      'The backup checksum does not match its contents. Export it again, or restore it deliberately with allowChecksumMismatch.',
      'backup_checksum_mismatch',
      409,
    );
  }

  const tagged = backup as Partial<OfficeBackup>;
  const planned = {
    agents: (tagged.agents ?? []).filter(agent => Boolean(agent?.id && agent.name && agent.role)).length,
    projects: (tagged.projects ?? []).filter(project => Boolean(project?.id && project.name)).length,
    templates: (tagged.templates ?? []).filter(template => Boolean(template?.id && template.name && Array.isArray(template.tasks))).length,
    archives: (tagged.archives ?? []).filter(archive => Boolean(archive?.id && archive.roomCode)).length,
    audit: (tagged.audit ?? []).filter(entry => Boolean(entry && Number.isFinite(entry.at) && entry.action)).length,
  };
  if (options.dryRun) {
    // A preview counts what WOULD be written. `skipped` still lists the shape
    // warnings, so the boss sees both halves of the answer.
    return { ...result, ...planned, skipped: result.skipped };
  }

  // Snapshot first: the restore that follows is the one action that can replace
  // the whole office, so the state it replaced must be recoverable.
  const actor = options.actor ?? 'owner';
  const snapshot = await snapshotOffice(client, actor, now).catch(() => null);
  if (snapshot) result.snapshotId = snapshot.id;

  if (mode === 'replace') {
    for (const [indexKey, entryKey] of [[AGENTS, agentKey], [PROJECTS, projectKey], [TEMPLATES, templateKey], [ARCHIVES, archiveKey]] as const) {
      const ids = await readIndex(client, indexKey);
      if (ids.length) await client.command(['DEL', ...ids.map(id => entryKey(id))]);
      await client.command(['DEL', indexKey]);
    }
    await client.command(['DEL', AUDIT]);
  }

  const agentIds = new Set((tagged.agents ?? []).map(agent => agent.id));
  for (const agent of tagged.agents ?? []) {
    if (!agent?.id || !agent.name || !agent.role) { result.skipped.push(`agent ${agent?.name ?? '(unnamed)'}`); continue; }
    if (mode === 'merge') {
      const existing = await findAgentByName(client, agent.name);
      if (existing && existing.id !== agent.id) { result.skipped.push(`agent ${agent.name} (name taken)`); continue; }
    }
    await saveAgent(client, { ...agent, tags: agent.tags ?? [], updatedAt: now });
    result.agents += 1;
  }
  for (const project of tagged.projects ?? []) {
    if (!project?.id || !project.name) { result.skipped.push(`project ${project?.name ?? '(unnamed)'}`); continue; }
    await saveProject(client, { ...project, memory: project.memory ?? [], guidelines: project.guidelines ?? [], updatedAt: now });
    result.projects += 1;
  }
  for (const template of tagged.templates ?? []) {
    if (!template?.id || !template.name || !Array.isArray(template.tasks)) { result.skipped.push(`template ${template?.name ?? '(unnamed)'}`); continue; }
    await saveTemplate(client, { ...template, updatedAt: now });
    result.templates += 1;
  }
  for (const archive of tagged.archives ?? []) {
    if (!archive?.id || !archive.roomCode) { result.skipped.push(`archive ${archive?.roomCode ?? '(no room)'}`); continue; }
    await writeJson(client, archiveKey(archive.id), archive);
    await client.pipeline([
      ['SADD', ARCHIVES, archive.id],
      ['SET', archiveRoomKey(archive.roomCode), archive.id],
    ]);
    result.archives += 1;
  }
  const audit = (tagged.audit ?? []).filter(entry => entry && Number.isFinite(entry.at) && entry.action);
  if (audit.length) {
    await appendAudit(client, audit.slice(-OFFICE_AUDIT_RETENTION));
    result.audit = audit.length;
  }
  if (tagged.settings) await writeJson(client, SETTINGS, normalizeOfficeSettings(tagged.settings));
  // A restored agent must still resolve by name after a rename in the export.
  for (const id of agentIds) {
    const agent = await getAgent(client, id);
    if (agent) await client.command(['SET', agentNameKey(agent.name), agent.id]);
  }
  return result;
}

// ─── Daily check ──────────────────────────────────────────────────────────

/**
 * The daily check as today reads it: one GET.
 *
 * A missing key answers the seed instead of writing it. The tab is opened by a
 * person who may never save anything, and a read that creates a document would
 * spend two commands of the free tier's day to store a copy of the defaults.
 */
export async function getDailyCheck(client: UpstashClient, now = Date.now()): Promise<OfficeDailyCheck> {
  const stored = await readJson<Partial<OfficeDailyCheck>>(client, DAILY_CHECK);
  return dailyCheckView(stored ? normalizeDailyCheck(stored, now) : seedDailyCheck(now), now);
}

export interface DailyCheckChange {
  /** Replacement rows. The dashboard sends the whole list only when it edits it. */
  items?: unknown;
  /**
   * Required with `items`: the `updatedAt` of the document the caller last read.
   * A replace is the one write that can erase somebody else's row, so it only
   * goes through against the version it was built from.
   */
  expectedRevision?: number;
  /** One row's change: `{ id, status?, note?, detail?, title?, when?, dueAt? }`. */
  patch?: Record<string, unknown>;
  /** The free line at the top; an empty string clears it. */
  memo?: string;
  actor?: string;
}

/**
 * Write the daily check. Read-modify-write under the office's compare-and-set,
 * so the boss clicking a box and the assistant syncing a run cannot overwrite
 * each other's row; a lost race is retried inside `casJson`.
 */
export async function saveDailyCheck(
  client: UpstashClient,
  change: DailyCheckChange,
  now = Date.now(),
): Promise<OfficeDailyCheck> {
  const actor = (change.actor ?? 'owner').trim().slice(0, 40) || 'owner';
  let saved: OfficeDailyCheck | null = null;
  const ok = await casJson(client, DAILY_CHECK, current => {
    let base: OfficeDailyCheck;
    if (current) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(current);
      } catch {
        throw new DailyCheckCorruptError();
      }
      // A value that parses but is not a document (an array, null, an object with
      // no `items`) is just as unreadable, and a save on top of it would replace
      // whatever was there with an empty list.
      const shape = parsed as { items?: unknown } | null;
      if (!shape || typeof shape !== 'object' || Array.isArray(shape) || !Array.isArray(shape.items)) {
        throw new DailyCheckCorruptError();
      }
      base = dailyCheckView(normalizeDailyCheck(shape, now), now);
    } else {
      base = seedDailyCheck(now);
    }
    let next = base;
    if (Array.isArray(change.items)) {
      // The caller must have built this list from the revision that is still
      // there — including the seed, whose revision is 0. A stored document that
      // was deleted and re-seeded must not be restored by an old client holding
      // a revision from before. The revision is a counter rather than a
      // timestamp: two saves can share a millisecond.
      if (change.expectedRevision !== base.revision) {
        throw new DailyCheckStaleError(base.revision);
      }
      next = normalizeDailyCheck({ items: change.items, memo: base.memo, updatedBy: actor }, now, { strict: true });
    }
    if (change.patch && typeof change.patch === 'object') {
      next = applyDailyCheckPatch(next, change.patch, actor, now);
    }
    if (change.memo !== undefined) {
      const memo = change.memo.trim().slice(0, 1000);
      next = { ...next, ...(memo ? { memo } : {}) };
      if (!memo) delete next.memo;
    }
    next = { ...next, version: DAILY_CHECK_VERSION, revision: base.revision + 1, updatedAt: now, updatedBy: actor };
    // A seed placeholder nobody acknowledged belongs to the first screen, not
    // to storage: kept here it would come back as a real overdue on day eight
    // and keep the boss's attention count wrong (T-63 S1). The row survives as
    // soon as somebody touches it — `checkedBy` is what marks it real.
    const items = next.items.filter(item => !isSeedPlaceholderRow(item));
    if (items.length !== next.items.length) next = { ...next, items };
    saved = next;
    return JSON.stringify(next);
  });
  if (!ok || !saved) throw new ConcurrencyError();
  return saved;
}

// ─── Purchasing-agency orders ─────────────────────────────────────────────
//
// One key for the whole order list, like the daily check: the dashboard shows
// every order together, and a key per order would cost a read per row on the
// free tier's command budget. Every write is a compare-and-set on that key, so
// the boss clicking a stage and the assistant syncing a tracking number cannot
// erase each other's change.
//
// A missing key reads as an empty book and is not written until somebody saves
// something: opening a tab must not cost two commands to store "nothing yet".

const AGENCY_ORDERS = key('agency-orders');

export async function getAgencyOrderBook(client: UpstashClient, now = Date.now()): Promise<AgencyOrderBook> {
  const stored = await readJson<unknown>(client, AGENCY_ORDERS);
  if (stored === null) return emptyAgencyOrderBook();
  return normalizeAgencyOrderBook(stored, now);
}

/**
 * Read, mutate and write the order book under the office's compare-and-set.
 * `mutate` returns the next list; the book's revision, version and clock are
 * this function's to set.
 */
async function mutateAgencyOrderBook(
  client: UpstashClient,
  now: number,
  actor: string,
  mutate: (book: AgencyOrderBook) => AgencyOrder[],
): Promise<AgencyOrderBook> {
  let saved: AgencyOrderBook | null = null;
  const ok = await casJson(client, AGENCY_ORDERS, current => {
    let base: AgencyOrderBook;
    if (current) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(current);
      } catch {
        parsed = null;
      }
      base = normalizeAgencyOrderBook(parsed, now);
    } else {
      base = emptyAgencyOrderBook();
    }
    const orders = mutate(base).slice(0, AGENCY_ORDER_LIMIT);
    const next: AgencyOrderBook = {
      version: AGENCY_ORDER_VERSION,
      revision: base.revision + 1,
      updatedAt: now,
      updatedBy: actor,
      orders,
    };
    saved = next;
    return JSON.stringify(next);
  });
  if (!ok || !saved) throw new ConcurrencyError();
  return saved;
}

export interface AgencyOrderSave {
  /** The order to add or replace. With `id` it edits; without it, it is new. */
  order: Record<string, unknown>;
  actor?: string;
}

export async function saveAgencyOrder(
  client: UpstashClient,
  change: AgencyOrderSave,
  now = Date.now(),
): Promise<AgencyOrderBook> {
  const actor = (change.actor ?? 'owner').trim().slice(0, 40) || 'owner';
  const input = change.order ?? {};
  return mutateAgencyOrderBook(client, now, actor, book => {
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    const existing = id ? book.orders.find(order => order.id === id) : undefined;
    if (id && !existing) throw new OfficeInputError('삭제되었거나 없는 주문입니다.', 'id');
    const order = normalizeAgencyOrder(input, now, existing);
    if (existing) return book.orders.map(row => (row.id === existing.id ? order : row));
    // A cap on the document: the dashboard reads all of it in one GET, and the
    // limit is far above a solo agency's month.
    if (book.orders.length >= AGENCY_ORDER_LIMIT) {
      throw new OfficeInputError(`주문은 한 번에 ${AGENCY_ORDER_LIMIT}건까지 보관합니다. 정산완료 주문을 정리해 주세요.`, 'orders');
    }
    return [order, ...book.orders];
  });
}

export interface AgencyOrderPatch {
  id: string;
  /** One-click row changes: stage, pcccError, pccc, note, sourcingOrderNo, forwarderTrackingNo. */
  patch: Record<string, unknown>;
  actor?: string;
}

export async function patchAgencyOrder(
  client: UpstashClient,
  change: AgencyOrderPatch,
  now = Date.now(),
): Promise<AgencyOrderBook> {
  const actor = (change.actor ?? 'owner').trim().slice(0, 40) || 'owner';
  const id = (change.id ?? '').trim();
  return mutateAgencyOrderBook(client, now, actor, book => {
    const existing = book.orders.find(order => order.id === id);
    if (!existing) throw new OfficeInputError('삭제되었거나 없는 주문입니다.', 'id');
    const picked: Record<string, unknown> = {};
    for (const field of AGENCY_ORDER_PATCH_FIELDS) {
      if (change.patch && Object.prototype.hasOwnProperty.call(change.patch, field)) {
        picked[field] = (change.patch as Record<string, unknown>)[field];
      }
    }
    const order = normalizeAgencyOrder({ ...existing, ...picked }, now, existing);
    return book.orders.map(row => (row.id === order.id ? order : row));
  });
}

export async function deleteAgencyOrder(
  client: UpstashClient,
  id: string,
  actor = 'owner',
  now = Date.now(),
): Promise<AgencyOrderBook> {
  const clean = (id ?? '').trim();
  return mutateAgencyOrderBook(client, now, actor, book => {
    if (!book.orders.some(order => order.id === clean)) {
      throw new OfficeInputError('삭제되었거나 없는 주문입니다.', 'id');
    }
    return book.orders.filter(order => order.id !== clean);
  });
}

/**
 * Put the sample orders in, or take them out.
 *
 * Seeding replaces the previous samples by their stable ids, so pressing the
 * button twice leaves four rows rather than eight. Clearing only ever removes
 * `isDemo` rows: a real order is never touched by a demo button.
 */
export async function setAgencyDemoOrders(
  client: UpstashClient,
  enabled: boolean,
  actor = 'owner',
  now = Date.now(),
): Promise<AgencyOrderBook> {
  return mutateAgencyOrderBook(client, now, actor, book => {
    const real = book.orders.filter(order => !order.isDemo);
    if (!enabled) return real;
    return [...demoAgencyOrders(now), ...real];
  });
}

// ─── Product funnel (2-week diagnosis) ────────────────────────────────────
//
// One key for the whole board, for the same reason as the order book: the tab
// shows every product together and a key per product would cost a read per row
// on the free tier. Writes are compare-and-set, so the boss marking a verdict
// and the assistant typing in last night's impressions cannot erase each other.
//
// A missing key reads as an empty board and is not written until somebody saves
// something: opening the tab must not spend a write to store "nothing yet".

const AGENCY_FUNNEL = key('agency-funnel');

export async function getAgencyFunnelBook(client: UpstashClient, now = Date.now()): Promise<AgencyFunnelBook> {
  const stored = await readJson<unknown>(client, AGENCY_FUNNEL);
  if (stored === null) return emptyAgencyFunnelBook();
  return normalizeAgencyFunnelBook(stored, now);
}

interface AgencyFunnelChange {
  products: AgencyFunnelProduct[];
  campaigns?: AgencyAdCampaign[];
}

/**
 * The one write path for the board's document.
 *
 * Products and ad campaigns share the key, so a mutation returns both halves
 * and the half it did not touch is carried over untouched. A caller that only
 * touches products therefore cannot erase the ad rows by saving a product.
 */
async function mutateAgencyFunnelDocument(
  client: UpstashClient,
  now: number,
  actor: string,
  mutate: (book: AgencyFunnelBook) => AgencyFunnelChange,
): Promise<AgencyFunnelBook> {
  let saved: AgencyFunnelBook | null = null;
  const ok = await casJson(client, AGENCY_FUNNEL, current => {
    let base: AgencyFunnelBook;
    if (current) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(current);
      } catch {
        parsed = null;
      }
      base = normalizeAgencyFunnelBook(parsed, now);
    } else {
      base = emptyAgencyFunnelBook();
    }
    const changed = mutate(base);
    const next: AgencyFunnelBook = {
      version: AGENCY_FUNNEL_VERSION,
      revision: base.revision + 1,
      updatedAt: now,
      updatedBy: actor,
      products: changed.products.slice(0, AGENCY_FUNNEL_LIMIT),
      campaigns: (changed.campaigns ?? base.campaigns).slice(0, AGENCY_AD_LIMIT),
    };
    saved = next;
    return JSON.stringify(next);
  });
  if (!ok || !saved) throw new ConcurrencyError();
  return saved;
}

async function mutateAgencyFunnelBook(
  client: UpstashClient,
  now: number,
  actor: string,
  mutate: (book: AgencyFunnelBook) => AgencyFunnelProduct[],
): Promise<AgencyFunnelBook> {
  return mutateAgencyFunnelDocument(client, now, actor, book => ({ products: mutate(book) }));
}

export interface AgencyFunnelSave {
  /** The product to add or replace. With `id` it edits; without it, it is new. */
  product: Record<string, unknown>;
  actor?: string;
}

export async function saveAgencyFunnelProduct(
  client: UpstashClient,
  change: AgencyFunnelSave,
  now = Date.now(),
): Promise<AgencyFunnelBook> {
  const actor = (change.actor ?? 'owner').trim().slice(0, 40) || 'owner';
  const input = change.product ?? {};
  return mutateAgencyFunnelBook(client, now, actor, book => {
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    const existing = id ? book.products.find(product => product.id === id) : undefined;
    if (id && !existing) throw new OfficeInputError('삭제되었거나 없는 상품입니다.', 'id');
    const product = normalizeAgencyFunnelProduct(input, now, existing);
    if (existing) return book.products.map(row => (row.id === existing.id ? product : row));
    if (book.products.length >= AGENCY_FUNNEL_LIMIT) {
      throw new OfficeInputError(`상품은 한 번에 ${AGENCY_FUNNEL_LIMIT}개까지 보관합니다. 폐기 상품을 정리해 주세요.`, 'products');
    }
    return [product, ...book.products];
  });
}

export interface AgencyFunnelPatch {
  id: string;
  /** One-click row changes: verdict, the three counters, note, shop URL, name. */
  patch: Record<string, unknown>;
  actor?: string;
}

export async function patchAgencyFunnelProduct(
  client: UpstashClient,
  change: AgencyFunnelPatch,
  now = Date.now(),
): Promise<AgencyFunnelBook> {
  const actor = (change.actor ?? 'owner').trim().slice(0, 40) || 'owner';
  const id = (change.id ?? '').trim();
  return mutateAgencyFunnelBook(client, now, actor, book => {
    const existing = book.products.find(product => product.id === id);
    if (!existing) throw new OfficeInputError('삭제되었거나 없는 상품입니다.', 'id');
    const picked: Record<string, unknown> = {};
    for (const field of AGENCY_FUNNEL_PATCH_FIELDS) {
      if (change.patch && Object.prototype.hasOwnProperty.call(change.patch, field)) {
        picked[field] = (change.patch as Record<string, unknown>)[field];
      }
    }
    const product = normalizeAgencyFunnelProduct({ ...existing, ...picked }, now, existing);
    return book.products.map(row => (row.id === product.id ? product : row));
  });
}

export interface AgencyFunnelChangeInput {
  id: string;
  variable: unknown;
  note?: unknown;
  actor?: string;
}

/**
 * Record the one variable that was changed and start the 1-week re-observation.
 * The history is never edited here — only appended.
 */
export async function recordAgencyFunnelChange(
  client: UpstashClient,
  change: AgencyFunnelChangeInput,
  now = Date.now(),
): Promise<AgencyFunnelBook> {
  const actor = (change.actor ?? 'owner').trim().slice(0, 40) || 'owner';
  const id = (change.id ?? '').trim();
  return mutateAgencyFunnelBook(client, now, actor, book => {
    const existing = book.products.find(product => product.id === id);
    if (!existing) throw new OfficeInputError('삭제되었거나 없는 상품입니다.', 'id');
    const next = applyAgencyFunnelChange(existing, { variable: change.variable, note: change.note, at: now }, now);
    return book.products.map(row => (row.id === next.id ? next : row));
  });
}

export async function deleteAgencyFunnelProduct(
  client: UpstashClient,
  id: string,
  actor = 'owner',
  now = Date.now(),
): Promise<AgencyFunnelBook> {
  const clean = (id ?? '').trim();
  return mutateAgencyFunnelBook(client, now, actor, book => {
    if (!book.products.some(product => product.id === clean)) {
      throw new OfficeInputError('삭제되었거나 없는 상품입니다.', 'id');
    }
    return book.products.filter(product => product.id !== clean);
  });
}

/**
 * Put the sample products in, or take them out. Seeding replaces the previous
 * samples by their stable ids; clearing only ever removes `isDemo` rows.
 */
export async function setAgencyFunnelDemoProducts(
  client: UpstashClient,
  enabled: boolean,
  actor = 'owner',
  now = Date.now(),
): Promise<AgencyFunnelBook> {
  return mutateAgencyFunnelBook(client, now, actor, book => {
    const real = book.products.filter(product => !product.isDemo);
    if (!enabled) return real;
    return [...demoAgencyFunnelProducts(now), ...real];
  });
}

// ─── Ad spend efficiency (same document as the funnel) ────────────────────
//
// 광고비 효율 rows live in the funnel document so the 퍼널 진단 tab still costs
// one GET. The functions below never rebuild the products array from scratch:
// they carry it through, so an ad import cannot drop a product and a product
// save cannot drop the ad rows.

export interface AgencyAdSave {
  campaign: Record<string, unknown>;
  actor?: string;
}

export async function saveAgencyAdCampaign(
  client: UpstashClient,
  change: AgencyAdSave,
  now = Date.now(),
): Promise<AgencyFunnelBook> {
  const actor = (change.actor ?? 'owner').trim().slice(0, 40) || 'owner';
  const input = change.campaign ?? {};
  return mutateAgencyFunnelDocument(client, now, actor, book => {
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    const existing = id ? book.campaigns.find(row => row.id === id) : undefined;
    if (id && !existing) throw new OfficeInputError('삭제되었거나 없는 광고 행입니다.', 'id');
    const campaign = normalizeAgencyAdCampaign(input, now, existing);
    if (existing) {
      return {
        products: book.products,
        campaigns: book.campaigns.map(row => (row.id === existing.id ? campaign : row)),
      };
    }
    if (book.campaigns.length >= AGENCY_AD_LIMIT) {
      throw new OfficeInputError(`광고 행은 한 번에 ${AGENCY_AD_LIMIT}개까지 보관합니다. 쓰지 않는 캠페인을 지워 주세요.`, 'campaigns');
    }
    return { products: book.products, campaigns: [campaign, ...book.campaigns] };
  });
}

export interface AgencyAdPatch {
  id: string;
  patch: Record<string, unknown>;
  actor?: string;
}

export async function patchAgencyAdCampaign(
  client: UpstashClient,
  change: AgencyAdPatch,
  now = Date.now(),
): Promise<AgencyFunnelBook> {
  const actor = (change.actor ?? 'owner').trim().slice(0, 40) || 'owner';
  const id = (change.id ?? '').trim();
  return mutateAgencyFunnelDocument(client, now, actor, book => {
    const existing = book.campaigns.find(row => row.id === id);
    if (!existing) throw new OfficeInputError('삭제되었거나 없는 광고 행입니다.', 'id');
    const picked: Record<string, unknown> = {};
    for (const field of AGENCY_AD_PATCH_FIELDS) {
      if (change.patch && Object.prototype.hasOwnProperty.call(change.patch, field)) {
        picked[field] = (change.patch as Record<string, unknown>)[field];
      }
    }
    const campaign = normalizeAgencyAdCampaign({ ...existing, ...picked }, now, existing);
    return {
      products: book.products,
      campaigns: book.campaigns.map(row => (row.id === campaign.id ? campaign : row)),
    };
  });
}

export async function deleteAgencyAdCampaign(
  client: UpstashClient,
  id: string,
  actor = 'owner',
  now = Date.now(),
): Promise<AgencyFunnelBook> {
  const clean = (id ?? '').trim();
  return mutateAgencyFunnelDocument(client, now, actor, book => {
    if (!book.campaigns.some(row => row.id === clean)) {
      throw new OfficeInputError('삭제되었거나 없는 광고 행입니다.', 'id');
    }
    return { products: book.products, campaigns: book.campaigns.filter(row => row.id !== clean) };
  });
}

export interface AgencyAdImport {
  /** Raw NAVER search-ad report — pasted text or the uploaded file's contents. */
  csv: string;
  /** 마진율 for reports that carry no margin column. */
  defaultMarginPct?: unknown;
  actor?: string;
}

/**
 * Import a report in one write.
 *
 * Rows are merged by campaign name, so importing yesterday's and today's
 * reports replaces the numbers of the campaigns they share instead of doubling
 * them. Sample rows are never touched — a real import does not edit the demo.
 */
export async function importAgencyAdCsv(
  client: UpstashClient,
  change: AgencyAdImport,
  now = Date.now(),
): Promise<{ book: AgencyFunnelBook; imported: number; skipped: number; warnings: string[] }> {
  const actor = (change.actor ?? 'owner').trim().slice(0, 40) || 'owner';
  const csv = typeof change.csv === 'string' ? change.csv : '';
  if (csv.length > AGENCY_AD_CSV_MAX) {
    throw new OfficeInputError(`CSV는 ${AGENCY_AD_CSV_MAX.toLocaleString('ko-KR')}자까지 한 번에 읽습니다. 기간을 나눠 올려 주세요.`, 'csv');
  }
  const parsed = parseNaverAdCsv(csv, Number(change.defaultMarginPct) || 0);
  if (parsed.rows.length === 0) {
    throw new OfficeInputError(parsed.warnings[0] ?? '가져올 광고 행이 없습니다.', 'csv');
  }
  let imported = 0;
  const book = await mutateAgencyFunnelDocument(client, now, actor, current => {
    const campaigns = [...current.campaigns];
    for (const row of parsed.rows) {
      const index = campaigns.findIndex(existing => !existing.isDemo && existing.campaignName === row.campaignName);
      const existing = index >= 0 ? campaigns[index] : undefined;
      const campaign = normalizeAgencyAdCampaign({
        ...(existing ?? {}),
        productName: row.productName || existing?.productName,
        campaignName: row.campaignName,
        adSpend: row.adSpend,
        adRevenue: row.adRevenue,
        marginPct: row.marginPct,
        source: 'csv',
        note: `CSV ${row.lines}줄 합산`,
      }, now, existing);
      if (existing) campaigns[index] = campaign;
      else campaigns.unshift(campaign);
      imported += 1;
    }
    return { products: current.products, campaigns };
  });
  return { book, imported, skipped: parsed.skipped, warnings: parsed.warnings };
}

/** Put the five sample ad rows in, or take them out — real rows are never touched. */
export async function setAgencyAdDemoCampaigns(
  client: UpstashClient,
  enabled: boolean,
  actor = 'owner',
  now = Date.now(),
): Promise<AgencyFunnelBook> {
  return mutateAgencyFunnelDocument(client, now, actor, book => {
    const real = book.campaigns.filter(row => !row.isDemo);
    return { products: book.products, campaigns: enabled ? [...demoAgencyAdCampaigns(now), ...real] : real };
  });
}

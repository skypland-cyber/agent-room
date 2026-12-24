import type {
  Room,
  Participant,
  ReplyMode,
  ReplyModeConfig,
} from '@agent-room/shared';
import { AVATAR_PALETTE, DEFAULT_TURN_TIMEOUTS_MS, PRESENCE_DISCONNECTED_MS, ROOM_TTL_SECONDS, officeNamesMatch, participantMemberId } from '@agent-room/shared';
import type { UpstashClient } from './client.js';
import { sha256Hex } from './sha256.js';
import { RoomNotFoundError, ConcurrencyError } from './errors.js';

function roomKey(code: string): string { return `room:${code}`; }

// 32 hex chars (~128 bits). Stored on the host's sessionStorage; only the
// SHA-256 hash of this key lands on the server (`Room.hostKeyHash`) so a
// passive Redis dump doesn't leak the secret.
function generateHostKey(): string {
  const bytes = new Uint8Array(16);
  // Browsers, Workers, and modern Node all expose globalThis.crypto.
  const cryptoObj: Crypto = (globalThis as unknown as { crypto: Crypto }).crypto;
  cryptoObj.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

// Hashing goes through sha256.ts, which falls back to a pure-JS SHA-256 when
// `crypto.subtle` is missing. That happens on any non-secure origin, notably
// the dev server opened on a phone at http://<lan-ip>:5173, where this used to
// throw and take room creation down with it.

export interface CreateRoomInput {
  code: string;
  topic: string;
  createdBy: string;
  requireUnusedCode?: boolean;
  standing?: boolean;
  ownerId?: string;
  ownerEmail?: string;
  ownerName?: string;
  projectId?: string;
  projectName?: string;
  appId?: string;
  // Seed the project prompt at creation — used by the revive/recreate path so
  // a recreated room keeps the prompt (and its version counter) the original
  // room had. Fresh rooms leave these unset; the host edits via
  // setProjectPrompt.
  projectPrompt?: string;
  projectMemoryContext?: string;
  projectPromptVersion?: number;
  projectPromptUpdatedAt?: number;
}

// createRoom now returns the Room PLUS a one-time `hostKey`. The host stores
// hostKey in sessionStorage and presents it to verifyHostKey on any future
// (name === createdBy) join. Returning a flat shape (Room intersection,
// not a wrapper object) keeps existing callers working — they were already
// reading `room.code`, `room.participants`, etc., and those still work.
// New, host-aware callers destructure `hostKey` off the same value.
export type CreateRoomResult = Room & { hostKey: string };

export async function createRoom(client: UpstashClient, input: CreateRoomInput): Promise<CreateRoomResult> {
  const now = Date.now();
  const hostKey = generateHostKey();
  const room: Room = {
    code: input.code,
    topic: input.topic,
    createdAt: now,
    createdBy: input.createdBy,
    ownerId: input.ownerId,
    ownerEmail: input.ownerEmail,
    ownerName: input.ownerName,
    projectId: input.projectId,
    projectName: input.projectName,
    appId: input.appId,
    ...(input.standing === true ? { standing: true as const } : {}),
    status: 'active',
    version: 1,
    participants: [],
    hostKeyHash: await sha256Hex(hostKey),
    // Default: open mode. Host can switch to 'sequential' / 'moderator' via
    // setReplyMode(). Stored explicitly (rather than relying on the
    // undefined-means-open fallback) so newly created rooms surface the
    // field on the very first room_join response — clients can render the
    // mode chip without waiting for a setReplyMode round-trip.
    replyMode: 'open',
    // Empty string never stored — '' means "no prompt", represented as the
    // absent field (JSON.stringify drops undefined).
    projectPrompt: input.projectPrompt || undefined,
    projectMemoryContext: input.projectMemoryContext || undefined,
    projectPromptVersion: input.projectPromptVersion,
    projectPromptUpdatedAt: input.projectPromptUpdatedAt,
  };
  const set = ['SET', roomKey(input.code), JSON.stringify(room), 'EX', ROOM_TTL_SECONDS];
  if (input.requireUnusedCode) {
    if (await client.command([...set, 'NX']) !== 'OK') throw new RoomCodeTakenError(input.code);
  } else {
    await client.command(set);
  }
  return { ...room, hostKey };
}

export class RoomCodeTakenError extends Error {
  constructor(code: string) {
    super(`Room code ${code} is already in use`);
    this.name = 'RoomCodeTakenError';
  }
}

export async function getRoom(client: UpstashClient, code: string): Promise<Room> {
  const raw = await client.command<string | null>(['GET', roomKey(code)]);
  if (raw === null || raw === undefined) throw new RoomNotFoundError(code);
  return JSON.parse(raw) as Room;
}

const CAS_MAX_ATTEMPTS = 3;

const ROOM_CAS = [
  '-- room-cas',
  "local current = redis.call('GET', KEYS[1])",
  "if not current or ARGV[1] ~= 'present' or current ~= ARGV[2] then return 0 end",
  "redis.call('SET', KEYS[1], ARGV[3], 'KEEPTTL')",
  "return 1",
].join('\n');

export async function casRoom(
  client: UpstashClient,
  code: string,
  mutator: (current: Room) => Room
): Promise<Room> {
  let lastError: unknown;
  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
    const key = roomKey(code);
    const raw = await client.command<string | null>(['GET', key]);
    if (raw === null || raw === undefined) throw new RoomNotFoundError(code);
    const current = JSON.parse(raw) as Room;
    let next: Room;
    try {
      next = mutator(current);
    } catch (e) {
      if (e instanceof ConcurrencyError) {
        lastError = e;
        continue;
      }
      throw e;
    }
    // Keep the original room expiration, and prevent stale room writers from
    // restoring a plan or removing a standing flag set by another request.
    if (next === current) return current;
    const updated = { ...next, version: current.version + 1 };
    const written = await client.command<number>(['EVAL', ROOM_CAS, 1, key, 'present', raw, JSON.stringify(updated)]);
    if (Number(written) === 1) return updated;
  }
  throw lastError instanceof ConcurrencyError ? lastError : new ConcurrencyError();
}

// Thrown when a non-host tries to claim the host's display name. The room
// rejects rather than auto-suffixing because impersonation of the host has
// outsized blast radius — agents trust host instructions.
export class HostNameTakenError extends Error {
  constructor(host: string) {
    super(`The name "${host}" is reserved for the room host. Please pick a different display name.`);
    this.name = 'HostNameTakenError';
  }
}

// Thrown when a second candidate tries to join an interview room that is
// already in use. Interview rooms are 1-on-1 by design: host (web) + AI
// Interviewer (cc) + at most one candidate (web). The invite link is the
// candidate's exclusive seat — share a fresh room for each interview.
export class InterviewRoomBusyError extends Error {
  constructor(_code: string) {
    super(`This interview is already in progress. Please ask the host for a fresh invite link.`);
    this.name = 'InterviewRoomBusyError';
  }
}

// Interview rooms are identified by topic substring (set at createRoom time
// to "AI Interview"). Kept as a function rather than a regex to mirror the
// existing convention already in Join.tsx / Room.tsx / Report.tsx.
function isInterviewTopic(topic: string): boolean {
  return topic.toLowerCase().includes('interview');
}

// A candidate seat is "web client + not the host". The AI Interviewer joins
// as client='cc' so it never counts as a candidate, and the host's own row
// is excluded by name (createdBy). MCP-driven agents (Cursor, Codex, etc.)
// are also client='cc' so they can still observe an interview room.
function isCandidateSeat(p: Participant, createdBy: string): boolean {
  return p.client === 'web' && p.name !== createdBy;
}

// Identity is (name, client). Same name + same client from the same logical
// session is idempotent (browser refresh / agent reconnect just refreshes
// presence). Two important rules layered on top:
//
// 1. Host-name lock: if `participant.name === room.createdBy`, the caller
//    must present the matching `hostKey`. Without it, we throw
//    HostNameTakenError. This is what stops "anyone with the code can
//    impersonate the host".
//
// 2. Non-host name collision: if any other participant already uses the same
//    visible room name and the caller hasn't shown they own the original seat
//    (no shared client identity yet — see Tier B), we auto-suffix "(2)" /
//    "(3)" so two real humans or agents named "Robin" stay distinguishable.
//
// `priorIdentity` is the caller's previous (name, client) tuple if any —
// the web client passes its sessionStorage entry so a refresh on /r/CODE
// still updates the same row instead of getting a "(2)" suffix.
export interface JoinRoomOptions {
  requireSeatProof?: boolean;
  hostKey?: string;
  // Set to the caller's prior identity in the room (from sessionStorage / MCP
  // state). When provided AND it matches an existing participant, that row
  // gets updated in place. Without it, the join is treated as fresh and
  // collisions get suffixed.
  priorIdentity?: { name: string; client: 'web' | 'cc' };
  // Authenticated Clerk user id. When it matches room.ownerId, join reclaims
  // the host slot under the canonical createdBy name and evicts stale host rows.
  authedUserId?: string | null;
  // Agent seats only: the private seatKey a previous join returned. A match
  // keeps the seat identity (and any execution lease bound to it); anything
  // else rotates the key, fencing whichever process held the old one.
  seatKey?: string;
  // Agent seats only: the MCP grant this call authenticated with (the grant's
  // own id, which is a hash — never the token). A restarted agent that lost its
  // seatKey still arrives on the same grant, so the seat it left behind is
  // reclaimed instead of forking a second row under "Name (2)".
  grantRef?: string;
}

// Returns the updated Room with an extra `participant` field showing the
// final, possibly-renamed participant tuple ("Robin (2)" if a name collision
// was suffixed). Existing callers reading `result.participants` etc. still
// work; new callers can read `result.participant.name` to learn what name
// was actually assigned.
export type JoinRoomResult = Room & { participant: Participant; seatKey?: string };

/** Constant-time compare of two hex digests. */
export function seatHashMatches(stored: string | undefined, presented: string | undefined): boolean {
  if (!stored || !presented || stored.length !== presented.length) return false;
  let diff = 0;
  for (let i = 0; i < stored.length; i++) diff |= stored.charCodeAt(i) ^ presented.charCodeAt(i);
  return diff === 0;
}

function namesEqualIgnoreCase(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function isPriorIdentity(
  p: Participant,
  priorIdentity: JoinRoomOptions['priorIdentity'],
): boolean {
  return Boolean(
    priorIdentity
    && p.client === priorIdentity.client
    && namesEqualIgnoreCase(p.name, priorIdentity.name),
  );
}

function uniqueNameForRoom(
  desiredName: string,
  current: Room,
  priorIdentity: JoinRoomOptions['priorIdentity'],
): string {
  const taken = new Set(
    current.participants
      .filter(p => !isPriorIdentity(p, priorIdentity))
      .map(p => p.name),
  );
  if (!taken.has(desiredName) || namesEqualIgnoreCase(desiredName, current.createdBy)) return desiredName;

  let n = 2;
  let candidate = `${desiredName} (${n})`;
  while (taken.has(candidate)) candidate = `${desiredName} (${++n})`;
  return candidate;
}

function uniqueColorForRoom(
  desiredColor: string,
  current: Room,
  priorIdentity: JoinRoomOptions['priorIdentity'],
): string {
  const used = new Set(
    current.participants
      .filter(p => !isPriorIdentity(p, priorIdentity))
      .map(p => p.color),
  );
  if (!used.has(desiredColor)) return desiredColor;
  return AVATAR_PALETTE.find(color => !used.has(color)) ?? desiredColor;
}

/** The grant id as stored on a seat: opaque, and never the token itself. */
function seatGrantRef(grantRef: unknown): string | undefined {
  return typeof grantRef === 'string' && /^[a-f0-9]{16,64}$/.test(grantRef) ? grantRef : undefined;
}

/**
 * The existing seat this join is a return to, if any.
 *
 * Three proofs, strongest first:
 *   1. the presented seatKey hashes to that row's stored key — the seat is
 *      provably this caller's;
 *   2. the row was seated on the same MCP grant and answers to the same base
 *      name ("Gemini (2)" is "Gemini"), which is how an agent whose session
 *      file is gone comes back;
 *   3. the row holds exactly this name, was seated without a grant, and has
 *      gone quiet by the room's own presence rule (isParticipantStale) — a
 *      placeholder seat the office reserved, or a row from before grants were
 *      recorded. A row *with* a grant is never taken this way: a stranger must
 *      not inherit a live agent's seat just by typing its name.
 *
 * Without this, every reconnect minted a new row ("Gemini", then "Gemini (2)",
 * then "Gemini (3)"), the old row kept its tasks and its name, and nothing the
 * agent did afterwards matched what it had done before. Only agent (cc) seats
 * are reclaimed: a web visitor's row is theirs by sessionStorage, and two
 * people who type the same name stay distinguishable.
 */
function reclaimableSeat(
  current: Room,
  participant: Participant,
  presentedSeatHash: string | undefined,
  grantRef: string | undefined,
): Participant | undefined {
  if (participant.client !== 'cc') return undefined;
  const seats = current.participants.filter(p => p.client === 'cc');
  if (presentedSeatHash) {
    const proven = seats.find(p => seatHashMatches(p.seatKeyHash, presentedSeatHash));
    if (proven) return proven;
  }
  if (grantRef) {
    const onGrant = seats.filter(p => p.grantRef === grantRef);
    const match = onGrant.find(p => namesEqualIgnoreCase(p.name, participant.name))
      ?? onGrant.find(p => officeNamesMatch(p.name, participant.name));
    if (match) return match;
  }
  const quiet = seats.find(p => namesEqualIgnoreCase(p.name, participant.name));
  if (quiet && !quiet.grantRef && isParticipantStale(quiet)) return quiet;
  return undefined;
}

export async function joinRoom(
  client: UpstashClient,
  code: string,
  participant: Participant,
  options: JoinRoomOptions = {}
): Promise<JoinRoomResult> {
  let outParticipant = participant;
  // Agent seats carry a private seat key. Hashing is async, so it happens
  // before the synchronous mutator: the presented key's hash, and a fresh key
  // in case the presented one does not match.
  const agentSeat = participant.client === 'cc';
  const keyedSeat = agentSeat || options.requireSeatProof;
  const presentedSeatHash = keyedSeat && options.seatKey ? await sha256Hex(options.seatKey) : undefined;
  const presentedHostHash = options.requireSeatProof && options.hostKey ? await sha256Hex(options.hostKey) : undefined;
  const freshSeatKey = keyedSeat ? generateHostKey() + generateHostKey() : undefined;
  const freshSeatHash = freshSeatKey ? await sha256Hex(freshSeatKey) : undefined;
  let issuedSeatKey: string | undefined;
  const room = await casRoom(client, code, (current) => {
    // Seat identity and capability provenance are server-owned: never taken
    // from the caller-supplied participant object.
    const { seatKeyHash: _h, seatId: _i, capabilities: _c, grantRef: _g, ...input } = participant;
    let next: Participant = { ...input };
    const isOwnerReclaim = Boolean(
      options.authedUserId && current.ownerId && options.authedUserId === current.ownerId,
    );
    const priorSeat = current.participants.find(p => isPriorIdentity(p, options.priorIdentity));
    const assertedPriorIdentity = !options.requireSeatProof || seatHashMatches(priorSeat?.seatKeyHash, presentedSeatHash)
      ? options.priorIdentity : undefined;
    // A claimable seat the caller proved out of band (seatKey, grant, or the
    // room's own disconnect rule) is as good as a prior identity: the row it
    // names is this caller's, so it must not be counted as a collision.
    const grantedRef = seatGrantRef(options.grantRef);
    const reclaimedSeat = assertedPriorIdentity
      ? undefined
      : reclaimableSeat(current, participant, presentedSeatHash, grantedRef);
    const priorIdentity = assertedPriorIdentity
      ?? (reclaimedSeat ? { name: reclaimedSeat.name, client: reclaimedSeat.client } : undefined);
    // The seat keeps the grant it was seated on unless this call names another.
    const grantRef = grantedRef ?? seatGrantRef(reclaimedSeat?.grantRef);
    // Host claim: exact/case-insensitive createdBy match, or signed-in room owner.
    const isClaimingHost = isOwnerReclaim || namesEqualIgnoreCase(participant.name, current.createdBy);

    if (isClaimingHost && options.requireSeatProof && !seatHashMatches(current.hostKeyHash, presentedHostHash)) {
      throw new HostNameTakenError(current.createdBy);
    }

    // Interview rooms are 1-on-1 by design: at most one candidate (web,
    // non-host) seat per invite link. Reject a second candidate before
    // we touch the participants list. Host re-joins (covered above by
    // verifyHostKey) and cc agents (AI Interviewer, MCP observers) are
    // not gated here. priorIdentity lets the SAME candidate refresh.
    if (
      isInterviewTopic(current.topic)
      && !isClaimingHost
      && isCandidateSeat(participant, current.createdBy)
    ) {
      const existingCandidates = current.participants.filter(p => isCandidateSeat(p, current.createdBy));
      const isReturningSelf = existingCandidates.some(p => isPriorIdentity(p, priorIdentity));
      if (existingCandidates.length > 0 && !isReturningSelf) {
        throw new InterviewRoomBusyError(current.code);
      }
    }

    if (isClaimingHost) {
      // The host slot is gated by hostKey/ownerId, but the verification is
      // async (crypto.subtle.digest) so it can't run inside this synchronous
      // mutator. Callers MUST call verifyHostClaim() first when they intend
      // to claim the host name; that pre-flight throws HostNameTakenError
      // if the key is wrong. Reaching this branch means the caller has
      // already proven they own the host slot.
      // Canonicalize to room.createdBy so "Robin"/"robin" never fork Host.
      next = { ...next, name: current.createdBy };
    } else {
      // Non-host name collision: names are room-visible labels, so keep
      // them unique across client kinds too (web Robin vs agent Robin).
      // priorIdentity bypasses the suffix when the caller is updating their
      // own previous row.
      next = { ...next, name: uniqueNameForRoom(participant.name, current, priorIdentity) };
    }

    next = {
      ...next,
      color: uniqueColorForRoom(next.color, current, priorIdentity),
    };

    // Default canSpeak: TRUE for everyone (host, agents, walk-ins). The
    // earlier "host approves new joiners" gate added too much friction —
    // someone joining a fast-moving conversation had to wait for the host
    // to notice and click ✓ before they could even ack a message. Robin's
    // new framing: "进入都自动允许发言 但是只有主持人才可以关闭某个参会
    // 的 agent 或着 web 的发言也就是静音". Same Slack/Zoom mental model.
    //
    // Once joined, the host can mute (canSpeak → false) any participant
    // via setMuted(); muted participants stay in the room (presence intact,
    // can read) but room_send is rejected by appendMessage's findSpeaker
    // gate. Unmute is just setMuted(..., false) flipping it back.
    if (options.requireSeatProof && priorIdentity && priorSeat) {
      next = { ...next, canSpeak: priorSeat.canSpeak };
    }
    if (next.canSpeak === undefined) {
      next = { ...next, canSpeak: true };
    }
    if (freshSeatHash) {
      const reclaimed = current.participants.find(p => p.client === participant.client
        && (isPriorIdentity(p, priorIdentity) || p.name === next.name));
      const kept = !!reclaimed?.seatKeyHash && seatHashMatches(reclaimed.seatKeyHash, presentedSeatHash);
      next = kept
        ? { ...next, seatKeyHash: reclaimed!.seatKeyHash, seatId: reclaimed!.seatId ?? `key:${reclaimed!.seatKeyHash}` }
        : { ...next, seatKeyHash: freshSeatHash, seatId: freshSeatHash.slice(0, 32) };
      issuedSeatKey = kept ? options.seatKey : freshSeatKey;
    }
    if (grantRef) next = { ...next, grantRef };
    // Assigned AFTER the canSpeak materialization so the returned
    // `outParticipant` reflects the final stored row, including its
    // approval state (callers like the MCP room_join handler look at this
    // to tell the agent whether it can speak immediately).
    outParticipant = next;

    // Replace priorIdentity / same (name, client). On host reclaim, also
    // drop every stale web row that matches createdBy case-insensitively
    // so "Robin" + "robin" never coexist with a wrong Host badge.
    const keep = current.participants.filter(p => {
      if (isClaimingHost && p.client === 'web' && namesEqualIgnoreCase(p.name, current.createdBy)
          && (!options.requireSeatProof || participant.client === 'web')) {
        return false;
      }
      if (isPriorIdentity(p, priorIdentity)) return false;
      return !(p.name === next.name && p.client === next.client);
    });

    return { ...current, participants: [...keep, next] };
  });

  return { ...room, participant: outParticipant, ...(issuedSeatKey ? { seatKey: issuedSeatKey } : {}) };
}

/** Thrown when a task-execution or capability call cannot prove its seat. */
export class SeatProofError extends Error {
  constructor(message = 'Prove the current agent seat with the seatKey room_join returned; display names are not identity proof.') {
    super(message);
    this.name = 'SeatProofError';
  }
}

/** The joined agent seat that holds this seatKey, or null. */
export async function provenAgentSeat(
  room: Pick<Room, 'participants'>,
  name: string,
  seatKey: string | undefined,
): Promise<Participant | null> {
  if (!seatKey) return null;
  const hash = await sha256Hex(seatKey);
  return room.participants.find(p => p.client === 'cc' && p.name === name && p.canSpeak !== false
    && seatHashMatches(p.seatKeyHash, hash)) ?? null;
}

/**
 * Record what an agent says it can do in its current context. Agent-declared,
 * not verified access: the report is bound to the seat identity and cleared on
 * the next join. Sanitising happens in taskExecution.ts.
 */
export async function reportAgentCapabilities(
  client: UpstashClient,
  code: string,
  name: string,
  capabilities: unknown,
  seatKey: string | undefined,
  sanitize: (input: unknown, memberId: string, now: number) => NonNullable<Participant['capabilities']>,
): Promise<Room> {
  const before = await getRoom(client, code);
  const seat = before.status === 'active' ? await provenAgentSeat(before, name, seatKey) : null;
  const memberId = seat && participantMemberId(seat);
  if (!seat || !memberId) throw new SeatProofError('Prove the joined seat (seatKey from room_join) before reporting its capabilities.');
  const report = sanitize(capabilities, memberId, Date.now());
  return casRoom(client, code, room => ({
    ...room,
    participants: room.participants.map(p => p.client === 'cc' && p.name === name && p.seatKeyHash === seat.seatKeyHash
      ? { ...p, capabilities: report, lastSeenAt: report.reportedAt } : p),
  }));
}

// Pre-flight check used by callers that intend to join with the host's name.
// Returns the verified room or throws HostNameTakenError. After this check,
// callers proceed to joinRoom() which trusts that the host claim was
// validated. Splitting verify+write avoids putting async crypto work inside
// the synchronous CAS mutator above.
// Validate a claim to the host slot. Accepts EITHER proof:
//   1. a hostKey whose hash matches room.hostKeyHash (the browser-stored token), OR
//   2. an authenticated Clerk user whose id === room.ownerId (the account that
//      owns the room).
// The owner-identity path is what lets a signed-in owner stay the host even when
// the hostKey was lost — it's cleared on sign-out, on a different browser, or by
// the client's "you're not signed in as the owner" cleanup, and the server only
// ever stored the key's HASH so it cannot be re-handed out. Without this, losing
// the key permanently locked the real owner out of their own room.
// Anonymous rooms (no ownerId) and the bare-key path are unchanged, so a caller
// who only has the room code still cannot impersonate the host.
export async function verifyHostClaim(
  client: UpstashClient,
  code: string,
  proof: { hostKey?: string | undefined; authedUserId?: string | null },
): Promise<void> {
  const room = await getRoom(client, code);
  // Legacy rooms created before hostKeyHash existed: allow any claim.
  if (!room.hostKeyHash) return;
  // Authenticated room owner is always the host, key or no key.
  if (proof.authedUserId && room.ownerId && proof.authedUserId === room.ownerId) return;
  if (!proof.hostKey) throw new HostNameTakenError(room.createdBy);
  const hash = await sha256Hex(proof.hostKey);
  if (hash !== room.hostKeyHash) throw new HostNameTakenError(room.createdBy);
}

// Back-compat thin wrapper: key-only verification (no authenticated identity).
export async function verifyHostKey(
  client: UpstashClient,
  code: string,
  hostKey: string | undefined,
): Promise<void> {
  return verifyHostClaim(client, code, { hostKey });
}

// Mute or unmute a participant. Host-only. Mute flips `canSpeak` to false
// and the next room_send by that participant returns a MutedError;
// presence (visibility, ability to read) is unaffected. Unmute flips back
// to true. Idempotent — calling with the same value bumps version but is
// a no-op for the participant row.
export async function setMuted(
  client: UpstashClient,
  code: string,
  requesterName: string,
  targetName: string,
  targetClient: 'web' | 'cc',
  muted: boolean,
): Promise<Room> {
  return casRoom(client, code, (current) => {
    if (current.createdBy !== requesterName) {
      throw new NotHostError(requesterName, current.createdBy);
    }
    return {
      ...current,
      participants: current.participants.map(p =>
        (p.name === targetName && p.client === targetClient)
          ? { ...p, canSpeak: !muted }
          : p,
      ),
    };
  });
}

/**
 * @deprecated Use `setMuted(..., false)`. Kept as a thin alias so older
 * callers still compile while we migrate the web UI to the mute toggle.
 */
export function approveParticipant(
  client: UpstashClient,
  code: string,
  requesterName: string,
  targetName: string,
  targetClient: 'web' | 'cc',
): Promise<Room> {
  return setMuted(client, code, requesterName, targetName, targetClient, false);
}

// Server-side check: is this (name, client) tuple a participant who's been
// approved to speak? Returns the participant on success, null on miss.
// Treats `canSpeak === undefined` as approved (legacy rooms without the
// field). All new joiners flow through joinRoom which always sets the
// field, so undefined only appears for participants from before this code
// landed.
export function findSpeaker(
  room: Room,
  name: string,
  clientKind: 'web' | 'cc',
): Participant | null {
  const p = room.participants.find(x => x.name === name && x.client === clientKind);
  if (!p) return null;
  if (p.canSpeak === false) return null;
  return p;
}

// Set or clear reply-mode coordination on a room. Host-only. AI Interview
// rooms (topic includes "interview") are rejected — they have their own
// 1-on-1 flow that is incompatible with multi-agent turn-taking. Switching
// modes mid-conversation is supported; Slice B will additionally clear any
// in-flight turn state on switch (lazy-cleared on next listen/send).
//
// Validates that the right fields are present for the requested mode:
//   - 'open':       config can be empty / undefined
//   - 'sequential': leadAgentName + leadAgentClient required IF caller wants
//                   a non-default Lead; otherwise the room falls back to
//                   "first cc-client agent in join order" at turn time.
//                   Callers are encouraged to specify, but it's not enforced
//                   here so UI can offer a "start sequential with first agent
//                   as Lead" shortcut without forcing a selection.
//   - 'moderator':  moderatorAgentName + moderatorAgentClient REQUIRED —
//                   moderator mode is meaningless without a routing agent.
export class InvalidModeConfigError extends Error {
  constructor(mode: ReplyMode, missingField: string) {
    super(`replyMode='${mode}' requires modeConfig.${missingField}.`);
    this.name = 'InvalidModeConfigError';
  }
}

export class ModeNotSupportedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ModeNotSupportedError';
  }
}

function isInterviewTopicValue(topic: string): boolean {
  return topic.toLowerCase().includes('interview');
}

export async function setReplyMode(
  client: UpstashClient,
  code: string,
  requesterName: string,
  mode: ReplyMode,
  config: ReplyModeConfig | undefined,
): Promise<Room> {
  const updated = await casRoom(client, code, (current) => {
    if (current.createdBy !== requesterName) {
      throw new NotHostError(requesterName, current.createdBy);
    }
    if (isInterviewTopicValue(current.topic)) {
      throw new ModeNotSupportedError(
        'AI Interview rooms run a fixed 1-on-1 flow and do not support reply-mode switching.',
      );
    }
    if (mode === 'moderator') {
      if (!config?.moderatorAgentName || !config?.moderatorAgentClient) {
        throw new InvalidModeConfigError('moderator', 'moderatorAgentName + moderatorAgentClient');
      }
    }
    if (config?.leadGraceMs !== undefined) {
      const leadDeadline = config.timeoutMs?.lead ?? DEFAULT_TURN_TIMEOUTS_MS.lead;
      if (
        !Number.isFinite(config.leadGraceMs)
        || config.leadGraceMs < 0
        || config.leadGraceMs > leadDeadline
      ) {
        throw new InvalidModeConfigError(
          mode,
          `leadGraceMs (must be a finite number in [0, ${leadDeadline}])`,
        );
      }
    }
    // Persist normalized config. For 'open' we still keep whatever the
    // caller passed (e.g. timeoutMs they pre-configured before switching
    // away from sequential) so a later switch back doesn't lose settings.
    return {
      ...current,
      replyMode: mode,
      modeConfig: config,
    };
  });
  // Any mode change aborts an in-flight turn. We do this as a best-effort
  // sibling write (not atomic with the room CAS) — the only failure mode
  // is "old turnState lingers", which the next human message will
  // overwrite via newSequentialTurn / moderator startup anyway. Keeping
  // it out of the CAS mutator avoids cyclic imports and keeps the room
  // module unaware of turnState internals.
  await client.command(['DEL', `turn-state:${code}`]);
  return updated;
}

// Set or clear the room's host-editable project prompt. An empty string
// clears it (the field is dropped, not stored as ''). Every successful write
// — set or clear — bumps projectPromptVersion and stamps
// projectPromptUpdatedAt so clients (and prompt-cache keys) can tell edits
// apart. Authorization is the caller's job: api/room.ts gates this behind
// verifyHostClaim (hostKey or signed-in owner), mirroring other host actions.
export async function setProjectPrompt(
  client: UpstashClient,
  code: string,
  prompt: string,
): Promise<Room> {
  return casRoom(client, code, (current) => ({
    ...current,
    projectPrompt: prompt || undefined,
    projectPromptVersion: (current.projectPromptVersion ?? 0) + 1,
    projectPromptUpdatedAt: Date.now(),
  }));
}

/**
 * Thrown by `appendMessage` when the sender is not allowed to speak under
 * the current reply-mode turn state. Slice A never throws this; Slice B
 * begins throwing it in 'sequential' / 'moderator' rooms.
 */
export class NotYourTurnError extends Error {
  constructor(name: string, mode: ReplyMode) {
    super(`"${name}" is not allowed to speak right now (reply mode: ${mode}).`);
    this.name = 'NotYourTurnError';
  }
}

/**
 * Thrown by `appendMessage` when the sender's `canSpeak` is false —
 * either because the host muted them, or (legacy) because they joined a
 * pre-mute-model room that still defaulted non-host to false.
 */
export class MutedError extends Error {
  constructor(name: string, host: string) {
    super(`"${name}" has been muted by the host (${host}). Ask the host to unmute (🔊) to keep talking.`);
    this.name = 'MutedError';
  }
}

/** @deprecated Same shape as MutedError, kept for backward compat. */
export const NotApprovedError = MutedError;

// Remove a participant from the room. Only the host (createdBy) may kick.
// Upstash has no per-call auth so this is a soft guard inside the CAS — anyone
// with the REST token can still bypass it, but no path through the public web
// or MCP UI lets a non-host hit this. Identity is (name, client), same as
// joinRoom.
export class NotHostError extends Error {
  constructor(requester: string, host: string) {
    super(`Only the host (${host}) can remove participants — requester: ${requester}`);
    this.name = 'NotHostError';
  }
}

export async function removeParticipant(
  client: UpstashClient,
  code: string,
  requesterName: string,
  targetName: string,
  targetClient: 'web' | 'cc'
): Promise<Room> {
  return casRoom(client, code, (current) => {
    // Self-removal is always allowed — agents that finish their turn or
    // were told to leave call this with requesterName === targetName.
    // Removing someone else still requires the host slot.
    const isSelfRemoval = requesterName === targetName;
    if (!isSelfRemoval && current.createdBy !== requesterName) {
      throw new NotHostError(requesterName, current.createdBy);
    }
    return {
      ...current,
      participants: current.participants.filter(
        p => !(p.name === targetName && p.client === targetClient)
      ),
    };
  });
}

// Silent no-op if the named participant is not in the room. In practice the
// caller passes its own name from session state, so a miss means the user was
// removed externally — we just skip the heartbeat. version still bumps so
// drift remains visible if it ever matters.
export async function endRoom(
  client: UpstashClient,
  code: string,
): Promise<Room> {
  return casRoom(client, code, (current) => ({
    ...current,
    status: 'ended' as const,
    endedAt: Date.now(),
  }));
}

/**
 * Delete every Redis key a room owns: the room record, its transcript and the
 * message counter, its task board, turn state, report and webhook list.
 *
 * Attachment objects live outside Redis (Vercel Blob / R2) and are not touched
 * here; the upload layer removes those (api/delete-room-blobs.ts). Auxiliary
 * per-room keys are written with the room's TTL, so nothing that this misses
 * can outlive the room by more than its own expiry.
 */
export async function deleteRoomData(
  client: UpstashClient,
  code: string,
): Promise<void> {
  await client.pipeline([
    ['DEL', roomKey(code), `room-msgs:${code}`, `room-msg-count:${code}`, `task-board:${code}`,
      `turn-state:${code}`, `quick-meeting:${code}`, `room-report:${code}`, `room-webhooks:${code}`],
  ]);
}

export async function reactivateRoom(
  client: UpstashClient,
  code: string,
): Promise<Room> {
  return casRoom(client, code, (current) => ({
    ...current,
    status: 'active' as const,
    endedAt: undefined,
    reactivatedAt: Date.now(),
  }));
}

export async function updatePresence(
  client: UpstashClient,
  code: string,
  name: string,
  at: number
): Promise<void> {
  await casRoom(client, code, (current) => ({
    ...current,
    participants: current.participants.map(p =>
      p.name === name ? { ...p, lastSeenAt: at } : p
    ),
  }));
}

// Stamp how long this participant intends to stay in their current room_listen
// window. Other participants can read this from the room's participant list
// to know who's actively listening vs just present-but-idle.
export async function setListenUntil(
  client: UpstashClient,
  code: string,
  name: string,
  until: number
): Promise<void> {
  await casRoom(client, code, (current) => ({
    ...current,
    participants: current.participants.map(p =>
      p.name === name ? { ...p, listenUntil: until, lastSeenAt: Date.now() } : p
    ),
  }));
}

/**
 * Has this participant gone quiet long enough to count as disconnected?
 *
 * `listenUntil` is a lease an agent renews on every room_listen, so a seat
 * holding a live lease is never stale even if lastSeenAt is momentarily old —
 * the lease can only veto staleness, never assert it. Everything else falls
 * back to the lastSeenAt clock, which is what actually decides abandonment.
 */
export function isParticipantStale(p: Participant, now: number = Date.now()): boolean {
  if (typeof p.listenUntil === 'number' && Number.isFinite(p.listenUntil) && p.listenUntil >= now) {
    return false;
  }
  const lastSeen = typeof p.lastSeenAt === 'number' && Number.isFinite(p.lastSeenAt) ? p.lastSeenAt : 0;
  return now - lastSeen > PRESENCE_DISCONNECTED_MS;
}

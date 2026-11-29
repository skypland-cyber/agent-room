// Character set for meeting codes — excludes 0 O I L 1 to avoid confusion
export const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_SEGMENT_LEN = 3;
export const CODE_SEGMENTS = 3;
export const CODE_LEN = CODE_SEGMENT_LEN * CODE_SEGMENTS;    // 9

// Room lifetime — one meeting room lives 30 days from creation, then every
// room-scoped key (room, messages, board, turn state, webhooks) expires with it.
export const ROOM_TTL_SECONDS = 30 * 24 * 60 * 60;           // 2592000
/**
 * After this long with no chat (type=msg) from anyone, a host/cron may end
 * the room so MCP listen loops can stop. System/join lines do not reset the
 * clock. Any new chat reply does.
 */
export const CHAT_SILENCE_END_MS = 30 * 60 * 1000;

// Message cap
export const MAX_MESSAGES_PER_ROOM = 500;

// Polling cadence (ms)
//
// These are the browser's reads, and each one is a Redis command (or two) in a
// free plan measured in commands: a room page left open on a desk was 1.4
// commands a second before this was raised. A poll that finds nothing now costs
// one command (see listMessages), and 5s/10s is still faster than a person
// reads the page — a message the user sends paints immediately because it is
// echoed optimistically, and a peer's message lands within five seconds.
export const MESSAGE_POLL_MS = 5000;
export const ROOM_POLL_MS = 10000;
/** When the browser tab is hidden: the page is not being read, so poll rarely. */
export const MESSAGE_POLL_HIDDEN_MS = 15000;
export const ROOM_POLL_HIDDEN_MS = 15000;
export const HEARTBEAT_MS = 30000;
export const PRESENCE_STALE_MS = 60000;
// Past this many ms with no heartbeat AND no active listen window we treat
// the participant as disconnected — most likely they got killed mid-session
// without calling room_leave (Cursor / Codex sessions terminated by user
// just exit, never tell the room they're gone). UI surfaces this so the
// host can manually remove them.
export const PRESENCE_DISCONNECTED_MS = 5 * 60 * 1000;

// `listenUntil` is a LEASE, not a promise. The hosted MCP endpoint stamps it
// once for the window it is actually holding (hold + grace) and releases it in
// a `finally`, so an ordinary return stops reading as "Listening" immediately.
// These two are the fallback for callers that do not say how long they will
// hold: a short lease renewed on a timer.
//
// Why the hosted path stopped renewing on a timer: every stamp is a
// read-modify-write of the whole room document (GET + SET), and at a 5s renew
// inside a 40s hold that was ~8 writes — 36 of the ~100 Redis commands one
// listen cost. A hold is bounded (LISTEN_MAX_MS), so one lease that covers it
// costs two writes per call instead of one every five seconds.
export const LISTEN_LEASE_MS = 15000;
export const LISTEN_LEASE_RENEW_MS = 5000;

// How often a held room_listen re-reads storage for new messages.
//
// Idle polling was the single largest Redis cost in the free tier's budget: a
// flat 2s poll is ~1 command per second per seated agent, whether or not
// anything happens. The poll starts at LISTEN_POLL_MS so a live conversation
// still arrives fast, then backs off geometrically to LISTEN_POLL_MAX_MS while
// the room stays quiet, and drops back the moment anything lands. Latency to a
// message in a quiet room is therefore at most LISTEN_POLL_MAX_MS, which is
// below the speaking-turn grace windows of every reply mode.
export const LISTEN_POLL_MS = 2000;
export const LISTEN_POLL_MAX_MS = 45_000;
export const LISTEN_POLL_GROWTH = 1.6;

// The room document (status, participants, reply mode) is re-read on this
// clock instead of on every poll. It answers two questions: has the room ended /
// was I removed, and does the floor now belong to me (a turn timeout landing on
// an unchanged transcript). Twenty seconds is the cadence the floor recheck was
// already on, and it is one read per twenty seconds instead of one per two.
export const LISTEN_ROOM_CHECK_MS = 20_000;

// The same check, on a slower clock, for a room that is not taking turns.
//
// Floor grants only happen in sequential/moderator rooms, so in an open room the
// read is there for two things that are not urgent: the room ending and the seat
// being kicked. A minute is well inside both (an ended room stops the agent on
// its next check, and a removed seat has already lost its leases).
export const LISTEN_ROOM_CHECK_OPEN_MS = 60_000;

// Avatar palette — indigo/pink/amber/violet/emerald/rose/sky/fuchsia
export const AVATAR_PALETTE: readonly string[] = [
  '#5B6AFF',
  '#EC4899',
  '#F59E0B',
  '#8B5CF6',
  '#10B981',
  '#F43F5E',
  '#0EA5E9',
  '#D946EF',
];

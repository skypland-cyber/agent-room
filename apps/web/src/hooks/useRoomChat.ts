import { useCallback, useEffect, useRef, useState } from 'react';
import type { OfficeChatMessage, OfficeChatRoom, OfficeRoomDigest, QuickMeeting } from '@agent-room/shared';
import { OfficeApiError, roomChat, sayToRoom } from '../lib/officeApi.js';

export const CHAT_POLL_MS = 8_000;
export const CHAT_KEEP = 120;
/** While a 빠른회의 is running the card counts down, so the panel polls tighter. */
export const QUICK_MEETING_POLL_MS = 6_000;
export const QUICK_MEETING_CEILING_MS = 15_000;

type ReadOptions = { full?: boolean; digest?: boolean };
type ReadResult = { ok: boolean; grew: boolean };

export interface RoomChat {
  room: OfficeChatRoom | null;
  messages: OfficeChatMessage[];
  digest: OfficeRoomDigest | null;
  loading: boolean;
  error: string | null;
  sending: boolean;
  sendError: string | null;
  lastSeen: number | null;
  send: (text: string) => Promise<boolean>;
  refresh: () => void;
  loadDigest: () => void;
  quickMeeting?: QuickMeeting | null;
  /** Apply a quick-meeting state returned by a control action (start/conclude/cancel) at once. */
  applyQuickMeeting?: (meeting: QuickMeeting | null) => void;
}

function appendMessages(current: OfficeChatMessage[], incoming: OfficeChatMessage[]): OfficeChatMessage[] {
  const ids = new Set(current.map(message => message.id));
  const merged = [...current];
  for (const message of incoming) {
    if (!ids.has(message.id)) {
      ids.add(message.id);
      merged.push(message);
    }
  }
  return merged.slice(-CHAT_KEEP);
}

/** Keep confirmed order even if a locally posted message arrived before the preceding read. */
export function reconcileRoomMessages(
  current: OfficeChatMessage[],
  incoming: OfficeChatMessage[],
  pending: Map<number, OfficeChatMessage>,
  reset: boolean,
): OfficeChatMessage[] {
  const confirmed = reset ? [] : current.filter(message => !pending.has(message.id));
  for (const message of incoming) pending.delete(message.id);
  return appendMessages(appendMessages(confirmed, incoming), [...pending.values()]);
}

export function createRoomChatPoller(
  read: (options: ReadOptions) => Promise<ReadResult>,
  visible: () => boolean,
  ended: () => boolean,
  timers: Pick<Window, 'setTimeout' | 'clearTimeout'>,
  baseMs: number,
  ceilingMs: number,
) {
  let timer: number | undefined;
  let delay = baseMs;
  let quiet = 0;
  let stopped = false;
  let busy = false;
  let pending: ReadOptions | undefined;
  let scheduleVersion = 0;

  function cancelTimer() {
    if (timer !== undefined) timers.clearTimeout(timer);
    timer = undefined;
  }

  function schedule() {
    cancelTimer();
    if (!stopped && !ended() && visible()) timer = timers.setTimeout(() => {
      timer = undefined;
      void run({ full: quiet % 10 === 9 });
    }, delay);
  }

  async function run(options: ReadOptions) {
    if (stopped || !visible() || (ended() && !options.full && !options.digest)) return;
    if (busy) {
      if (options.full || options.digest) pending = { ...pending, ...options };
      return;
    }
    cancelTimer();
    busy = true;
    const started = scheduleVersion;
    const result = await read(options);
    busy = false;
    if (stopped || !visible()) return;
    if (pending) {
      const queued = pending;
      pending = undefined;
      if (!ended() || queued.digest) {
        void run(queued);
        return;
      }
    }
    if (started === scheduleVersion && result.ok) {
      quiet = result.grew ? 0 : quiet + 1;
      delay = result.grew ? baseMs : Math.min(ceilingMs, delay * 2);
    }
    // When a post or a cadence change already scheduled a timer, leave its
    // deadline alone. An older response cannot put the caller back to sleep.
    if (timer === undefined) schedule();
  }

  function kick() {
    scheduleVersion += 1;
    delay = baseMs;
    quiet = 0;
    schedule();
  }

  return {
    request: (options: ReadOptions) => { void run(options); },
    kick,
    configure(nextBase: number, nextCeiling: number) {
      if (baseMs === nextBase && ceilingMs === nextCeiling) return;
      baseMs = nextBase;
      ceilingMs = nextCeiling;
      kick();
    },
    onVisibility() {
      cancelTimer();
      if (!visible()) { pending = undefined; return; }
      scheduleVersion += 1;
      delay = baseMs;
      quiet = 0;
      if (!ended()) void run({ full: true });
    },
    stop() {
      stopped = true;
      pending = undefined;
      cancelTimer();
    },
  };
}

interface ChatSession {
  code: string;
  poller: ReturnType<typeof createRoomChatPoller>;
  ended: boolean;
  sending: boolean;
  pendingMessages: Map<number, OfficeChatMessage>;
  messages: OfficeChatMessage[];
  quickMeeting: QuickMeeting | null;
}

export function useRoomChat(code: string | undefined, options: {
  active?: boolean;
  pollMs?: number;
  idleCeilingMs?: number;
} = {}): RoomChat {
  const active = options.active !== false && Boolean(code);
  const pollMs = options.pollMs ?? CHAT_POLL_MS;
  const ceilingMs = Math.max(pollMs, options.idleCeilingMs ?? 60_000);
  const [viewCode, setViewCode] = useState<string>();
  const [room, setRoom] = useState<OfficeChatRoom | null>(null);
  const [messages, setMessages] = useState<OfficeChatMessage[]>([]);
  const [digest, setDigest] = useState<OfficeRoomDigest | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [lastSeen, setLastSeen] = useState<number | null>(null);
  const [quickMeeting, setQuickMeeting] = useState<QuickMeeting | null>(null);
  const current = useRef<ChatSession | null>(null);
  const cadence = useRef({ pollMs, ceilingMs });

  useEffect(() => {
    cadence.current = { pollMs, ceilingMs };
    current.current?.poller.configure(pollMs, ceilingMs);
  }, [pollMs, ceilingMs]);

  useEffect(() => {
    setViewCode(active ? code : undefined);
    setRoom(null);
    setMessages([]);
    setDigest(null);
    setError(null);
    setSendError(null);
    setSending(false);
    setLoading(false);
    setLastSeen(null);
    setQuickMeeting(null);
    if (!active || !code) return;
    let cursor: number | undefined;
    const visible = () => document.visibilityState === 'visible';
    const pendingMessages = new Map<number, OfficeChatMessage>();
    const cadenceOptions = cadence.current;
    const session: ChatSession = {
      code, pendingMessages, messages: [], ended: false, sending: false, quickMeeting: null,
      poller: createRoomChatPoller(async request => {
        const since = cursor;
        if (since === undefined) setLoading(true);
        try {
          const qmActive = session.quickMeeting?.status === 'active';
          const payload = await roomChat(code, { ...(since === undefined ? {} : { since }), ...request, ...(qmActive ? { qm: true } : {}) });
          if (current.current !== session) return { ok: false, grew: false };
          if (payload.room) {
            session.ended = payload.room.status !== 'active';
            setRoom(payload.room);
          }
          const grew = since === undefined || payload.total > since;
          cursor = payload.total;
          session.messages = reconcileRoomMessages(session.messages, payload.messages, pendingMessages, payload.reset === true);
          setMessages(session.messages);
          if (payload.digest) setDigest(payload.digest);
          if (payload.quickMeeting !== undefined) {
            session.quickMeeting = payload.quickMeeting;
            setQuickMeeting(payload.quickMeeting);
            const activeNow = payload.quickMeeting?.status === 'active';
            const live = cadence.current;
            session.poller.configure(
              activeNow ? Math.min(live.pollMs, QUICK_MEETING_POLL_MS) : live.pollMs,
              activeNow ? Math.min(live.ceilingMs, QUICK_MEETING_CEILING_MS) : live.ceilingMs,
            );
          }
          setLastSeen(Date.now());
          setError(null);
          return { ok: true, grew };
        } catch (cause) {
          if (current.current === session) {
            if (cause instanceof OfficeApiError && cause.status === 404) {
              session.ended = true;
              setRoom(null);
            }
            setError(cause instanceof Error ? cause.message : String(cause));
          }
          return { ok: false, grew: false };
        } finally {
          if (current.current === session) setLoading(false);
        }
      }, visible, () => session.ended, window, cadenceOptions.pollMs, cadenceOptions.ceilingMs),
    };
    current.current = session;
    document.addEventListener('visibilitychange', session.poller.onVisibility);
    session.poller.request({ full: true });
    return () => {
      current.current = null;
      session.poller.stop();
      document.removeEventListener('visibilitychange', session.poller.onVisibility);
    };
  }, [active, code]);

  const refresh = useCallback(() => {
    const session = current.current;
    if (active && session && session.code === code) session.poller.request({ full: true });
  }, [active, code]);
  const loadDigest = useCallback(() => {
    const session = current.current;
    if (active && session?.code === code) session?.poller.request({ full: true, digest: true });
  }, [active, code]);
  const applyQuickMeeting = useCallback((meeting: QuickMeeting | null) => {
    const session = current.current;
    if (!active || !session || session.code !== code) return;
    session.quickMeeting = meeting;
    setQuickMeeting(meeting);
    const activeNow = meeting?.status === 'active';
    const live = cadence.current;
    session.poller.configure(
      activeNow ? Math.min(live.pollMs, QUICK_MEETING_POLL_MS) : live.pollMs,
      activeNow ? Math.min(live.ceilingMs, QUICK_MEETING_CEILING_MS) : live.ceilingMs,
    );
    session.poller.kick();
  }, [active, code]);

  const send = useCallback(async (text: string) => {
    const trimmed = text.trim();
    const session = current.current;
    if (!active || !code || !trimmed || session?.code !== code || session.ended || session.sending) return false;
    session.sending = true;
    setSending(true);
    setSendError(null);
    try {
      const result = await sayToRoom(code, trimmed);
      if (current.current !== session) return false;
      // The send response may include a count beyond unread messages. Only
      // reads move the cursor. The optimistic line is reconciled by message ID.
      if (!session.messages.some(message => message.id === result.message.id)) {
        session.pendingMessages.set(result.message.id, result.message);
        session.messages = appendMessages(session.messages, [result.message]);
        setMessages(session.messages);
      }
      if (result.quickMeeting) {
        session.quickMeeting = result.quickMeeting;
        setQuickMeeting(result.quickMeeting);
      }
      session.poller.kick();
      return true;
    } catch (cause) {
      if (current.current === session) setSendError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      session.sending = false;
      if (current.current === session) setSending(false);
    }
  }, [active, code]);

  // The tab or code can change one render before its effects reset state.
  // Never expose the previous room under the newly selected room's heading.
  if (!active || viewCode !== code) {
    return { room: null, messages: [], digest: null, loading: false, error: null, sending: false,
      sendError: null, lastSeen: null, send, refresh, loadDigest, quickMeeting: null, applyQuickMeeting };
  }
  return { room, messages, digest, loading, error, sending, sendError, lastSeen, send, refresh, loadDigest, quickMeeting, applyQuickMeeting };
}

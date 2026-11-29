import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OfficeChatMessage } from '@agent-room/shared';
import { createRoomChatPoller, reconcileRoomMessages } from './useRoomChat.js';

const timerApi = {
  setTimeout: (callback: () => void, delay?: number) => Number(globalThis.setTimeout(callback, delay)),
  clearTimeout: (timer?: number) => globalThis.clearTimeout(timer),
};
const quiet = { ok: true, grew: false };
const growth = { ok: true, grew: true };

afterEach(() => { vi.useRealTimers(); });

describe('room chat polling', () => {
  it('queues exactly one full read when visibility returns during an in-flight read', async () => {
    vi.useFakeTimers();
    let shown = false;
    let finish!: (value: typeof quiet) => void;
    const first = new Promise<typeof quiet>(resolve => { finish = resolve; });
    const read = vi.fn().mockReturnValueOnce(first).mockResolvedValue(quiet);
    const poller = createRoomChatPoller(read, () => shown, () => false, timerApi, 12_000, 60_000);

    poller.request({ full: true });
    expect(read).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    shown = true;
    poller.onVisibility();
    expect(read.mock.calls).toEqual([[{ full: true }]]);
    shown = false;
    poller.onVisibility();
    expect(vi.getTimerCount()).toBe(0);
    shown = true;
    poller.onVisibility();
    poller.onVisibility();
    expect(read).toHaveBeenCalledTimes(1);
    finish(quiet);
    await vi.advanceTimersByTimeAsync(0);
    expect(read.mock.calls).toEqual([[{ full: true }], [{ full: true }]]);
    poller.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('backs off from 12 to 60 seconds and schedules the tenth quiet poll as full', async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockResolvedValue(quiet);
    const poller = createRoomChatPoller(read, () => true, () => false, timerApi, 12_000, 60_000);
    poller.kick();
    const waits = [12, 24, 48, 60, 60, 60, 60, 60, 60, 60];
    for (const [index, seconds] of waits.entries()) {
      await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
      expect(read).toHaveBeenCalledTimes(index);
      await vi.advanceTimersByTimeAsync(1);
      expect(read.mock.calls[index]).toEqual([{ full: index === 9 }]);
    }
    read.mockResolvedValueOnce(growth);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(read).toHaveBeenCalledTimes(12);
    poller.stop();
  });

  it('keeps the send kick deadline when a quiet read finishes and stops after end', async () => {
    vi.useFakeTimers();
    let ended = false;
    let finish!: (value: typeof quiet) => void;
    const read = vi.fn()
      .mockReturnValueOnce(new Promise<typeof quiet>(resolve => { finish = resolve; }))
      .mockImplementationOnce(async () => { ended = true; return quiet; });
    const poller = createRoomChatPoller(read, () => true, () => ended, timerApi, 12_000, 60_000);
    poller.request({ full: true });
    poller.kick();
    finish(quiet);
    await vi.advanceTimersByTimeAsync(11_999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('reconciles messages 11 and 12 in server order even after own message 12 is shown optimistically', () => {
  const message = (id: number) => ({ id } as unknown as OfficeChatMessage);
  const own = message(12);
  const pending = new Map<number, OfficeChatMessage>([[own.id, own]]);
  const ordered = reconcileRoomMessages([message(10), own], [message(11), own], pending, false);
  expect(ordered.map(row => row.id)).toEqual([10, 11, 12]);
  expect(pending.size).toBe(0);
});

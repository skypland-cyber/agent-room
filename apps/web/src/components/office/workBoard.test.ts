// The board's four kinds and its fixed order, tested without a browser.
//
// These are the rules the panel must not quietly lose: an approval card never
// takes a row on the open list, a filter is applied before the twelve-row cut,
// and inside that cut the work that moves today comes first.
import { describe, expect, it } from 'vitest';
import type { OfficeTaskRef } from '@agent-room/shared';
import { WORK_PAGE_SIZE, boardWorkTasks, filterWorkTasks, sortWorkTasks, workKindCounts, workKindOf } from './workBoard.js';

const at = 1_800_000_000_000;

function task(id: string, state: string, title: string, extra: Partial<OfficeTaskRef> = {}): OfficeTaskRef {
  return { code: 'QWE-RTY-234', roomTopic: 'Board', id, title, state, updatedAt: at, ...extra };
}

describe('work kinds come from the title prefix', () => {
  it('reads the two meeting slots, the autonomy meeting and the standing duties', () => {
    expect(workKindOf('[11시 회의] 어제 숫자 정리')).toBe('meeting');
    expect(workKindOf('[16시 회의] 소싱 후보 검토')).toBe('meeting');
    expect(workKindOf('[자율 회의 · 4시] 광고 개선안')).toBe('meeting');
    expect(workKindOf('[정기임무 · 일일 점검] 대시보드')).toBe('routine');
    expect(workKindOf('[로드맵 T-71] 구매대행 자동화')).toBe('roadmap');
  });

  it('treats anything it does not recognise as ordinary work', () => {
    expect(workKindOf('상세페이지 9블록 카피 수정')).toBe('general');
    expect(workKindOf('[회의] 접두사가 다른 회의')).toBe('general');
    expect(workKindOf('   ')).toBe('general');
    // A prefix written after leading whitespace still counts.
    expect(workKindOf('  [정기임무] 점검')).toBe('routine');
  });

  it('counts the open cards per kind, without the approval cards', () => {
    const counts = workKindCounts([
      task('T-01', 'in_progress', '[11시 회의] 안건'),
      task('T-02', 'todo', '[정기임무] 점검'),
      task('T-03', 'todo', '[로드맵 T-71] 자동화'),
      task('T-04', 'todo', '보통 업무'),
      task('T-05', 'pending_approval', '승인 카드'),
    ]);
    expect(counts).toEqual({ meeting: 1, routine: 1, roadmap: 1, general: 1 });
  });
});

describe('the open list is filtered, sorted, then cut', () => {
  it('keeps pending_approval off the open list', () => {
    const open = filterWorkTasks([task('T-01', 'pending_approval', '[11시 회의] 안건'), task('T-02', 'todo', '보통 업무')], 'all');
    expect(open.map(row => row.id)).toEqual(['T-02']);
  });

  it('filters by kind before it cuts to the first screen', () => {
    // Twelve ordinary cards would fill the page and hide an older meeting card.
    const tasks = [
      ...Array.from({ length: WORK_PAGE_SIZE }, (_, i) => task(`R-${i}`, 'todo', `보통 업무 ${i}`, { updatedAt: at + 100 + i })),
      task('M-1', 'todo', '[11시 회의] 안건', { updatedAt: at }),
    ];
    const board = boardWorkTasks(tasks, 'meeting', false);
    expect(board.total).toBe(1);
    expect(board.visible.map(row => row.id)).toEqual(['M-1']);

    // The same board, unfiltered: the meeting card is past the cut.
    const unfiltered = boardWorkTasks(tasks, 'all', false);
    expect(unfiltered.visible).toHaveLength(WORK_PAGE_SIZE);
    expect(unfiltered.visible.map(row => row.id)).not.toContain('M-1');
    expect(unfiltered.total).toBe(WORK_PAGE_SIZE + 1);
  });

  it('puts work moving today first, then ordinary active work, then approval and roadmap todos', () => {
    const sorted = sortWorkTasks([
      task('T-01', 'todo', '[로드맵 T-71] 자동화'),
      task('T-02', 'todo', '보통 업무'),
      task('T-03', 'in_progress', '진행 중 업무'),
      task('T-04', 'awaiting_review', '검수 대기 업무'),
      task('T-05', 'todo', '[정기임무] 승인 필요한 점검', { requiresApproval: true }),
      task('T-06', 'blocked', '막힌 업무'),
    ]);
    expect(sorted.map(row => row.id)).toEqual(['T-03', 'T-04', 'T-02', 'T-06', 'T-01', 'T-05']);
  });

  it('orders inside a band by the last touch, and keeps server order on a tie', () => {
    const sorted = sortWorkTasks([
      task('A', 'in_progress', '먼저 온 카드', { updatedAt: at }),
      task('B', 'in_progress', '나중에 고친 카드', { updatedAt: at + 5 }),
      task('C', 'in_progress', '같은 시각 카드', { updatedAt: at }),
    ]);
    expect(sorted.map(row => row.id)).toEqual(['B', 'A', 'C']);
  });

  it('shows all of them when asked, and never mutates the list it was given', () => {
    const tasks = Array.from({ length: WORK_PAGE_SIZE + 3 }, (_, i) => task(`T-${i}`, 'todo', `업무 ${i}`));
    const board = boardWorkTasks(tasks, 'all', true);
    expect(board.visible).toHaveLength(WORK_PAGE_SIZE + 3);

    filterWorkTasks(tasks, 'meeting');
    expect(tasks.map(row => row.id)).toEqual(Array.from({ length: WORK_PAGE_SIZE + 3 }, (_, i) => `T-${i}`));
  });
});

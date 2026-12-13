// Server-render smoke tests for the office screens.
//
// Not a DOM test: it renders each panel with a representative payload and
// asserts the things a boss would look for are actually in the output. That is
// enough to catch the failure mode that matters here — a panel crashing on a
// missing field, which would leave the whole tab blank in production.
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OfficeAgentView, OfficeOverview } from '@agent-room/shared';
import { PixelOffice } from './pixel/PixelOffice.js';
import { ControlCenter } from './iso/ControlCenter.js';
import { DioramaView } from './iso/DioramaView.js';
import { OfficeDiorama } from './iso/OfficeDiorama.js';
import { TeamChat } from './TeamChat.js';
import { OfficeWorkshopRoutines } from './OfficeWorkshopRoutines.js';
import { OfficeAgentPanel } from './pixel/OfficeAgentPanel.js';
import { OfficeStaffPanel } from './OfficeStaffPanel.js';
import { OfficeProjectsPanel } from './OfficeProjectsPanel.js';
import { OfficeWorkPanel } from './OfficeWorkPanel.js';
import { OfficeAutomationPanel } from './OfficeAutomationPanel.js';
import { OfficeSettingsPanel } from './OfficeSettingsPanel.js';
import { OfficeArchivePanel } from './OfficeArchivePanel.js';
import { OfficeTodayCard, UsageGauge } from './OfficeTodayCard.js';
import { OfficeShortsStudio } from './OfficeShortsStudio.js';
import { OfficeDailyCheckPanel } from './OfficeDailyCheckPanel.js';
import { OfficeAgencyStudio, forwarderSeedFromOrder } from './OfficeAgencyStudio.js';
import { AgencyLiveDashboard } from './AgencyLiveDashboard.js';
import { AgencyCsTools } from './AgencyCsTools.js';
import { AgencyMarginCalculator } from './AgencyMarginCalculator.js';
import { AgencyDetailPageBuilder } from './AgencyDetailPageBuilder.js';
import { AgencyForwarderExport } from './AgencyForwarderExport.js';
import { AgencyFunnelBoard, ProductRow } from './AgencyFunnelBoard.js';
import { AdEfficiencyBoard } from './AdEfficiencyBoard.js';
import { KeywordLab } from './KeywordLab.js';
import {
  agencyAdDerived,
  agencyFunnelMetrics,
  demoAgencyAdCampaigns,
  demoAgencyFunnelProducts,
  demoAgencyOrders,
} from '@agent-room/shared';

const now = 1_800_000_000_000;

function agent(
  id: string,
  name: string,
  status: OfficeAgentView['presence']['status'],
  connectionMode?: OfficeAgentView['presence']['connectionMode'],
  sessions?: number,
): OfficeAgentView {
  return {
    id, name, role: `${name} role`, tags: ['copy'], dailyTaskLimit: 20, requiresApproval: false,
    paused: status === 'paused', enabled: true, createdAt: now, updatedAt: now, createdBy: 'owner',
    presence: {
      status, label: status, heartbeatAgeMs: 30_000,
      ...(connectionMode ? { connectionMode } : {}),
      ...(sessions !== undefined ? { sessions } : {}),
    },
    tasksToday: 2, remainingToday: 18,
  };
}

const agents = [
  agent('ag_1', 'Qwen', 'working', 'delegated'),
  agent('ag_2', 'Pixel', 'reviewing', 'external'),
  agent('ag_3', 'GPT', 'idle', 'external'),
  agent('ag_4', 'Gemini', 'paused'),
  agent('ag_5', 'Codex', 'offline'),
];

const taskRef = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
  code: 'QWE-RTY-234', roomTopic: 'Plaque quote', id, title: `${id} title`, state, updatedAt: now, ...extra,
});

const overview = {
  generatedAt: now,
  ownerName: 'owner',
  agents,
  projects: [{
    id: 'prj_1', name: 'Acme rebrand', description: 'Print work', status: 'active' as const,
    roomCodes: ['QWE-RTY-234'], agentIds: [], fileIds: [], taskRefs: [],
    memory: [{ id: 'mem_1', title: 'Tone', body: 'Polite', tags: ['tone'], pinned: true, createdAt: now, updatedAt: now, by: 'owner' }],
    guidelines: [{ id: 'gdl_1', title: 'Print', body: 'CMYK', updatedAt: now, by: 'owner' }],
    createdAt: now, updatedAt: now, createdBy: 'owner', openTasks: 1, memoryCount: 1, guidelineCount: 1,
  }],
  rooms: [
    {
      code: 'QWE-RTY-234', topic: 'Plaque quote', status: 'active', createdAt: now,
      expiresAt: now + 30 * 24 * 3_600_000, daysLeft: 30,
      participants: 3, agents: 2, openTasks: 2, doneTasks: 1, pendingApproval: 1,
    },
    {
      code: 'OLD-RM-999', topic: 'Old quote', status: 'active', createdAt: now - 28 * 24 * 3_600_000,
      expiresAt: now + 2 * 24 * 3_600_000, daysLeft: 2,
      participants: 2, agents: 1, openTasks: 0, doneTasks: 4, pendingApproval: 0,
    },
  ],
  openTasks: [taskRef('T-01', 'pending_approval', { requiresApproval: true }), taskRef('T-02', 'in_progress'), taskRef('T-03', 'rejected', { retryCount: 1 })],
  approvals: [taskRef('T-01', 'pending_approval', { requiresApproval: true, approvalNote: 'Net 30' })],
  qaQueue: [taskRef('T-04', 'awaiting_review', { qaStatus: 'pending' })],
  failedTasks: [taskRef('T-03', 'rejected')],
  usage: {
    day: '2026-11-26', requests: 400, writeRequests: 40, requestBudget: 10_000, requestLevel: 'ok' as const, percent: 4,
    agents: agents.map(row => ({ id: row.id, name: row.name, tasksToday: 2, limit: 20, level: 'ok' as const })),
    notes: ['Counts are this office API only.'],
  },
  settings: { dailyRequestBudget: 10_000, warnRatio: 0.8, defaultAgentDailyLimit: 20, offlineAfterMs: 600_000, autoRetryLimit: 2, autoHandoff: true, requireQa: false, autoCloseEmptyRoomMinutes: 10, loungeRoomCode: '' },
  integrations: { redis: true, storage: true, mcpGrants: 1, adminConfigured: true },
  counts: { agents: 5, onlineAgents: 3, projects: 1, openTasks: 3, pendingApproval: 1, archivedMeetings: 1, templates: 1 },
  archives: [{ id: 'arc_1', roomCode: 'QWE-RTY-234', topic: 'Plaque quote', archivedAt: now, summary: '12 messages' }],
  recentAudit: [{ id: 'aud_1', at: now, actor: { name: 'owner', kind: 'owner' as const }, action: 'login' }],
  warnings: ['1 task waiting for approval.'],
  todaySummary: { day: '2026-11-27', doneToday: 3, inProgress: 2, needsAttention: 1, expiringRooms: 1, roomsScanned: 2 },
} satisfies OfficeOverview;

describe('office screens render', () => {
  it('shows offline badges only for unambiguous active assignments', () => {
    const html = renderToStaticMarkup(
      <OfficeWorkPanel
        overview={{
          ...overview,
          agents: [...agents, agent('ag_6', 'Duplicate', 'offline'), agent('ag_7', 'Duplicate', 'idle')],
          openTasks: [
            taskRef('T-11', 'todo', { owner: 'Codex' }),
            taskRef('T-12', 'in_progress', { owner: 'GPT' }),
            taskRef('T-13', 'in_progress', { owner: 'Missing' }),
            taskRef('T-14', 'in_progress', { owner: 'Duplicate' }),
            taskRef('T-15', 'done', { owner: 'Codex' }),
            taskRef('T-16', 'awaiting_review', { owner: 'Codex', verifier: 'Codex' }),
            taskRef('T-17', 'awaiting_review', { verifier: 'GPT' }),
          ],
        }}
        onChanged={() => undefined}
      />,
    );
    const rows = html.match(/<li\b[^>]*>[\s\S]*?<\/li>/g) ?? [];
    expect(rows.filter(row => row.includes('담당자 오프라인'))).toHaveLength(1);
    expect(rows.find(row => row.includes('담당자 오프라인'))).toContain('T-11 title');
    expect(rows.filter(row => row.includes('검수자 오프라인'))).toHaveLength(1);
    expect(rows.find(row => row.includes('검수자 오프라인'))).toContain('T-16 title');
  });

  it('renders the virtual office in observation mode by default', () => {
    const html = renderToStaticMarkup(
      <ControlCenter
        overview={overview}
        onSelect={() => undefined}
        onAddStaff={() => undefined}
        onChanged={() => undefined}
        onOpenTab={() => undefined}
      />,
    );
    // Observation enlarges the floor inside the page, without the management panels.
    expect(html).toContain('<canvas');
    expect(html).toContain('가상 오피스 관찰');
    expect(html).toContain('AI 직원 5명');
    expect(html).toContain('h-[clamp(420px,78dvh,820px)]');
    expect(html).not.toContain('fixed inset-0 z-50 flex h-[100dvh]');
    // The game HUD: the camera, the minimap, the light, the way back to the menus.
    expect(html).toContain('확대');
    expect(html).toContain('축소');
    expect(html).toContain('미니맵');
    expect(html).toContain('관리 화면');
    expect(html).toContain('전체화면');
    // Real state and staged movement are counted and named apart.
    expect(html).toContain('LIVE');
    expect(html).toContain('연출');
    // The management lists are not in this view.
    expect(html).not.toContain('오늘의 업무');
    expect(html).not.toContain('AI 직원 상태');
    // The boss's own avatar is still walkable, pad and all.
    expect(html).toContain('대표 이동 패드');
    expect(html).toContain('위로 걷기');
  });

  it('renders the same floor beside the management panels when asked', () => {
    const html = renderToStaticMarkup(
      <ControlCenter
        overview={overview}
        onSelect={() => undefined}
        onAddStaff={() => undefined}
        onChanged={() => undefined}
        onOpenTab={() => undefined}
        initialMode="manage"
      />,
    );
    expect(html).toContain('<canvas');
    expect(html).toContain('AI 관제센터');
    expect(html).toContain('5명 근무'.slice(0, 3));
    // The HUD: today, alerts, staff with their limits, the rooms.
    expect(html).toContain('오늘의 업무');
    expect(html).toContain('승인 대기 1건');
    expect(html).toContain('Qwen');
    expect(html).toContain('오늘 2/20');
    // How each seat is being driven, in the legend and in the staff list.
    expect(html).toContain('외부 접속 — 직접 켠 AI 클라이언트');
    expect(html).toContain('망고 대행 — 망고가 대신 움직이는 좌석');
    expect(html).toContain('QWE-RTY-234');
    expect(html).toContain('D-2');
    // The boss's own avatar: a tag, the room it is standing in, and the pad that
    // walks it on a phone.
    expect(html).toContain('대표 · 대표실');
    expect(html).toContain('대표 이동 패드');
    expect(html).toContain('위로 걷기');
    expect(html).toContain('WASD');
    // No blank screen when there is nothing yet.
    const emptyHtml = renderToStaticMarkup(
      <ControlCenter
        overview={{ ...overview, agents: [], counts: { ...overview.counts, agents: 0, onlineAgents: 0 } }}
        onSelect={() => undefined}
        onAddStaff={() => undefined}
        onChanged={() => undefined}
        onOpenTab={() => undefined}
        initialMode="manage"
      />,
    );
    expect(emptyHtml).toContain('오피스가 비어 있습니다');
  });

  it('renders the pixel floor with a canvas and the live staff count', () => {
    const html = renderToStaticMarkup(
      <PixelOffice overview={overview} onSelect={() => undefined} onAddStaff={() => undefined} onChanged={() => undefined} />,
    );
    expect(html).toContain('<canvas');
    expect(html).toContain('사무실 평면도');
    expect(html).toContain('5명 근무');
    expect(html).toContain('1명 작업 중');
    expect(html).toContain('1명 오프라인');
    expect(html).toContain('전체화면');
  });

  it('shows the empty office instead of a blank canvas', () => {
    const html = renderToStaticMarkup(
      <PixelOffice overview={{ ...overview, agents: [] }} selectedId={undefined} onSelect={() => undefined} onAddStaff={() => undefined} onChanged={() => undefined} />,
    );
    expect(html).toContain('오피스가 비어 있습니다');
    expect(html).toContain('AI 직원 추가');
  });

  it('opens a character sheet with its work, limits and order form', () => {
    const html = renderToStaticMarkup(
      <OfficeAgentPanel agent={agents[0]!} overview={overview} onClose={() => undefined} onChanged={() => undefined} />,
    );
    expect(html).toContain('Qwen role');
    expect(html).toContain('오늘');
    expect(html).toContain('새 업무 지시');
    expect(html).toContain('업무 지시 보내기');
    expect(html).toContain('이 직원 일시정지');
  });

  it('renders the staff roster with limits and state', () => {
    const html = renderToStaticMarkup(<OfficeStaffPanel agents={agents} onChanged={() => undefined} />);
    expect(html).toContain('Qwen role');
    expect(html).toContain('오늘 2/20');
    // Who is driving each seat: 망고 holding Qwen's, an outside client on Pixel
    // and GPT. A seat with no mode (older heartbeat, or offline) gets neither.
    expect(html).toContain('망고 대행');
    expect(html).toContain('외부 접속');
    expect(html.match(/망고 대행/g)).toHaveLength(1);
    expect(html.match(/외부 접속/g)).toHaveLength(2);
  });

  it('counts two live sessions on one seat where the boss looks at the staff', () => {
    const roster = [...agents.slice(0, 4), agent('ag_6', 'Double', 'idle', 'external', 2)];
    const html = renderToStaticMarkup(<OfficeStaffPanel agents={roster} onChanged={() => undefined} />);
    // One badge, on the seat that has two — not on the four that have one.
    expect(html.match(/세션 2개/g)).toHaveLength(1);
    expect(html).toContain('같은 좌석에 세션이 2개 붙어 있습니다');
  });

  it('renders projects with memory and instructions', () => {
    const html = renderToStaticMarkup(<OfficeProjectsPanel projects={overview.projects} onChanged={() => undefined} />);
    expect(html).toContain('Acme rebrand');
    expect(html).toContain('장기 기억');
    expect(html).toContain('Polite');
    expect(html).toContain('업무 지침');
  });

  it('renders the approval queue and the work controls', () => {
    const html = renderToStaticMarkup(<OfficeWorkPanel overview={overview} onChanged={() => undefined} />);
    expect(html).toContain('승인 대기 (1)');
    expect(html).toContain('승인');
    expect(html).toContain('중단');
    expect(html).toContain('QA 대기 (1)');
    expect(html).toContain('QWE-RTY-234');
  });

  it('reads the board by kind: chips, a badge on every row, and the fixed order', () => {
    const tasks = [
      taskRef('T-20', 'todo', { title: '[로드맵 T-71] 구매대행 자동화', updatedAt: now + 5 }),
      taskRef('T-21', 'todo', { title: '상세페이지 카피 수정', updatedAt: now + 4 }),
      taskRef('T-22', 'in_progress', { title: '[11시 회의] 어제 숫자 정리', updatedAt: now + 1 }),
      taskRef('T-23', 'pending_approval', { title: '승인만 있는 업무', requiresApproval: true }),
      taskRef('T-24', 'todo', { title: '[정기임무] 일일 점검', requiresApproval: true }),
    ];
    const html = renderToStaticMarkup(
      <OfficeWorkPanel overview={{ ...overview, openTasks: tasks, approvals: [] }} onChanged={() => undefined} />,
    );
    // A card waiting for approval belongs to the approvals panel alone, so it
    // does not also spend a row on the open list.
    expect(html).not.toContain('승인만 있는 업무');
    // The five chips, the first one the reset.
    for (const label of ['전체', '회의', '정기임무', '로드맵', '일반']) expect(html).toContain(label);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('진행 중 업무 (4)');
    // What moves today first, then ordinary work, then approval and roadmap todos,
    // even though the roadmap card was touched most recently.
    const positions = ['[11시 회의] 어제 숫자 정리', '상세페이지 카피 수정', '[로드맵 T-71] 구매대행 자동화', '[정기임무] 일일 점검']
      .map(title => html.indexOf(title));
    expect(positions.every(index => index >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // Every row names its kind, so a card is read without opening it.
    const rows = html.match(/<li\b[^>]*>[\s\S]*?<\/li>/g) ?? [];
    expect(rows.find(row => row.includes('[11시 회의] 어제 숫자 정리'))).toContain('회의');
    expect(rows.find(row => row.includes('[로드맵 T-71] 구매대행 자동화'))).toContain('로드맵');
  });

  it('cuts the open list to twelve rows and says how many are hidden', () => {
    const tasks = Array.from({ length: 14 }, (_, i) => taskRef(`T-3${i < 10 ? `0${i}` : i}`, 'todo', { title: `업무 ${i}`, updatedAt: now - i }));
    const html = renderToStaticMarkup(
      <OfficeWorkPanel overview={{ ...overview, openTasks: tasks, approvals: [] }} onChanged={() => undefined} />,
    );
    expect(html).toContain('진행 중 업무 (14)');
    expect(html).toContain('전체 보기');
    expect(html).toContain('12/14건 표시');
    expect(html).toContain('업무 11');
    expect(html).not.toContain('업무 12');
    expect(html).not.toContain('업무 13');
  });

  it('queues the reviews with their evidence, and opens the shelf already filtered', () => {
    const reviewing = {
      ...overview,
      openTasks: [
        taskRef('T-05', 'awaiting_review', {
          verifier: '망고',
          review: { requestedAt: now - 3_600_000, attempt: 2, deliverableCount: 2, previousVerdict: '수치 표기 확인' },
        }),
        // A card whose board predates the review block must still render.
        taskRef('T-06', 'awaiting_review'),
      ],
    } as unknown as typeof overview;
    const html = renderToStaticMarkup(<OfficeWorkPanel overview={reviewing} onChanged={() => undefined} />);

    expect(html).toContain('검수 대기 · 2건');
    expect(html).toContain('망고');
    expect(html).toContain('제출 시도 2');
    expect(html).toContain('연결 산출물 2개');
    expect(html).toContain('이전 판정 · 수치 표기 확인');
    // One link to the room, with the file shelf already narrowed to this task.
    expect(html).toContain('href="/r/QWE-RTY-234?taskFiles=T-05"');
    // Nothing was submitted for the second card, so it says so instead of zeroes.
    expect(html).toContain('미배정');
  });

  it('shows what today did, and where the room clock stands', () => {
    const today = renderToStaticMarkup(<OfficeTodayCard overview={overview} onOpenWork={() => undefined} />);
    expect(today).toContain('오늘 (11월 27일)');
    expect(today).toContain('완료 3');
    expect(today).toContain('진행 2');
    expect(today).toContain('확인 필요 1');
    expect(today).toContain('만료 임박 1');
    expect(today).toContain('불러온 회의실 2곳');

    // The room row carries its own lifetime: a D-day badge and the controls that
    // otherwise live only in the API.
    const rooms = renderToStaticMarkup(<OfficeWorkPanel overview={overview} onChanged={() => undefined} />);
    expect(rooms).toContain('D-30');
    expect(rooms).toContain('D-2');
    expect(rooms).toContain('새 방');
    expect(rooms).toContain('종료');
    expect(rooms).toContain('삭제');
  });

  it('hides the summary when the boards were not walked, and shows the budget', () => {
    const { todaySummary: _omitted, ...withoutSummary } = overview;
    expect(renderToStaticMarkup(<OfficeTodayCard overview={withoutSummary} onOpenWork={() => undefined} />)).toBe('');
    expect(renderToStaticMarkup(<UsageGauge overview={overview} />)).toContain('한도 4%');
  });

  it('renders the template editor and the limits panel', () => {
    const automation = renderToStaticMarkup(
      <OfficeAutomationPanel
        templates={[{ id: 'tpl_1', name: 'Monthly report', description: '', topic: 'Monthly report', tasks: [{ title: 'Draft' }], createdAt: now, updatedAt: now, createdBy: 'owner' }]}
        onChanged={() => undefined}
      />,
    );
    expect(automation).toContain('Monthly report');
    expect(automation).toContain('실행');

    const limits = renderToStaticMarkup(<OfficeSettingsPanel overview={overview} onChanged={() => undefined} />);
    expect(limits).toContain('사용량과 한도');
    expect(limits).toContain('백업 내려받기');
    expect(limits).toContain('복구');
    // The restore is guarded: a preview first, and the snapshot it leaves behind.
    expect(limits).toContain('미리보기');
    expect(limits).toContain('자동 스냅샷');
    expect(limits).toContain('스냅샷');
  });

  it('offers a handoff on an expiring room and shows both ends of one', () => {
    const html = renderToStaticMarkup(<OfficeWorkPanel overview={overview} onChanged={() => undefined} />);
    // The D-2 room offers the handoff; the button is the only place it starts.
    expect(html).toContain('승계');
    expect(html).toContain('미완료 업무·프로젝트 기억·결과물 목록이 새 방으로 복사됩니다');

    const handed = {
      ...overview,
      rooms: [
        { ...overview.rooms[1]!, successorRoomCode: 'NEW-RM-234' },
        { ...overview.rooms[0]!, predecessorRoomCode: 'OLD-RM-999' },
      ],
    } as unknown as typeof overview;
    const after = renderToStaticMarkup(<OfficeWorkPanel overview={handed} onChanged={() => undefined} />);
    expect(after).toContain('승계 → NEW-RM-234');
    expect(after).toContain('OLD-RM-999 이어받음');
  });

  it('renders the permanent deliverables vault and the seat link state', () => {
    const archive = renderToStaticMarkup(<OfficeArchivePanel onChanged={() => undefined} />);
    expect(archive).toContain('결과물 보관함');
    expect(archive).toContain('회의록 보관함');
    expect(archive).toContain('작업 기록');

    const quiet = [{
      ...agents[0]!,
      presence: {
        ...agents[0]!.presence,
        link: { state: 'recovering' as const, label: 'No answer', lastHealthyAt: now - 5 * 60_000, downForMs: 5 * 60_000, reconnects: 2 },
      },
    }];
    const staff = renderToStaticMarkup(<OfficeStaffPanel agents={quiet} onChanged={() => undefined} />);
    expect(staff).toContain('연결 끊김 의심 · 업무 보류');
    expect(staff).toContain('복구 2회');
    expect(staff).toContain('마지막 정상 연결');
  });

  it('renders the 3D diorama as a list a keyboard and a phone can both use', () => {
    const html = renderToStaticMarkup(<OfficeDiorama agents={agents} generatedAt={now} />);
    // The drawn office is the stage, and every staff member is a tag on it.
    expect(html).toContain('office-diorama-bg.png');
    expect(html).toContain('office-diorama-bg.webp');
    expect(html).toContain('aspect-[3/2]');
    expect(html).toContain('작업 중 1'); // the live counter over the artwork
    expect(html).toContain('오프라인 1');
    // Every agent is a button that names itself and its state for a screen reader.
    expect(html).toContain('Qwen, 작업 중 — 상세 보기');
    expect(html).toContain('Codex, 오프라인 — 상세 보기');
    // The drawer is closed until a badge is pressed, so the page is not a dialog.
    expect(html).not.toContain('showModal');
    expect(html).toContain('<dialog');
  });

  it('draws the meeting state and the latest lines over the staff', () => {
    const html = renderToStaticMarkup(
      <OfficeDiorama
        agents={agents}
        generatedAt={now}
        speech={[
          { agentId: 'ag_1', kind: 'said', text: '빌드 통과했어요', at: now },
          { agentId: 'ag_2', kind: 'answering', text: '답변 중…', at: now },
        ]}
        meeting={{ label: '회의 중 · 1명', count: 1 }}
        onToggleChat={() => undefined}
        chatOpen={false}
      />,
    );
    // The glass room says the room is live, and the toggle names what it opens.
    expect(html).toContain('회의 중 · 1명');
    expect(html).toContain('border-dashed');
    expect(html).toContain('팀 채팅방');
    // What was said is over the staff, phrased for a screen reader too.
    expect(html).toContain('Qwen의 최근 발언: 빌드 통과했어요');
    expect(html).toContain('답변 중…');
  });

  it('renders the team chat with the room, the conversation and the composer', () => {
    const html = renderToStaticMarkup(
      <TeamChat
        chat={{
          room: { code: 'QWE-RTY-234', topic: 'Plaque quote', status: 'active', createdBy: 'owner', createdAt: now, replyMode: 'open', participants: [] },
          messages: [
            { id: 1, type: 'msg', name: 'Qwen', role: 'Copywriter', color: '#5B6AFF', initials: 'QW', client: 'cc', text: '[DECISION] 황동 도금으로 간다', time: now },
          ],
          digest: null,
          loading: false,
          error: null,
          lastSeen: null,
          sending: false,
          sendError: null,
          send: async () => true,
          refresh: () => undefined,
          loadDigest: () => undefined,
        }}
        rooms={[{ code: 'QWE-RTY-234', topic: 'Plaque quote', status: 'active', createdAt: now, expiresAt: now, daysLeft: 5, participants: 2, agents: 1, openTasks: 1, doneTasks: 0, pendingApproval: 0 }]}
        code="QWE-RTY-234"
        onCode={() => undefined}
        agents={agents}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('팀 채팅방');
    expect(html).toContain('회의록');
    expect(html).toContain('[DECISION] 황동 도금으로 간다');
    expect(html).toContain('팀에게 말하기');
    expect(html).toContain('보내기');
  });

  it('reads a closed room as read-only and does not pretend it is still loading', () => {
    const html = renderToStaticMarkup(
      <TeamChat
        chat={{
          room: { code: 'QWE-RTY-234', topic: 'Plaque quote', status: 'ended', createdBy: 'owner', createdAt: now, endedAt: now, replyMode: 'open', participants: [] },
          messages: [],
          digest: null,
          loading: false,
          error: null,
          lastSeen: null,
          sending: false,
          sendError: null,
          send: async () => true,
          refresh: () => undefined,
          loadDigest: () => undefined,
        }}
        rooms={[]}
        code="QWE-RTY-234"
        onCode={() => undefined}
        agents={agents}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('종료된 회의실입니다');
    expect(html).not.toContain('팀에게 말하기');
    expect(html).toContain('활성 회의실이 없습니다.');
  });

  it('renders the daily check tab with its three sections and no invented rows', () => {
    // The panel reads its own key in an effect, so the server render is the
    // loading state: the sections exist, and no routine is claimed to have run.
    const html = renderToStaticMarkup(<OfficeDailyCheckPanel overview={overview} />);
    expect(html).toContain('오늘의 일일 체크');
    expect(html).toContain('매일 자동 체크 루틴');
    expect(html).toContain('오피스 실시간 지표');
    expect(html).toContain('다가오는 마감');
    expect(html).toContain('일일 체크를 읽고 있습니다…');
    // The live half comes from the overview that is already loaded.
    expect(html).toContain('3/5');
    expect(html).not.toContain('루틴 완료');
  });

  it('renders the workshop routines before their status has arrived', () => {
    // The fetch runs in an effect, so the server render is the loading state:
    // no invented schedule and no zero counts.
    const html = renderToStaticMarkup(<OfficeWorkshopRoutines />);
    expect(html).toContain('정기 루틴');
    expect(html).toContain('반복 실행 일정과 최근 실행 결과를 확인합니다.');
    expect(html).toContain('정기 루틴을 불러오는 중…');
    expect(html).not.toContain('저장 완료');
  });
  it('renders the shorts studio before its queue has arrived', () => {
    // The list loads in an effect; the server render is the empty studio. What
    // matters is that the six roles, the link field and the start button are
    // there — a boss opening the tab must see how to begin, not a spinner.
    const html = renderToStaticMarkup(<OfficeShortsStudio agents={agents} />);
    expect(html).toContain('쇼핑 콘텐츠 제작팀');
    expect(html).toContain('쿠팡 상품 링크');
    expect(html).toContain('영상 제작 시작');
    expect(html).toContain('상품 정보 직접 입력');
    // Six role badges, each on an existing staff seat.
    for (const role of ['상품분석', '광고기획', '영상제작', '품질관리', 'SNS 운영', '성과분석']) {
      expect(html).toContain(role);
    }
    expect(html).toContain('제작 이력');
    expect(html).toContain('수익 관리');
  });
});


describe('purchasing agency studio', () => {
  it('opens on live operations with the three desk tools in reach', () => {
    const html = renderToStaticMarkup(<OfficeAgencyStudio />);
    expect(html).toContain('구매대행 스튜디오');
    expect(html).toContain('실시간 운영');
    expect(html).toContain('실시간 주문·정산');
    expect(html).toContain('CS·1688 도구');
    expect(html).toContain('마진 계산기');
    expect(html).toContain('9블록 상세페이지');
    expect(html).toContain('배대지 엑셀');
    expect(html).toContain('퍼널 진단');
    expect(html).toContain('키워드 분석');
  });

  it('shows the live dashboard shell with both data scopes before any order is loaded', () => {
    const html = renderToStaticMarkup(<AgencyLiveDashboard onOpenCs={() => undefined} onOpenForwarder={() => undefined} />);
    expect(html).toContain('실제 운영 데이터');
    expect(html).toContain('시뮬레이션(가상) 데이터');
    expect(html).toContain('가상 샘플 넣기');
    expect(html).toContain('미정산 결제액');
    expect(html).toContain('지연·이슈');
  });

  it('builds the three CS messages from the selected order, Chinese included', () => {
    const order = demoAgencyOrders(now)[0]!;
    const html = renderToStaticMarkup(<AgencyCsTools order={order} />);
    expect(html).toContain('CS·1688 원클릭 도구');
    expect(html).toContain('개인통관고유부호 안내 문구');
    expect(html).toContain('1688 판매자 중국어 문의');
    expect(html).toContain('단순변심 반품비·해외배송 지연 안내');
    expect(html).toContain(order.orderCode);
    expect(html).toContain('现在有现货吗');
    expect(html).toContain('包邮');
  });

  it('starts the forwarder sheet from an order without inventing the columns it lacks', () => {
    const order = demoAgencyOrders(now)[1]!;
    const seed = forwarderSeedFromOrder(order);
    expect(seed).toContain(order.orderCode);
    expect(seed).toContain(order.pccc);
    expect(seed).toContain('상품명');
    const html = renderToStaticMarkup(<AgencyForwarderExport initialSheet={seed} />);
    expect(html).toContain('대시보드에서 넘어온 주문입니다');
    expect(html).toContain(order.orderCode);
  });

  it('shows the nine blocks and the publishing state', () => {
    const html = renderToStaticMarkup(<AgencyDetailPageBuilder />);
    expect(html).toContain('9블록 카피');
    expect(html).toContain('법정 고지');
    expect(html).toContain('게시 불가');
    for (const title of ['한 줄 약속', '해외구매대행 안내', '관부가세 안내', '교환·반품 조건', 'FAQ']) {
      expect(html).toContain(title);
    }
  });

  it('explains the forwarder sheet before anything is pasted', () => {
    const html = renderToStaticMarkup(<AgencyForwarderExport />);
    expect(html).toContain('주문서 → 배대지 대량등록 변환기');
    expect(html).toContain('개인통관고유부호');
    expect(html).toContain('양식 v0 · 대조 필요');
    expect(html).toContain('CSV 내려받기');
  });

  it('opens the funnel board on the shop scope with the four verdict counters', () => {
    const html = renderToStaticMarkup(<AgencyFunnelBoard now={now} />);
    expect(html).toContain('상품별 2주 퍼널 진단');
    expect(html).toContain('실제 운영 데이터');
    expect(html).toContain('시뮬레이션(가상) 데이터');
    expect(html).toContain('2주 경과 진단 필요');
    expect(html).toContain('스케일업 후보');
    expect(html).toContain('폐기');
    expect(html).toContain('노출 100회 미만은 판정하지 않고');
  });

  it('shows a product with its numbers, live CTR/CVR, bottleneck and change history', () => {
    const products = demoAgencyFunnelProducts(now);
    const imageBroken = products[1]!;   // 2주 경과 · 클릭률 1.1%
    const reobserving = products[3]!;   // 변수 1개 수정 후 재관찰
    const imageHtml = renderToStaticMarkup(
      <ProductRow
        product={imageBroken}
        metrics={agencyFunnelMetrics(imageBroken, now)}
        now={now}
        busy={null}
        onPatch={() => undefined}
        onRecord={async () => true}
        onDelete={() => undefined}
      />,
    );
    expect(imageHtml).toContain(imageBroken.productName);
    expect(imageHtml).toContain('대표이미지 개선');
    expect(imageHtml).toContain('등록 16일');
    expect(imageHtml).toContain('1.11%');
    expect(imageHtml).toContain('540');

    const changeHtml = renderToStaticMarkup(
      <ProductRow
        product={reobserving}
        metrics={agencyFunnelMetrics(reobserving, now)}
        now={now}
        busy={null}
        onPatch={() => undefined}
        onRecord={async () => true}
        onDelete={() => undefined}
      />,
    );
    expect(changeHtml).toContain('변경 이력');
    expect(changeHtml).toContain('대표이미지를 흰 배경 단독컷으로 교체');
    expect(changeHtml).toContain('재관찰 3/7일');
  });

  it('shows the ad efficiency board with its three verdicts and break-even math', () => {
    const campaigns = demoAgencyAdCampaigns(now);
    const derived = agencyAdDerived(campaigns, now);
    const html = renderToStaticMarkup(
      <AdEfficiencyBoard
        rows={campaigns}
        summary={derived.summary.demo}
        metrics={derived.rows}
        scope="demo"
        demoCount={campaigns.length}
        loading={false}
        busy={null}
        onSeed={() => undefined}
        onImport={async () => true}
        onSave={async () => true}
        onDelete={() => undefined}
      />,
    );
    expect(html).toContain('광고비 효율 판정');
    expect(html).toContain('손익분기 ROAS');
    expect(html).toContain('순이익 (광고비 차감)');
    expect(html).toContain('충전거치대_핵심키워드');
    // 1,250,000 / 180,000 = 694.4% — the number the decision is read from.
    expect(html).toContain('694.4%');
    expect(html).toContain('유지/증액');
    expect(html).toContain('단가 하향/관찰');
    expect(html).toContain('OFF 권장');
    expect(html).toContain('네이버 검색광고 보고서 CSV');
    expect(html).toContain('가상 데이터만 보고 있습니다');
  });

  it('renders the ad board empty state without breaking before any data', () => {
    const html = renderToStaticMarkup(
      <AdEfficiencyBoard
        rows={[]}
        summary={null}
        metrics={undefined}
        scope="real"
        demoCount={0}
        loading={false}
        busy={null}
        onSeed={() => undefined}
        onImport={async () => true}
        onSave={async () => true}
        onDelete={() => undefined}
      />,
    );
    expect(html).toContain('아직 광고비 기록이 없습니다');
    expect(html).toContain('가상 샘플 넣기');
  });

  it('builds the keyword tab from one main keyword: combos, names, warnings, index', () => {
    const html = renderToStaticMarkup(
      <KeywordLab
        initial={{
          main: '작업장갑',
          targets: '공사현장, 사무실',
          feature: '10켤레',
          benefit: '가성비',
          productCount: '4800',
          monthlySearches: '12000',
          sample: true,
        }}
      />,
    );
    expect(html).toContain('검색키워드 분석');
    expect(html).toContain('세부·니치 키워드 조합');
    expect(html).toContain('공사현장 작업장갑');
    expect(html).toContain('스마트스토어 상품명 3안');
    expect(html).toContain('공사현장 작업장갑 10켤레');
    expect(html).toContain('/50자');
    // 4,800 ÷ 12,000 = 0.4 → 황금
    expect(html).toContain('0.4');
    expect(html).toContain('황금');
    expect(html).toContain('무료 API 키 없음 — 수동 입력 모드');
    expect(html).toContain('가상 샘플');
  });

  it('warns on a forbidden brand before anything is registered', () => {
    const html = renderToStaticMarkup(
      <KeywordLab initial={{ main: '나이키 정품 운동화', targets: '사무실', feature: '', benefit: '' }} />,
    );
    expect(html).toContain('사용 금지');
    expect(html).toContain('나이키');
    expect(html).toContain('타사 상표');
    expect(html).toContain('타사 브랜드');
  });

  it('renders the calculator result for the default candidate', () => {
    const html = renderToStaticMarkup(<AgencyMarginCalculator />);
    expect(html).toContain('순마진');
    expect(html).toContain('손익분기');
    expect(html).toContain('권장가');
    expect(html).toContain('면세');
  });
});

describe('AI lounge', () => {
  it('renders the same chat panel without a second diorama when no lounge is configured', () => {
    const html = renderToStaticMarkup(<DioramaView overview={overview} agents={agents} now={now}
      lounge onLoungeSettings={() => undefined} />);
    expect(html).toContain('<select');
    expect(html).toContain('disabled');
    expect(html).toContain('maxLength="4000"');
  });
});

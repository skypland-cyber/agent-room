// 쇼핑 콘텐츠 제작팀 — the studio tab.
//
// The screen has one job: take a Coupang link (or the four facts behind it) and
// show the whole production — who is working, how far it got, the finished MP4,
// the copy that goes with it, and what it earned. Rendering happens in the local
// worker (Vercel's free functions cannot run FFmpeg), so the card that says
// "대기열" also says exactly which command starts it, rather than leaving the
// boss with a spinner and no next step.
//
// Everything a viewer sees here is server-computed: the script, the captions,
// the SNS copy and the QA verdict all come from the job document, so this file
// never re-implements a rule that api/_shorts.ts would then disagree with.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { OfficeAgent, ShortsJob, ShortsRoleId, ShortsSummary } from '@agent-room/shared';
import { SHORTS_ROLES, shortsMetrics, shortsProgress } from '@agent-room/shared';
import {
  Badge, Button, Card, Empty, ErrorNote, Field, Input, SectionTitle, TextArea, formatDate, useOfficeAction, useVisibleInterval,
} from './ui.js';
import {
  shortsApprove, shortsCreate, shortsDelete, shortsGet, shortsList, shortsPreview, shortsPublish,
  shortsSaveStats, shortsUpdate, type ShortsJobPayload, type ShortsPreviewPayload,
} from '../../lib/officeApi.js';
import { errorText } from '../../i18n/errors.js';
import { useI18n } from '../../i18n/index.js';

const ACTIVE: ShortsJob['status'][] = ['queued', 'rendering'];

interface ManualForm {
  name: string;
  price: string;
  originalPrice: string;
  features: string;
  imageUrls: string;
  notes: string;
}

const EMPTY_FORM: ManualForm = { name: '', price: '', originalPrice: '', features: '', imageUrls: '', notes: '' };

const STATUS_TONE: Record<ShortsJob['status'], 'neutral' | 'info' | 'good' | 'warn' | 'bad'> = {
  queued: 'neutral', rendering: 'info', ready: 'good', approved: 'good', published: 'info', failed: 'bad',
};

const ROLE_STATE_TONE: Record<string, 'neutral' | 'info' | 'good' | 'bad' | 'warn'> = {
  waiting: 'neutral', running: 'info', done: 'good', error: 'bad', skipped: 'warn',
};

export function OfficeShortsStudio({ agents, onChanged }: { agents: OfficeAgent[]; onChanged?: () => void }) {
  const { t } = useI18n();
  const [jobs, setJobs] = useState<ShortsSummary[] | null>(null);
  const [team, setTeam] = useState<Record<string, string>>({});
  const [today, setToday] = useState(0);
  const [dailyLimit, setDailyLimit] = useState(5);
  const [workerConfigured, setWorkerConfigured] = useState(false);
  const [selected, setSelected] = useState<ShortsJobPayload | null>(null);
  const [url, setUrl] = useState('');
  const [affiliateLink, setAffiliateLink] = useState('');
  const [preview, setPreview] = useState<ShortsPreviewPayload | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<ManualForm>(EMPTY_FORM);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const action = useOfficeAction();
  const seq = useRef(0);

  const loadList = useCallback(async () => {
    const payload = await shortsList();
    setJobs(payload.jobs);
    setTeam(payload.team);
    setToday(payload.today);
    setDailyLimit(payload.dailyLimit);
    setWorkerConfigured(payload.workerConfigured);
    return payload;
  }, []);

  const loadJob = useCallback(async (id: string) => {
    const stamp = ++seq.current;
    const payload = await shortsGet(id);
    if (stamp === seq.current) setSelected(payload);
    return payload;
  }, []);

  useEffect(() => {
    void loadList()
      .then(payload => {
        const first = payload.jobs[0];
        if (first) return loadJob(first.id);
        return undefined;
      })


      .catch(setLoadError);
  }, [loadJob, loadList]);

  // A job in flight is the only thing worth polling for; ten seconds keeps the
  // screen honest without spending the day's Redis commands on a finished list.
  const active = Boolean(jobs?.some(job => ACTIVE.includes(job.status)));
  useVisibleInterval(() => {
    void loadList().then(payload => {
      if (!selected) return undefined;
      const current = payload.jobs.find(job => job.id === selected.job.id);
      if (!current) return undefined;
      if (selected.job.status !== current.status || ACTIVE.includes(current.status)) return loadJob(current.id);
      return undefined;
    }).catch(() => { /* a failed poll keeps the last picture */ });
  }, 10_000, active);

  const agentName = useCallback((id?: string) => {
    if (!id) return t('shorts.team.unassigned');
    return agents.find(agent => agent.id === id)?.name ?? t('shorts.team.unassigned');
  }, [agents, t]);

  const refreshAll = useCallback(async (id?: string) => {
    await loadList();
    if (id) await loadJob(id);
    await onChanged?.();
  }, [loadJob, loadList, onChanged]);

  const readLink = () => {
    void action.run('preview', async () => {
      const result = await shortsPreview(url.trim());
      setPreview(result);
      if (result.ok && result.product) {
        setForm({
          name: result.product.name,
          price: result.product.price ? String(result.product.price) : '',
          originalPrice: '',
          features: result.product.features.join('\n'),
          imageUrls: result.product.imageUrls.join('\n'),
          notes: '',
        });
        setShowForm(true);
      } else {
        // The refusal is the normal path for Coupang: carry the boss straight to
        // the form with the link still attached instead of stopping at an error.
        setShowForm(true);
      }
    });
  };

  const start = () => {
    void action.run('create', async () => {
      const manual = showForm && form.name.trim()
        ? {
          name: form.name, price: form.price, originalPrice: form.originalPrice,
          features: form.features, imageUrls: form.imageUrls, notes: form.notes,
          url: url.trim(),
        }
        : undefined;
      const payload = await shortsCreate({
        ...(url.trim() ? { url: url.trim() } : {}),
        ...(manual ? { manual } : {}),
        ...(affiliateLink.trim() ? { affiliateLink: affiliateLink.trim() } : {}),
      });
      setSelected(payload);
      setPreview(null);
      setShowForm(false);
      setForm(EMPTY_FORM);
      await refreshAll(payload.job.id);
    });
  };

  const summaryOf = selected ? jobs?.find(job => job.id === selected.job.id) : undefined;
  const totals = useMemo(() => {
    const rows = jobs ?? [];
    return rows.reduce(
      (sum, job) => ({
        views: sum.views + job.stats.views,
        clicks: sum.clicks + job.stats.clicks,
        orders: sum.orders + job.stats.orders,
        revenue: sum.revenue + job.stats.revenue,
      }),
      { views: 0, clicks: 0, orders: 0, revenue: 0 },
    );
  }, [jobs]);

  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied(current => (current === key ? null : current)), 2000);
    } catch {
      setCopied(null);
    }
  };

  return (
    <div className="grid gap-4">
      <ErrorNote error={loadError ? errorText(loadError) : action.error} />

      <Card>
        <SectionTitle
          title={t('shorts.title')}
          hint={t('shorts.hint', { count: dailyLimit })}
          action={(
            <div className="flex shrink-0 items-center gap-1.5">
              <Badge tone={today >= dailyLimit ? 'warn' : 'neutral'}>{t('shorts.today', { used: today, limit: dailyLimit })}</Badge>
              <Badge tone={workerConfigured ? 'good' : 'warn'}>{workerConfigured ? t('shorts.worker.on') : t('shorts.worker.off')}</Badge>
            </div>
          )}
        />

        <div className="grid gap-3">
          <Field label={t('shorts.input.label')}>
            <div className="flex gap-2">
              <Input
                value={url}
                onChange={event => setUrl(event.target.value)}
                placeholder={t('shorts.input.placeholder')}
                inputMode="url"
                autoCapitalize="off"
              />
              <Button variant="ghost" className="shrink-0 whitespace-nowrap" onClick={readLink}
                disabled={!url.trim() || action.busy === 'preview'}>
                {action.busy === 'preview' ? t('shorts.input.previewing') : t('shorts.input.preview')}
              </Button>
            </div>
          </Field>

          {preview && !preview.ok ? (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-900">
              {preview.message}
            </p>
          ) : null}
          {preview?.ok && preview.product ? (
            <p className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-[11px] text-emerald-800">
              {preview.product.name}{preview.product.price ? ` · ${preview.product.price.toLocaleString('ko-KR')}원` : ''}
            </p>
          ) : null}

          <Field label={t('shorts.input.affiliate')}>
            <Input value={affiliateLink} onChange={event => setAffiliateLink(event.target.value)}
              placeholder="https://link.coupang.com/a/…" inputMode="url" autoCapitalize="off" />
          </Field>

          {!showForm ? (
            <button type="button" onClick={() => setShowForm(true)}
              className="justify-self-start text-[11px] font-semibold text-accent-deep underline-offset-2 hover:underline">
              {t('shorts.manual.title')}
            </button>
          ) : (
            <div className="grid gap-3 rounded-xl border border-border-faint bg-surface-soft p-3">
              <div>
                <p className="text-xs font-semibold text-ink">{t('shorts.manual.title')}</p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">{t('shorts.manual.hint')}</p>
              </div>
              <Field label={t('shorts.manual.name')}>
                <Input value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} maxLength={80} />
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={t('shorts.manual.price')}>
                  <Input value={form.price} onChange={event => setForm({ ...form, price: event.target.value })} inputMode="numeric" />
                </Field>
                <Field label={t('shorts.manual.originalPrice')}>
                  <Input value={form.originalPrice} onChange={event => setForm({ ...form, originalPrice: event.target.value })} inputMode="numeric" />
                </Field>
              </div>
              <Field label={t('shorts.manual.features')}>
                <TextArea value={form.features} onChange={event => setForm({ ...form, features: event.target.value })}
                  placeholder={'6겹 흡수 구조\n미끄럼 방지 바닥\n100매 대용량'} />
              </Field>
              <Field label={t('shorts.manual.images')}>
                <TextArea value={form.imageUrls} onChange={event => setForm({ ...form, imageUrls: event.target.value })}
                  placeholder="https://…/product.jpg" className="!min-h-[60px]" />
              </Field>
              <Field label={t('shorts.manual.notes')}>
                <Input value={form.notes} onChange={event => setForm({ ...form, notes: event.target.value })} maxLength={200} />
              </Field>
            </div>
          )}

          <div className="flex gap-2">
            <Button onClick={start} disabled={action.busy === 'create' || today >= dailyLimit}>
              {action.busy === 'create' ? t('shorts.input.starting') : t('shorts.input.start')}
            </Button>
          </div>
        </div>
      </Card>

      <Card>
        <SectionTitle title={t('shorts.team.title')} hint={t('shorts.team.hint')} />
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {SHORTS_ROLES.map(role => {
            const task = selected?.job.roles[role.id as ShortsRoleId];
            const state = task?.state ?? 'waiting';
            const mapped = task?.agentId ?? team[role.id];
            return (
              <div key={role.id} className="rounded-xl border border-border-faint bg-white px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-semibold text-ink">{agentName(mapped)}</span>
                  <Badge tone={ROLE_STATE_TONE[state] ?? 'neutral'}>{t(`shorts.role.${state}`)}</Badge>
                </div>
                <p className="mt-1 text-[11px] font-semibold text-accent-deep">{role.label}</p>
                <p className="text-[11px] leading-relaxed text-ink-faint">{task?.note ?? role.brief}</p>
              </div>
            );
          })}
        </div>
      </Card>

      {selected ? (
        <JobCard
          payload={selected}
          agentName={agentName}
          copied={copied}
          onCopy={copy}
          busy={action.busy}
          run={action.run}
          onRefresh={() => refreshAll(selected.job.id)}
          workerConfigured={workerConfigured}
        />
      ) : (
        <Card><Empty>{t('shorts.job.none')}</Empty></Card>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <SectionTitle title={t('shorts.history.title')} hint={t('shorts.history.hint')} action={<Badge tone="info">{jobs?.length ?? 0}</Badge>} />
          {!jobs ? <Empty>{t('office.loading.office')}</Empty> : jobs.length === 0 ? <Empty>{t('shorts.history.empty')}</Empty> : (
            <ul className="grid gap-1.5">
              {jobs.map(job => (
                <li key={job.id}>
                  <button type="button" onClick={() => void loadJob(job.id).catch(setLoadError)}
                    className={`w-full rounded-lg border px-3 py-2 text-left transition ${summaryOf?.id === job.id ? 'border-accent bg-accent-tint/40' : 'border-border-faint bg-white hover:border-border'}`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-ink">{job.name}</span>
                      <Badge tone={STATUS_TONE[job.status]}>{t(`shorts.job.status.${job.status}`)}</Badge>
                    </div>
                    <p className="mt-0.5 text-[10px] text-ink-faint">
                      {formatDate(job.createdAt)}
                      {job.durationSec ? ` · ${t('shorts.duration', { seconds: job.durationSec.toFixed(1) })}` : ''}
                      {job.price ? ` · ${job.price.toLocaleString('ko-KR')}원` : ''}
                      {' · '}{t('shorts.job.progress', { percent: job.progress })}
                    </p>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <SectionTitle title={t('shorts.stats.title')} action={<Badge tone="good">{totals.revenue.toLocaleString('ko-KR')}원</Badge>} />
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <StatCell label={t('shorts.stats.views')} value={totals.views.toLocaleString('ko-KR')} />
            <StatCell label={t('shorts.stats.clicks')} value={totals.clicks.toLocaleString('ko-KR')} />
            <StatCell label={t('shorts.stats.orders')} value={totals.orders.toLocaleString('ko-KR')} />
            <StatCell label={t('shorts.stats.revenue')} value={totals.revenue.toLocaleString('ko-KR')} />
          </div>
          <div className="mt-2 grid grid-cols-3 gap-2">
            <StatCell label={t('shorts.stats.ctr')} value={`${shortsMetrics(totals).ctr}%`} />
            <StatCell label={t('shorts.stats.conversion')} value={`${shortsMetrics(totals).conversion}%`} />
            <StatCell label={t('shorts.stats.rpm')} value={`${shortsMetrics(totals).rpm.toLocaleString('ko-KR')}원`} />
          </div>
          {selected ? (
            <StatsEditor
              key={selected.job.id}
              name={selected.job.product.name}
              values={selected.job.stats}
              busy={action.busy === 'stats'}
              onSave={stats => {
                void action.run('stats', async () => {
                  const payload = await shortsSaveStats(selected.job.id, stats);
                  setSelected(payload);
                  await refreshAll(payload.job.id);
                });
              }}
            />
          ) : null}
        </Card>
      </div>
    </div>
  );
}

function StatCell({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-surface-sunken px-2.5 py-2">
      <p className="text-[10px] font-semibold uppercase tracking-wide text-ink-faint">{label}</p>
      <p className="mt-0.5 text-sm font-semibold text-ink">{value}</p>
    </div>
  );
}

function JobCard({
  payload, agentName, copied, onCopy, busy, run, onRefresh, workerConfigured,
}: {
  payload: ShortsJobPayload;
  agentName: (id?: string) => string;
  copied: string | null;
  onCopy: (key: string, text: string) => void;
  busy: string | null;
  run: ReturnType<typeof useOfficeAction>['run'];
  onRefresh: () => Promise<void>;
  workerConfigured: boolean;
}) {
  const { t } = useI18n();
  const job = payload.job;
  const [lines, setLines] = useState(job.script.lines.map(line => line.text));
  const [affiliate, setAffiliate] = useState(job.affiliateLink ?? '');
  const [dirty, setDirty] = useState(false);
  const jobIdRef = useRef(job.id);
  useEffect(() => {
    // A poll must not wipe a half-typed edit: only re-seed the fields when the
    // job changed underneath an untouched form.
    setLines(previous => (job.id === jobIdRef.current && dirty ? previous : job.script.lines.map(line => line.text)));
    setAffiliate(previous => (job.id === jobIdRef.current && dirty ? previous : job.affiliateLink ?? ''));
    if (job.id !== jobIdRef.current || !dirty) setDirty(false);
    jobIdRef.current = job.id;
  }, [job.id, job.updatedAt, dirty]);

  const failCount = job.qa.checks.filter(check => check.status === 'fail').length;
  const warnCount = job.qa.checks.filter(check => check.status === 'warn').length;
  // One number, computed in @agent-room/shared: the history row and this card
  // must never disagree about how far a job got.
  const progress = shortsProgress(job);

  const save = () => {
    void run('save', async () => {
      await shortsUpdate(job.id, {
        lines: job.script.lines.map((line, index) => ({ role: line.role, text: lines[index] ?? line.text })),
        affiliateLink: affiliate.trim(),
      });
      await onRefresh();
    });
  };

  return (
    <Card>
      <SectionTitle
        title={job.product.name}
        hint={`${formatDate(job.createdAt)} · ${t('shorts.job.progress', { percent: progress })}`}
        action={<Badge tone={STATUS_TONE[job.status]}>{t(`shorts.job.status.${job.status}`)}</Badge>}
      />

      <div className="mb-4 grid gap-2">
        <div className="h-2 overflow-hidden rounded-full bg-surface-sunken">
          <div className={`h-full rounded-full transition-all ${job.status === 'failed' ? 'bg-rose-400' : 'bg-accent'}`} style={{ width: `${progress}%` }} />
        </div>
        <div className="flex flex-wrap gap-1.5">
          {SHORTS_ROLES.map(role => (
            <span key={role.id} className="inline-flex items-center gap-1 rounded-full bg-surface-sunken px-2 py-0.5 text-[10px] text-ink-muted">
              {role.label}
              <span className={job.roles[role.id as ShortsRoleId]?.state === 'done' ? 'font-semibold text-emerald-700' : job.roles[role.id as ShortsRoleId]?.state === 'running' ? 'font-semibold text-accent-deep' : 'text-ink-faint'}>
                {agentName(job.roles[role.id as ShortsRoleId]?.agentId)}
              </span>
            </span>
          ))}
        </div>
        {job.status === 'failed' && job.error ? (
          <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-700">{t('shorts.job.failed', { reason: job.error })}</p>
        ) : null}
        {ACTIVE.includes(job.status) ? (
          <p className="rounded-lg border border-border-faint bg-surface-soft px-3 py-2 text-[11px] leading-relaxed text-ink-soft">{t('shorts.job.waitingWorker')}</p>
        ) : null}
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(240px,320px)_1fr]">
        <div className="grid gap-2">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-soft">{t('shorts.job.preview')}</p>
          {payload.videoUrl ? (
            <video
              key={payload.videoUrl}
              src={payload.videoUrl}
              poster={payload.posterUrl ?? undefined}
              controls
              playsInline
              preload="metadata"
              className="w-full rounded-xl border border-border bg-black"
              style={{ aspectRatio: '9 / 16', maxHeight: 480 }}
            />
          ) : (
            <div className="grid place-items-center rounded-xl border border-dashed border-border bg-surface-soft px-3 text-center text-[11px] leading-relaxed text-ink-soft" style={{ aspectRatio: '9 / 16', maxHeight: 480 }}>
              {t('shorts.noPreview')}
            </div>
          )}
          <div className="flex flex-wrap gap-1.5">
            {payload.downloadUrl ? (
              <a href={payload.downloadUrl} className="inline-flex items-center gap-1.5 rounded-lg border border-ink bg-ink px-3 py-2 text-xs font-semibold text-white transition hover:bg-ink/90">
                {t('shorts.job.download')}
              </a>
            ) : null}
            <Button variant="ghost" onClick={() => onCopy('caption', job.sns.description)}>
              {copied === 'caption' ? t('shorts.job.copied') : t('shorts.job.copyCaption')}
            </Button>
            <Button variant="ghost" disabled={!job.affiliateLink}
              onClick={() => onCopy('link', job.affiliateLink ?? '')}>
              {copied === 'link' ? t('shorts.job.copied') : t('shorts.job.copyLink')}
            </Button>
          </div>
          {job.video ? (
            <p className="text-[10px] text-ink-faint">
              MP4 · {job.video.width}×{job.video.height} · {t('shorts.duration', { seconds: job.video.durationSec.toFixed(1) })}
              {' · '}{(job.video.size / (1024 * 1024)).toFixed(1)}MB
            </p>
          ) : null}
        </div>

        <div className="grid gap-3">
          <div>
            <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-soft">{t('shorts.job.script')}</p>
            <p className="mb-2 text-[11px] text-ink-faint">{t('shorts.job.scriptHint')} · {t('shorts.duration', { seconds: job.script.totalSeconds.toFixed(1) })}</p>
            <div className="grid gap-1.5">
              {job.script.lines.map((line, index) => (
                <div key={`${job.id}-${index}`} className="flex items-start gap-2">
                  <span className="mt-2 w-12 shrink-0 text-[10px] font-semibold uppercase text-ink-faint">{line.role}</span>
                  <Input
                    value={lines[index] ?? ''}
                    onChange={event => {
                      const next = [...lines];
                      next[index] = event.target.value;
                      setLines(next);
                      setDirty(true);
                    }}
                    maxLength={160}
                  />
                </div>
              ))}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <Button variant="ghost" onClick={save} disabled={!dirty || busy === 'save'}>{t('shorts.job.scriptSave')}</Button>
              <Input
                value={affiliate}
                onChange={event => { setAffiliate(event.target.value); setDirty(true); }}
                placeholder={t('shorts.job.affiliatePlaceholder')}
                className="!w-64"
                inputMode="url"
                autoCapitalize="off"
              />
            </div>
            {!job.affiliateLink ? <p className="mt-1 text-[10px] text-amber-700">{t('shorts.job.affiliateMissing')}</p> : null}
          </div>

          <div className="rounded-lg border border-border-faint bg-surface-soft px-3 py-2">
            <p className="text-[11px] font-semibold text-ink-soft">{t('shorts.job.disclosure')}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-muted">{job.script.disclosure}</p>
          </div>

          <div>
            <div className="mb-1 flex items-center gap-1.5">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-soft">{t('shorts.job.qa')}</p>
              {failCount > 0 ? <Badge tone="bad">{t('shorts.qa.fail', { count: failCount })}</Badge> : warnCount > 0 ? (
                <Badge tone="warn">{t('shorts.qa.warn', { count: warnCount })}</Badge>
              ) : <Badge tone="good">{t('shorts.qa.pass')}</Badge>}
            </div>
            <ul className="grid gap-1">
              {job.qa.checks.map(check => (
                <li key={check.id} className="flex gap-2 text-[11px] leading-relaxed">
                  <span className={check.status === 'pass' ? 'text-emerald-600' : check.status === 'warn' ? 'text-amber-600' : 'text-rose-600'}>
                    {check.status === 'pass' ? '✓' : check.status === 'warn' ? '!' : '✕'}
                  </span>
                  <span className="text-ink-soft"><b className="font-semibold text-ink">{check.label}</b> — {check.detail}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="flex flex-wrap gap-1.5">
            <Button
              onClick={() => { void run('approve', async () => { await shortsApprove(job.id); await onRefresh(); }); }}
              disabled={job.qa.verdict === 'fail' || job.status === 'approved' || job.status === 'published' || busy === 'approve'}
            >
              {job.status === 'approved' || job.status === 'published' ? t('shorts.job.approved') : t('shorts.job.approve')}
            </Button>
            <Button variant="ghost"
              onClick={() => { void run('publish', async () => { await shortsPublish(job.id); await onRefresh(); }); }}
              disabled={job.status !== 'approved' || busy === 'publish'}>
              {job.status === 'published' ? t('shorts.job.published') : t('shorts.job.publish')}
            </Button>
            <Button variant="danger"
              onClick={() => {
                if (!window.confirm(t('shorts.job.deleteConfirm'))) return;
                void run('delete', async () => { await shortsDelete(job.id); await onRefresh(); });
              }}
              disabled={busy === 'delete'}>
              {t('shorts.job.delete')}
            </Button>
          </div>
        </div>
      </div>

      {ACTIVE.includes(job.status) ? (
        // The job is waiting on a PC, not on the server: say which command, on
        // every waiting card, whether or not the token is configured.
        <div className={`mt-4 rounded-xl border px-3 py-2 text-[11px] leading-relaxed ${workerConfigured ? 'border-border-faint bg-surface-soft text-ink-muted' : 'border-amber-200 bg-amber-50 text-amber-900'}`}>
          <p className="font-semibold">{t('shorts.worker.title')}</p>
          <p className="mt-1">{t('shorts.worker.body')}</p>
          <code className="mt-1 block rounded bg-white/70 px-2 py-1 font-mono text-[10px]">SHORTS_API_URL=… npm run shorts:worker -- --once</code>
        </div>
      ) : null}
    </Card>
  );
}

function StatsEditor({ name, values, busy, onSave }: {
  name: string;
  values: { views: number; clicks: number; orders: number; revenue: number };
  busy: boolean;
  onSave: (stats: { views: number; clicks: number; orders: number; revenue: number }) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState({
    views: String(values.views), clicks: String(values.clicks), orders: String(values.orders), revenue: String(values.revenue),
  });
  const field = (key: keyof typeof draft) => ({
    value: draft[key],
    onChange: (event: { target: { value: string } }) => setDraft({ ...draft, [key]: event.target.value.replace(/[^\d]/g, '') }),
    inputMode: 'numeric' as const,
  });
  return (
    <div className="mt-3 grid gap-2 border-t border-border-faint pt-3">
      <p className="text-[11px] font-semibold text-ink-soft">{t('shorts.stats.selected', { name })}</p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Field label={t('shorts.stats.views')}><Input {...field('views')} /></Field>
        <Field label={t('shorts.stats.clicks')}><Input {...field('clicks')} /></Field>
        <Field label={t('shorts.stats.orders')}><Input {...field('orders')} /></Field>
        <Field label={t('shorts.stats.revenue')}><Input {...field('revenue')} /></Field>
      </div>
      <Button variant="ghost" className="justify-self-start" disabled={busy}
        onClick={() => onSave({
          views: Number(draft.views || 0), clicks: Number(draft.clicks || 0),
          orders: Number(draft.orders || 0), revenue: Number(draft.revenue || 0),
        })}>
        {t('shorts.stats.save')}
      </Button>
    </div>
  );
}

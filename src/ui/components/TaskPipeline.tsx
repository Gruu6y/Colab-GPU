import React, { useEffect, useMemo, useState } from 'react';
import { useI18n } from '../lib/i18n';
import type { PoolTask, RuntimeView, TaskStatus, TaskStepStatus } from '../types';

interface TaskPipelineProps {
  tasks: PoolTask[];
  runtimes: RuntimeView[];
}

function statusMeta(
  status: TaskStatus,
  isEn: boolean
): { label: string; badgeCls: string; defaultText: string } {
  switch (status) {
    case 'running':
      return {
        label: isEn ? 'Running' : '进行中',
        badgeCls: 'race',
        defaultText: isEn ? 'Task running' : '任务执行中',
      };
    case 'done':
      return {
        label: isEn ? 'Done' : '已完成',
        badgeCls: 'ok',
        defaultText: isEn ? 'Task completed' : '任务已完成',
      };
    case 'failed':
      return {
        label: isEn ? 'Failed' : '执行异常',
        badgeCls: 'crit',
        defaultText: isEn ? 'Task failed' : '执行出现异常',
      };
    case 'queued':
    default:
      return {
        label: isEn ? 'Queued' : '排队中',
        badgeCls: 'muted',
        defaultText: isEn ? 'Waiting to start' : '等待执行',
      };
  }
}

function stepGlyph(status: TaskStepStatus): string {
  switch (status) {
    case 'done':
      return '✓';
    case 'running':
      return '●';
    case 'failed':
      return '✕';
    case 'pending':
    default:
      return '○';
  }
}

function formatClockHm(iso?: string): string {
  if (!iso) return '--:--';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '--:--';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatDurationShort(totalMinutes: number): string {
  const rounded = Math.max(1, Math.round(totalMinutes));
  if (rounded < 60) return `${rounded}m`;
  const h = Math.floor(rounded / 60);
  const m = rounded % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function formatDurationMinutes(
  startIso?: string,
  endIso?: string,
  nowMs = Date.now(),
  isEn = false
): string | null {
  if (!startIso) return null;
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs)) return null;
  const endMs = endIso ? Date.parse(endIso) : nowMs;
  if (!Number.isFinite(endMs) || endMs < startMs) return null;
  const totalMin = Math.floor((endMs - startMs) / 60_000);
  if (totalMin < 1) return isEn ? '<1m' : '<1 分钟';
  if (totalMin < 60) return isEn ? `${totalMin}m` : `${totalMin} 分钟`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function etaSourceLabel(source: NonNullable<PoolTask['autoEta']>['source'], isEn: boolean): string {
  switch (source) {
    case 'tqdm':
      return isEn ? 'progress bar' : '进度条实测';
    case 'log':
      return isEn ? 'log report' : '日志上报';
    case 'steps':
      return isEn ? 'step-calibrated' : '步骤校准';
    case 'progress':
      return isEn ? 'measured rate' : '进度实测';
    case 'history':
    default:
      return isEn ? 'history-calibrated' : '历史校准';
  }
}

function formatAutoEtaBadge(
  task: PoolTask,
  nowMs: number,
  isEn: boolean
): { label: string; tone: 'normal' | 'overdue'; title: string } | null {
  const auto = task.autoEta;
  if (!auto) return null;
  const targetMs = Date.parse(auto.finishAt);
  if (!Number.isFinite(targetMs)) return null;
  const diffMin = Math.round((targetMs - nowMs) / 60_000);
  const hm = formatClockHm(auto.finishAt);
  const src = etaSourceLabel(auto.source, isEn);
  const computedMs = Date.parse(auto.computedAt);
  const shift = Number.isFinite(computedMs) ? Math.max(0, (nowMs - computedMs) / 60_000) : 0;
  const lo = Math.max(0, auto.lowMinutes - shift);
  const hi = Math.max(0, auto.highMinutes - shift);
  const showRange = auto.confidence < 0.6 && hi - lo >= 2;
  const agentHm = task.estimatedFinishAt ? formatClockHm(task.estimatedFinishAt) : null;
  const conf = Math.round(auto.confidence * 100);
  const title = isEn
    ? `Auto ETA (${src}, confidence ${conf}%) · range ${formatDurationShort(lo)}–${formatDurationShort(hi)}${agentHm ? ` · Agent estimate ${agentHm}` : ''}`
    : `自动校准 ETA（${src}，可信度 ${conf}%）· 区间 ${formatDurationShort(lo)}–${formatDurationShort(hi)}${agentHm ? ` · Agent 原预估 ${agentHm}` : ''}`;
  if (diffMin > 0) {
    const left = showRange
      ? `${formatDurationShort(lo)}–${formatDurationShort(hi)}`
      : formatDurationShort(diffMin);
    return {
      label: isEn ? `ETA ${hm} (${left} left · ${src})` : `预计 ${hm} 完成（剩 ${left} · ${src}）`,
      tone: 'normal',
      title,
    };
  }
  if (diffMin === 0) {
    return {
      label: isEn ? `ETA ${hm} (finishing · ${src})` : `预计 ${hm} 完成（即将完成 · ${src}）`,
      tone: 'normal',
      title,
    };
  }
  return {
    label: isEn
      ? `Overdue ${formatDurationShort(Math.abs(diffMin))} (was ${hm} · ${src})`
      : `已超预估 ${formatDurationShort(Math.abs(diffMin))}（原预计 ${hm} · ${src}）`,
    tone: 'overdue',
    title,
  };
}

function formatEtaBadge(
  task: PoolTask,
  nowMs: number,
  isEn: boolean
): { label: string; tone: 'normal' | 'overdue' | 'missing'; title?: string } | null {
  const estMin =
    typeof task.estimatedMinutes === 'number' && Number.isFinite(task.estimatedMinutes) && task.estimatedMinutes > 0
      ? task.estimatedMinutes
      : undefined;

  if (task.status === 'running') {
    const autoBadge = formatAutoEtaBadge(task, nowMs, isEn);
    if (autoBadge) return autoBadge;
    if (task.estimatedFinishAt) {
      const targetMs = Date.parse(task.estimatedFinishAt);
      if (Number.isFinite(targetMs)) {
        const diffMin = Math.round((targetMs - nowMs) / 60_000);
        const hm = formatClockHm(task.estimatedFinishAt);
        if (diffMin > 0) {
          return {
            label: isEn
              ? `ETA ${hm} (${formatDurationShort(diffMin)} left)`
              : `预计 ${hm} 完成（剩 ${formatDurationShort(diffMin)}）`,
            tone: 'normal',
          };
        }
        if (diffMin === 0) {
          return {
            label: isEn ? `ETA ${hm} (finishing)` : `预计 ${hm} 完成（即将完成）`,
            tone: 'normal',
          };
        }
        return {
          label: isEn
            ? `Overdue ${formatDurationShort(Math.abs(diffMin))} (was ${hm})`
            : `已超预估 ${formatDurationShort(Math.abs(diffMin))}（原预计 ${hm}）`,
          tone: 'overdue',
        };
      }
    }
    if (estMin !== undefined) {
      return {
        label: isEn ? `Est. ${formatDurationShort(estMin)}` : `预计耗时 ${formatDurationShort(estMin)}`,
        tone: 'normal',
      };
    }
    return { label: isEn ? 'Awaiting Agent ETA' : '待 Agent 补报 ETA', tone: 'missing' };
  }

  if (task.status === 'queued') {
    if (task.estimatedFinishAt) {
      const targetMs = Date.parse(task.estimatedFinishAt);
      if (Number.isFinite(targetMs)) {
        const hm = formatClockHm(task.estimatedFinishAt);
        const dur =
          estMin !== undefined ? (isEn ? ` · ~${formatDurationShort(estMin)}` : ` · 约 ${formatDurationShort(estMin)}`) : '';
        return {
          label: isEn ? `ETA ${hm}${dur}` : `预计 ${hm} 完成${dur}`,
          tone: 'normal',
        };
      }
    }
    if (estMin !== undefined) {
      return {
        label: isEn ? `Est. ${formatDurationShort(estMin)}` : `预计耗时 ${formatDurationShort(estMin)}`,
        tone: 'normal',
      };
    }
    return { label: isEn ? 'Awaiting Agent ETA' : '待 Agent 补报 ETA', tone: 'missing' };
  }

  if (estMin !== undefined) {
    return {
      label: isEn ? `Orig. Est. ${formatDurationShort(estMin)}` : `原预估 ${formatDurationShort(estMin)}`,
      tone: 'normal',
    };
  }
  return null;
}

export const TaskPipeline = React.memo(function TaskPipeline({ tasks, runtimes }: TaskPipelineProps) {
  const { isEn, pick } = useI18n();
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const { runningCount, queuedCount, failedCount, doneCount, hasActiveTasks } = useMemo(() => {
    let running = 0;
    let queued = 0;
    let failed = 0;
    let done = 0;
    for (const t of tasks) {
      if (t.status === 'running') running += 1;
      else if (t.status === 'queued') queued += 1;
      else if (t.status === 'failed') failed += 1;
      else if (t.status === 'done') done += 1;
    }
    return {
      runningCount: running,
      queuedCount: queued,
      failedCount: failed,
      doneCount: done,
      hasActiveTasks: running > 0 || queued > 0,
    };
  }, [tasks]);

  useEffect(() => {
    if (!hasActiveTasks) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [hasActiveTasks]);

  const runtimesLoaded = Array.isArray(runtimes);
  const runtimeByEndpoint = useMemo(() => {
    const map = new Map<string, RuntimeView>();
    if (Array.isArray(runtimes)) {
      for (const rt of runtimes) {
        map.set(rt.endpoint, rt);
      }
    }
    return map;
  }, [runtimes]);

  return (
    <section className="task-board" aria-label={pick('任务池进展列表', 'Task Pool Progress List')}>
      <div className="task-board-head">
        <div className="panel-title">
          <span>{pick('📋 任务池', '📋 Task Pool')}</span>
          {tasks.length === 0 ? (
            <span className="badge muted tabular">{isEn ? '0 items' : '0 条'}</span>
          ) : (
            <>
              {runningCount > 0 && (
                <span className="badge race tabular">
                  {isEn ? `Running ${runningCount}` : `进行中 ${runningCount}`}
                </span>
              )}
              {queuedCount > 0 && (
                <span className="badge tabular">
                  {isEn ? `Queued ${queuedCount}` : `排队 ${queuedCount}`}
                </span>
              )}
              {failedCount > 0 && (
                <span className="badge crit tabular">
                  {isEn ? `Failed ${failedCount}` : `异常 ${failedCount}`}
                </span>
              )}
              {doneCount > 0 && (
                <span className="badge ok tabular">
                  {isEn ? `Done ${doneCount}` : `已完成 ${doneCount}`}
                </span>
              )}
            </>
          )}
        </div>
        <span className="task-board-hint">{pick('只读进展视图', 'Read-Only Progress View')}</span>
      </div>

      {tasks.length === 0 ? (
        <div className="empty-state">
          <div style={{ fontWeight: 600, fontSize: 13.5, marginBottom: 4 }}>
            {pick('暂无任务', 'No Active Tasks')}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-3)' }}>
            {pick(
              '在对话中与 Agent 协商好任务后，进展会自动展示在这里',
              'Tasks registered by agents via colab_task_create will appear here with live ETAs.'
            )}
          </div>
        </div>
      ) : (
        <div className="task-list">
          {tasks.map((task) => {
            const meta = statusMeta(task.status, isEn);
            const pct = Math.max(0, Math.min(100, Math.round(task.progress)));
            const boundEndpointSet = new Set<string>();
            if (Array.isArray(task.assignedEndpoints)) {
              for (const ep of task.assignedEndpoints) {
                if (ep && ep.trim()) boundEndpointSet.add(ep);
              }
            }
            if (task.assignedEndpoint && task.assignedEndpoint.trim()) {
              boundEndpointSet.add(task.assignedEndpoint);
            }
            if (task.status === 'running') {
              for (const s of task.steps) {
                if (s.status === 'running' && s.assignedEndpoint && s.assignedEndpoint.trim()) {
                  boundEndpointSet.add(s.assignedEndpoint);
                }
              }
            }
            const boundEndpoints = Array.from(boundEndpointSet);
            const offlineEndpoints =
              runtimesLoaded && task.status === 'running'
                ? boundEndpoints.filter((ep) => !runtimeByEndpoint.has(ep))
                : [];
            const gpuOffline = offlineEndpoints.length > 0;
            const liveRt = boundEndpoints[0] ? runtimeByEndpoint.get(boundEndpoints[0]) : undefined;
            const gpuLabel = task.assignedGpu || liveRt?.accelerator;
            const acctLabel = task.accountLabel || liveRt?.accountLabel;
            const liveUtil =
              liveRt?.resources?.gpuUtilPct !== null && liveRt?.resources?.gpuUtilPct !== undefined
                ? `GPU ${Math.round(liveRt.resources.gpuUtilPct)}%`
                : null;
            const gpuParts = [gpuLabel, acctLabel, liveUtil].filter((x): x is string => Boolean(x));

            const runStartIso = task.startedAt || task.createdAt;
            const elapsed =
              task.status === 'running'
                ? formatDurationMinutes(runStartIso, undefined, nowMs, isEn)
                : task.status === 'done'
                  ? formatDurationMinutes(runStartIso, task.finishedAt || task.updatedAt, nowMs, isEn)
                  : null;
            const clockHm = formatClockHm(task.updatedAt);
            const timeText = elapsed
              ? isEn
                ? `${task.status === 'done' ? 'Took' : 'Elapsed'} ${elapsed} · ${clockHm}`
                : `${task.status === 'done' ? '耗时' : '已跑'} ${elapsed} · ${clockHm}`
              : isEn
                ? `Updated ${clockHm}`
                : `更新 ${clockHm}`;
            const etaBadge = formatEtaBadge(task, nowMs, isEn);
            const progressMsg = task.statusText || meta.defaultText;

            const doneSteps = task.steps.filter((s) => s.status === 'done').length;

            return (
              <article key={task.id} className={`task-card ${task.status}`}>
                <div className="task-card-head">
                  <div className="task-card-head-left">
                    <span className={`badge ${meta.badgeCls}`}>{meta.label}</span>
                    <h3 className="task-card-title" title={task.title}>
                      {task.title}
                    </h3>
                    {task.sourceAgent && <span className="badge muted">{task.sourceAgent}</span>}
                  </div>
                  <div className="task-card-head-right">
                    {gpuOffline && (
                      <span
                        className="badge crit"
                        title={
                          isEn
                            ? `Assigned endpoint(s) not detected in active GPU pool: ${offlineEndpoints.join(', ')}`
                            : `未在当前活跃卡池中检测到关联端点：${offlineEndpoints.join(', ')}`
                        }
                      >
                        {offlineEndpoints.length > 1
                          ? pick(
                              `⚠️ ${offlineEndpoints.length}/${boundEndpoints.length} 张 GPU 已离线`,
                              `⚠️ ${offlineEndpoints.length}/${boundEndpoints.length} GPUs Offline`,
                            )
                          : pick('⚠️ 关联 GPU 已离线', '⚠️ Bound GPU Offline')}
                      </span>
                    )}
                    {boundEndpoints.length > 1
                      ? boundEndpoints.map((ep) => {
                          const rt = runtimeByEndpoint.get(ep);
                          const epUtil =
                            rt?.resources?.gpuUtilPct !== null && rt?.resources?.gpuUtilPct !== undefined
                              ? `GPU ${Math.round(rt.resources.gpuUtilPct)}%`
                              : null;
                          const labelParts = [
                            rt?.accelerator || ep.slice(0, 8),
                            rt?.accountLabel,
                            epUtil,
                          ].filter((x): x is string => Boolean(x));
                          return (
                            <span key={ep} className="task-gpu-pill tabular" title={ep}>
                              {labelParts.join(' · ')}
                            </span>
                          );
                        })
                      : gpuParts.length > 0 && (
                          <span className="task-gpu-pill tabular" title={boundEndpoints[0] || gpuParts.join(' · ')}>
                            {gpuParts.join(' · ')}
                          </span>
                        )}
                    {etaBadge && (
                      <span
                        className={`task-eta-pill tabular${etaBadge.tone === 'overdue' ? ' overdue' : etaBadge.tone === 'missing' ? ' missing' : ''}${task.autoEta && task.status === 'running' ? ' auto' : ''}`}
                        title={etaBadge.title}
                      >
                        {etaBadge.label}
                      </span>
                    )}
                    <span className="task-time tabular">{timeText}</span>
                  </div>
                </div>

                {task.summary && <div className="task-card-summary">{task.summary}</div>}

                <div className="task-progress-block">
                  <div className="task-progress-track" aria-hidden="true">
                    <div className={`task-progress-fill ${task.status}`} style={{ width: `${pct}%` }} />
                  </div>
                  <div className="task-progress-meta">
                    <span className="task-progress-msg" title={progressMsg}>
                      {progressMsg}
                    </span>
                    <span className="task-progress-pct tabular">
                      {task.steps.length > 0
                        ? isEn
                          ? `${doneSteps}/${task.steps.length} steps · `
                          : `${doneSteps}/${task.steps.length} 步 · `
                        : ''}
                      {pct}%
                    </span>
                  </div>
                </div>

                {task.steps.length > 0 && (
                  <div className="task-step-list">
                    {task.steps.map((step) => {
                      const stepRt = step.assignedEndpoint
                        ? runtimeByEndpoint.get(step.assignedEndpoint)
                        : undefined;
                      const tag =
                        step.assignedGpu ||
                        stepRt?.accelerator ||
                        (step.assignedEndpoint ? step.assignedEndpoint : null) ||
                        (typeof step.minVramGb === 'number' && step.minVramGb > 0
                          ? `≥${step.minVramGb}G`
                          : null);
                      const tagTitle = step.assignedEndpoint
                        ? [step.assignedEndpoint, stepRt?.accountLabel].filter(Boolean).join(' · ')
                        : undefined;
                      return (
                        <div key={step.id} className={`task-step-row ${step.status}`}>
                          <span className="task-step-glyph" aria-hidden="true">
                            {stepGlyph(step.status)}
                          </span>
                          <span className="task-step-name" title={step.name}>
                            {step.name}
                          </span>
                          <span className="task-step-meta tabular">
                            {tag && (
                              <span className="task-step-tag" title={tagTitle}>
                                {tag}
                              </span>
                            )}
                            {typeof step.estMinutes === 'number' && step.estMinutes > 0 && (
                              <span className="task-step-est">~{formatDurationShort(step.estMinutes)}</span>
                            )}
                            {step.note && (
                              <span className="task-step-note" title={step.note}>
                                {step.note}
                              </span>
                            )}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
});

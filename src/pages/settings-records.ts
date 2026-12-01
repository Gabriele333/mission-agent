import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import type { Harness } from '../harness/index.js';
import { displayName } from '../manifest/index.js';
import type { RouteHandler, RouteRequest } from '../server/index.js';
import { serviceLogPaths } from '../service/index.js';
import type { MissionId, RunQuery, RunRow, RunStatus } from '../types.js';
import { formatApprovalInput } from './dashboard-data.js';
import { errorText, fail } from './http.js';
import type { PageRoute } from './setup-routes.js';
import { xUsageSummary } from './settings-x.js';

/**
 * The routes of the Cost center and the Audit section of the Settings page (§5.6, §5.7). They
 * only read the logbook (§E.2.2), the harness state and the log file of the service, except the
 * two buttons that pause and resume the agent, which do what /pause and /resume do (§B.1).
 */

export interface RecordRoutesOptions {
  now?: () => Date;
}

const RUN_STATUSES: RunStatus[] = ['success', 'failed', 'stopped', 'limit', 'declined'];
/** The longest period of the Cost center, in days. */
export const MAX_PERIOD_DAYS = 366;
const LOG_LINES = 200;
const LOG_READ_BYTES = 256 * 1024;
const NO_MODEL = 'model not recorded';

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A local day as YYYY-MM-DD. */
export function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function dayStart(day: string): Date | undefined {
  const m = DAY_RE.exec(day);
  if (m === null) return undefined;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return localDay(d) === day ? d : undefined;
}

function startOfLocalDay(now: Date, daysBack = 0): Date {
  const d = new Date(now.getTime());
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysBack);
  return d;
}

type Period = { ok: true; from: string; to: string; since: Date; until: Date } | { ok: false; error: string };

/** The period of a request: `from` and `to` are local days, both counted. Default: this month up to today. */
export function periodOf(req: Pick<RouteRequest, 'query'>, now: Date): Period {
  const today = localDay(now);
  const first = localDay(new Date(now.getFullYear(), now.getMonth(), 1));
  const from = req.query.get('from') || first;
  const to = req.query.get('to') || today;
  const since = dayStart(from);
  const last = dayStart(to);
  if (since === undefined || last === undefined) return { ok: false, error: 'A day must have the form YYYY-MM-DD.' };
  if (last < since) return { ok: false, error: 'The end of the period is before its start.' };
  const until = new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1);
  if ((until.getTime() - since.getTime()) / 86_400_000 > MAX_PERIOD_DAYS + 1) {
    return { ok: false, error: `A period has at most ${MAX_PERIOD_DAYS} days.` };
  }
  return { ok: true, from, to, since, until };
}

function median(list: number[]): number | null {
  if (list.length === 0) return null;
  const s = [...list].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] as number) : Math.round(((s[mid - 1] as number) + (s[mid] as number)) / 2);
}

/** One cell of a CSV file. A text that a spreadsheet would read as a formula starts with a quote. */
export function csvCell(v: unknown): string {
  let t = v === undefined || v === null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

export function recordRoutes(h: Harness, options: RecordRoutesOptions = {}): PageRoute[] {
  const now = options.now ?? (() => new Date());
  const nameOf = (id: MissionId) => {
    const m = h.registry.get(id);
    return m === undefined ? id : displayName(m);
  };

  function runsOf(since: Date, until: Date): RunRow[] {
    return h.store.queryRuns({ since: since.toISOString(), until: until.toISOString(), limit: 50_000 });
  }

  function brief(r: RunRow) {
    return {
      id: r.id ?? null,
      missionId: r.missionId,
      missionName: nameOf(r.missionId),
      deleted: h.registry.get(r.missionId) === undefined,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      status: r.status,
      costUsd: r.costUsd,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      model: r.model ?? null,
      trigger: r.trigger ?? null,
      input: r.input.length > 160 ? `${r.input.slice(0, 157)}...` : r.input,
      error: r.error ?? null,
    };
  }

  // ------------------------------------------------------------ the Cost center (§5.6)

  const getCost: RouteHandler = (req, res) => {
    const n = now();
    const period = periodOf(req, n);
    if (!period.ok) return fail(res, 400, period.error);
    const cfg = h.config()?.config;
    const runs = runsOf(period.since, period.until);
    const calls = h.store.listModelCalls({ since: period.since.toISOString(), until: period.until.toISOString() });

    const byMission = new Map<string, { id: string; name: string; deleted: boolean; costUsd: number; runs: number; inputTokens: number; outputTokens: number }>();
    const byModel = new Map<string, { model: string; costUsd: number; runs: number }>();
    const byDay = new Map<string, number>();
    for (let d = new Date(period.since); d < period.until; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) byDay.set(localDay(d), 0);
    let inputTokens = 0;
    let outputTokens = 0;
    for (const r of runs) {
      const m = byMission.get(r.missionId) ?? { id: r.missionId, name: nameOf(r.missionId), deleted: h.registry.get(r.missionId) === undefined, costUsd: 0, runs: 0, inputTokens: 0, outputTokens: 0 };
      m.costUsd += r.costUsd;
      m.runs += 1;
      m.inputTokens += r.inputTokens;
      m.outputTokens += r.outputTokens;
      byMission.set(r.missionId, m);
      const key = r.model ?? NO_MODEL;
      const mo = byModel.get(key) ?? { model: key, costUsd: 0, runs: 0 };
      mo.costUsd += r.costUsd;
      mo.runs += 1;
      byModel.set(key, mo);
      const day = localDay(new Date(r.startedAt));
      byDay.set(day, (byDay.get(day) ?? 0) + r.costUsd);
      inputTokens += r.inputTokens;
      outputTokens += r.outputTokens;
    }
    const scope = { calls: calls.length, costUsd: 0, inputTokens: 0, outputTokens: 0, failed: 0 };
    for (const c of calls) {
      scope.costUsd += c.costUsd;
      scope.inputTokens += c.inputTokens;
      scope.outputTokens += c.outputTokens;
      if (c.outcome !== 'success') scope.failed += 1;
      const mo = byModel.get(c.model) ?? { model: c.model, costUsd: 0, runs: 0 };
      mo.costUsd += c.costUsd;
      byModel.set(c.model, mo);
      const day = localDay(new Date(c.at));
      byDay.set(day, (byDay.get(day) ?? 0) + c.costUsd);
    }
    const desc = <T extends { costUsd: number }>(a: T, b: T) => b.costUsd - a.costUsd;
    const todayCost = h.store.costSince(startOfLocalDay(n).toISOString());
    res.json({
      now: n.toISOString(),
      modelLogin: cfg?.modelLogin ?? null,
      totals: {
        today: todayCost,
        week: h.store.costSince(startOfLocalDay(n, 6).toISOString()),
        month: h.store.costSince(new Date(n.getFullYear(), n.getMonth(), 1).toISOString()),
      },
      dailyLimitUsd: cfg?.maxCostPerDayUsd ?? null,
      period: { from: period.from, to: period.to },
      periodTotal: runs.reduce((s, r) => s + r.costUsd, 0) + scope.costUsd,
      runs: runs.length,
      tokens: { input: inputTokens + scope.inputTokens, output: outputTokens + scope.outputTokens },
      byMission: [...byMission.values()].sort(desc),
      byModel: [...byModel.values()].sort(desc),
      byDay: [...byDay.entries()].map(([day, costUsd]) => ({ day, costUsd })),
      scopeChecks: scope,
      topRuns: [...runs].sort(desc).slice(0, 10).map(brief),
      oldRows: runs.filter((r) => r.model === undefined).length,
      // The estimated cost of the calls to X of each account in the current UTC month (§A.7). It is
      // kept apart from the cost of the model: X bills the developer app of the account, not the plan.
      x: h.x.integration.manager.list().flatMap((s) => {
        if (!s.ok) return [];
        const u = xUsageSummary(h, s.account);
        return [{ account: s.name, username: s.account.username, month: u.month, estimateUsd: u.estimateUsd, limitUsd: u.limitUsd, reached: u.reached, byUser: u.byUser.map((b) => ({ name: b.name, usd: b.usd })) }];
      }),
    });
  };

  const getCostExport: RouteHandler = (req, res) => {
    const period = periodOf(req, now());
    if (!period.ok) return fail(res, 400, period.error);
    const head = ['run_id', 'mission_id', 'mission_name', 'manifest_version', 'started_at', 'ended_at', 'status', 'model', 'trigger', 'input_tokens', 'output_tokens', 'cost_usd'];
    const lines = [head.join(',')];
    for (const r of [...runsOf(period.since, period.until)].reverse()) {
      lines.push(
        [r.id, r.missionId, nameOf(r.missionId), r.manifestVersion, r.startedAt, r.endedAt, r.status, r.model ?? '', r.trigger ?? '', r.inputTokens, r.outputTokens, r.costUsd]
          .map(csvCell)
          .join(','),
      );
    }
    res.json({ ok: true, fileName: `runs-${period.from}-to-${period.to}.csv`, csv: `${lines.join('\r\n')}\r\n`, rows: lines.length - 1 });
  };

  // ------------------------------------------------------------ the Audit section (§5.7)

  const getRuns: RouteHandler = (req, res) => {
    const q: RunQuery = { limit: 100 };
    const mission = req.query.get('mission');
    if (mission) q.missionId = mission;
    const status = req.query.get('status');
    if (status) {
      if (!RUN_STATUSES.includes(status as RunStatus)) return fail(res, 400, `The outcome must be one of ${RUN_STATUSES.join(', ')}.`);
      q.status = status as RunStatus;
    }
    const text = req.query.get('text');
    if (text) q.text = text.slice(0, 200);
    if (req.query.get('from') || req.query.get('to')) {
      const period = periodOf(req, now());
      if (!period.ok) return fail(res, 400, period.error);
      q.since = period.since.toISOString();
      q.until = period.until.toISOString();
    }
    const limit = Number(req.query.get('limit') ?? '');
    if (Number.isFinite(limit) && limit > 0) q.limit = Math.min(500, Math.trunc(limit));
    const offset = Number(req.query.get('offset') ?? '');
    if (Number.isFinite(offset) && offset > 0) q.offset = Math.trunc(offset);
    const rows = h.store.queryRuns({ ...q, limit: (q.limit ?? 100) + 1 });
    res.json({ runs: rows.slice(0, q.limit).map(brief), more: rows.length > (q.limit ?? 100) });
  };

  const getRun: RouteHandler = (req, res) => {
    const id = Number(req.params.id);
    const r = Number.isInteger(id) ? h.store.getRun(id) : undefined;
    if (r === undefined) return fail(res, 404, `There is no run with the id ${req.params.id ?? ''}.`);
    res.json({
      run: {
        ...brief(r),
        input: r.input,
        manifestVersion: r.manifestVersion,
        toolsCalled: r.toolsCalled,
        finalText: r.finalText,
        timing: { readyMs: r.readyMs ?? null, firstOutputMs: r.firstOutputMs ?? null, resultMs: r.resultMs ?? null, answerMs: r.answerMs ?? null },
        durationMs: Math.max(0, new Date(r.endedAt).getTime() - new Date(r.startedAt).getTime()),
      },
    });
  };

  const getApprovals: RouteHandler = (_req, res) => {
    const t = now().getTime();
    res.json({
      waiting: h.approvals.pending().map((a) => ({
        id: a.id,
        missionId: a.missionId,
        missionName: nameOf(a.missionId),
        action: a.action,
        toolName: a.toolName,
        note: a.note ?? null,
        input: formatApprovalInput(h, a.input),
        createdAt: a.createdAt,
        expiresAt: a.expiresAt,
        leftMs: Math.max(0, new Date(a.expiresAt).getTime() - t),
      })),
      past: h.store.listApprovalLog(200).map((a) => ({ ...a, missionName: nameOf(a.missionId) })),
    });
  };

  const getChanges: RouteHandler = (req, res) => {
    const limit = Number(req.query.get('limit') ?? '');
    res.json({ changes: h.store.listChanges({ limit: Number.isFinite(limit) && limit > 0 ? Math.min(1000, limit) : 200 }) });
  };

  /** The last lines of the log files of the service, after the redactor. Only regular files are read. */
  const getLog: RouteHandler = (_req, res) => {
    const files = serviceLogPaths(h.paths.root);
    const out: { file: string; lines: string[]; problem: string | null }[] = [];
    for (const file of [files.stderr, files.stdout]) {
      try {
        const st = lstatSync(file);
        if (!st.isFile()) {
          out.push({ file, lines: [], problem: 'The log is not a regular file, so the page does not read it.' });
          continue;
        }
        const fd = openSync(file, 'r');
        try {
          const size = fstatSync(fd).size;
          const length = Math.min(size, LOG_READ_BYTES);
          const buf = Buffer.alloc(length);
          readSync(fd, buf, 0, length, size - length);
          let lines = buf.toString('utf8').split('\n');
          if (size > length) lines = lines.slice(1);
          lines = lines.filter((l) => l !== '').slice(-LOG_LINES);
          out.push({ file, lines: lines.map((l) => h.redact(l)), problem: null });
        } finally {
          closeSync(fd);
        }
      } catch (err) {
        const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
        out.push({
          file,
          lines: [],
          problem: missing ? 'There is no log file. The service writes it. A harness started in a terminal writes its log in that terminal.' : `The log could not be read: ${errorText(err)}`,
        });
      }
    }
    res.json({ logs: out });
  };

  const getHealth: RouteHandler = (_req, res) => {
    const n = now();
    const st = h.status();
    const since = new Date(n.getTime() - 30 * 86_400_000);
    const runs = runsOf(since, new Date(n.getTime() + 60_000));
    const per = new Map<string, { runs: number; failed: number; answers: number[]; results: number[] }>();
    for (const r of runs) {
      const p = per.get(r.missionId) ?? { runs: 0, failed: 0, answers: [], results: [] };
      p.runs += 1;
      if (r.status === 'failed') p.failed += 1;
      if (r.answerMs !== undefined) p.answers.push(r.answerMs);
      if (r.resultMs !== undefined) p.results.push(r.resultMs);
      per.set(r.missionId, p);
    }
    const blocker = st.pause.blocker;
    res.json({
      state: {
        running: st.running,
        paused: st.paused,
        pauseReason: st.pauseReason,
        holdKind: st.pause.hold?.kind ?? null,
        blockerKind: blocker?.kind ?? null,
        pausedSince: blocker?.since ?? st.pause.hold?.since ?? null,
        startedAt: st.startedAt ?? null,
        version: st.version ?? null,
        telegram: { configured: h.config()?.config.telegramUserId !== undefined, running: st.telegramRunning },
        defaultSurface: st.defaultSurface,
        modelLogin: h.config()?.config.modelLogin ?? null,
        loginReady: blocker?.kind !== 'login' && h.config() !== undefined,
      },
      missions: [...per.entries()]
        .map(([id, p]) => ({
          id,
          name: nameOf(id),
          runs: p.runs,
          failed: p.failed,
          failureRate: p.runs === 0 ? 0 : p.failed / p.runs,
          answers: p.answers.length,
          medianAnswerMs: median(p.answers),
          slowestAnswerMs: p.answers.length === 0 ? null : Math.max(...p.answers),
          medianResultMs: median(p.results),
        }))
        .sort((a, b) => b.runs - a.runs),
      missedTimerRuns: h.missedTimerRuns().map((m) => ({ ...m, missionName: nameOf(m.missionId) })),
      recentErrors: h.store.queryRuns({ status: 'failed', limit: 20 }).map(brief),
      manifestErrors: st.manifestErrors,
    });
  };

  // ------------------------------------------------------------ pause and resume (§B.1)

  const record = (action: string, summary: string) => h.recordChange({ source: 'settings', section: 'admin', action, target: 'agent', summary });

  const postPause: RouteHandler = async (_req, res) => {
    const was = h.status().pause.hold?.kind === 'user';
    const text = await h.dispatcher.pauseCommand();
    if (!was) record('pause', 'Paused the agent, as /pause does.');
    res.json({ ok: true, text, paused: h.status().paused });
  };

  const postResume: RouteHandler = async (_req, res) => {
    const was = h.status().paused;
    const text = await h.dispatcher.resumeCommand();
    const paused = h.status().paused;
    if (was && !paused) record('resume', 'Ended the pause, as /resume does.');
    res.json({ ok: !paused, text, paused, ...(paused ? { error: text } : {}) });
  };

  return [
    { method: 'GET', path: '/api/settings/cost', handler: getCost },
    { method: 'GET', path: '/api/settings/cost/export', handler: getCostExport },
    { method: 'GET', path: '/api/settings/audit/runs', handler: getRuns },
    { method: 'GET', path: '/api/settings/audit/runs/:id', handler: getRun },
    { method: 'GET', path: '/api/settings/audit/approvals', handler: getApprovals },
    { method: 'GET', path: '/api/settings/audit/changes', handler: getChanges },
    { method: 'GET', path: '/api/settings/audit/log', handler: getLog },
    { method: 'GET', path: '/api/settings/audit/health', handler: getHealth },
    { method: 'POST', path: '/api/settings/admin/pause', handler: postPause },
    { method: 'POST', path: '/api/settings/admin/resume', handler: postResume },
  ];
}

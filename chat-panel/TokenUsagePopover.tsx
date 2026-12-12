import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Loader2 } from 'lucide-react';

import { authenticatedFetch, type ApiRequestOptions } from '@/shared/api';
import type { ComposerMenuAnchor } from '@/shared/types';
import { barSegments, baseName, formatTokens, groupByPlugin } from '@/modules/chat/composer/token-usage';

type Num = number;
type Category = { id: string; name: string; tokens: Num; kind: 'used' | 'free' | 'buffer' | 'deferred' };
type UsageReport = {
  provider: 'claude' | 'codex';
  estimated: boolean;
  totals: { input: Num; output: Num; cacheRead: Num; cacheWrite: Num; reasoning: Num; turns: Num; requests: Num; subagentInput: Num; subagentOutput: Num };
  turns: { n: Num; at: string | null; prompt: string; input: Num; output: Num; cacheRead: Num; cacheWrite: Num; reasoning: Num; requests: Num; subagent: { input: Num; output: Num; requests: Num } }[];
  context: null | {
    source: 'sdk-summary' | 'sdk-full' | 'estimate';
    model: string | null; total: Num; max: Num;
    categories: Category[];
    memoryFiles: { path: string; type: string; tokens: Num }[];
    skills: { name: string; source: string; plugin: string | null; tokens: Num }[];
    agents: { name: string; source: string; plugin: string | null; tokens: Num }[];
    mcpTools: { name: string; server: string; tokens: Num }[];
    plugins: { name: string; tokens: Num }[];
  };
  contextHint: string | null;
};

/** Window event the realtime handler fires for a `context_usage` status; detail is the session id. */
export const CONTEXT_USAGE_EVENT = 'devnow:context-usage';
const BAR_COLORS = ['bg-primary', 'bg-sky-500', 'bg-emerald-500', 'bg-amber-500', 'bg-rose-500', 'bg-violet-500', 'bg-teal-500'];
const fmt = formatTokens;

async function request(path: string, init?: ApiRequestOptions): Promise<UsageReport> {
  const response = await authenticatedFetch(path, init);
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.totals) throw new Error(body.error || 'Could not load token usage.');
  return body;
}

function Section({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  if (!count) return null;
  return (
    <details className="border-t border-border/50 py-1">
      <summary className="cursor-pointer select-none py-0.5 text-muted-foreground hover:text-foreground">{title} ({count})</summary>
      <div className="pb-1 pl-2">{children}</div>
    </details>
  );
}

const Row = ({ label, value, title }: { label: string; value: Num; title?: string }) => (
  <div className="flex justify-between gap-2" title={title}>
    <span className="min-w-0 truncate">{label}</span>
    <span className="shrink-0 tabular-nums text-muted-foreground">{fmt(value)}</span>
  </div>
);

function Context({ report }: { report: UsageReport }) {
  const context = report.context;
  if (!context) return report.contextHint ? <p className="text-muted-foreground">{report.contextHint}</p> : null;
  const segments = barSegments(context.categories, context.max);
  const skills = groupByPlugin(context.skills);
  return (
    <section aria-label="Startup context" className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-x-2 font-medium">
        Startup context
        {report.estimated && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">Estimated</span>}
        <span className="ml-auto font-normal tabular-nums text-muted-foreground" title={context.model ?? undefined}>
          {context.model ? `${context.model} · ` : ''}{fmt(context.total)} / {fmt(context.max)}
        </span>
      </div>
      <div className="flex h-2 overflow-hidden rounded bg-muted" role="img" aria-label={`${fmt(context.total)} of ${fmt(context.max)} tokens used`}>
        {segments.map((segment, index) => (
          <div key={segment.id} title={`${segment.id}: ${fmt(segment.tokens)}`} style={{ width: `${segment.percent}%` }}
            className={segment.kind === 'free' ? 'bg-transparent' : BAR_COLORS[index % BAR_COLORS.length]} />
        ))}
      </div>
      {context.categories.map((category) => (
        <div key={category.id} className="flex justify-between gap-2">
          <span className="min-w-0 truncate">{category.name}{category.kind !== 'used' && <span className="text-muted-foreground"> ({category.kind})</span>}</span>
          <span className="shrink-0 tabular-nums text-muted-foreground">{fmt(category.tokens)}</span>
        </div>
      ))}
      <Section title="Memory files" count={context.memoryFiles.length}>
        {context.memoryFiles.map((file) => <Row key={file.path} label={baseName(file.path)} value={file.tokens} title={file.path} />)}
      </Section>
      <Section title="Skills" count={context.skills.length}>
        {skills.map((group) => (
          <div key={group.plugin} className="mb-1">
            <Row label={group.plugin} value={group.tokens} />
            <div className="pl-2">{group.items.map((skill) => <Row key={skill.name + skill.source} label={skill.name} value={skill.tokens} title={skill.source} />)}</div>
          </div>
        ))}
      </Section>
      <Section title="Plugins" count={context.plugins.length}>
        {context.plugins.map((plugin) => <Row key={plugin.name} label={plugin.name} value={plugin.tokens} />)}
      </Section>
      <Section title="Agents" count={context.agents.length}>
        {context.agents.map((agent) => <Row key={agent.name + agent.source} label={agent.name} value={agent.tokens} title={agent.source} />)}
      </Section>
      <Section title="MCP tools" count={context.mcpTools.length}>
        {context.mcpTools.map((tool) => <Row key={tool.server + tool.name} label={`${tool.server}: ${tool.name}`} value={tool.tokens} />)}
      </Section>
    </section>
  );
}

function Report({ report, onRecount, recounting, error }: { report: UsageReport; onRecount: () => void; recounting: boolean; error: string }) {
  const { totals } = report;
  const cells: [string, string][] = [
    ['Input', fmt(totals.input)], ['Output', fmt(totals.output)],
    ['Cache read', fmt(totals.cacheRead)], ['Cache write', fmt(totals.cacheWrite)],
    ...(totals.reasoning ? [['Reasoning', fmt(totals.reasoning)] as [string, string]] : []),
    ['Turns', String(totals.turns)], ['Requests', String(totals.requests)],
    ...(totals.subagentInput || totals.subagentOutput
      ? [['Subagents', `${fmt(totals.subagentInput)} in / ${fmt(totals.subagentOutput)} out`] as [string, string]] : []),
  ];
  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
        {cells.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-2"><dt className="text-muted-foreground">{label}</dt><dd className="tabular-nums">{value}</dd></div>
        ))}
      </dl>
      <Context report={report} />
      {report.turns.length > 0 && (
        <div className="max-h-40 overflow-auto rounded border border-border/50">
          <table className="w-full text-left tabular-nums">
            <thead className="sticky top-0 bg-popover text-muted-foreground">
              <tr><th className="px-1.5 py-1">#</th><th>Prompt</th><th className="px-1 text-right">In</th><th className="px-1 text-right">Out</th><th className="px-1 text-right">Cache</th><th className="px-1.5 text-right">Req</th></tr>
            </thead>
            <tbody>
              {report.turns.map((turn) => (
                <tr key={turn.n} className="border-t border-border/40">
                  <td className="px-1.5 py-0.5">{turn.n}</td>
                  <td className="max-w-[110px] truncate" title={turn.prompt}>{turn.prompt}</td>
                  <td className="px-1 text-right">{fmt(turn.input)}</td><td className="px-1 text-right">{fmt(turn.output)}</td>
                  <td className="px-1 text-right">{fmt(turn.cacheRead + turn.cacheWrite)}</td><td className="px-1.5 text-right">{turn.requests}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {report.provider === 'claude' && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={onRecount} disabled={recounting}
            className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 hover:bg-muted disabled:opacity-60">
            {recounting && <Loader2 aria-hidden="true" className="size-3 animate-spin" />}Recount exactly
          </button>
          {error && <span role="alert" className="text-destructive">{error}</span>}
        </div>
      )}
    </div>
  );
}

/** Rendered by TokenUsageSummary: the anchored detailed token report for one session. */
export default function TokenUsagePopover({ id, open, anchor, menuRef, sessionId }: {
  id: string; open: boolean; anchor: ComposerMenuAnchor | null; menuRef: MutableRefObject<HTMLDivElement | null>; sessionId?: string | null;
}) {
  const [report, setReport] = useState<UsageReport | null>(null);
  const [error, setError] = useState('');
  const [recounting, setRecounting] = useState(false);
  const [tick, setTick] = useState(0);
  const base = sessionId ? `/api/system/usage-report/${encodeURIComponent(sessionId)}` : '';
  const bump = useCallback((event: Event) => {
    if ((event as CustomEvent).detail === sessionId) setTick((value) => value + 1);
  }, [sessionId]);
  const firstFocus = useRef(false);

  useEffect(() => {
    if (!open) return undefined;
    window.addEventListener(CONTEXT_USAGE_EVENT, bump);
    return () => window.removeEventListener(CONTEXT_USAGE_EVENT, bump);
  }, [open, bump]);

  useEffect(() => {
    if (!open || !base) return undefined;
    const controller = new AbortController();
    request(base, { signal: controller.signal })
      .then((result) => { setReport(result); setError(''); })
      .catch((failure) => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [open, base, tick]);

  useEffect(() => { setReport(null); setError(''); }, [base]);
  useEffect(() => {
    if (!open) { firstFocus.current = false; return; }
    if (anchor && !firstFocus.current) { firstFocus.current = true; menuRef.current?.querySelector<HTMLElement>('button, summary')?.focus({ preventScroll: true }); }
  }, [open, anchor, report, menuRef]);

  async function recount() {
    setRecounting(true);
    setError('');
    try { setReport(await request(`${base}/recount`, { method: 'POST' })); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Recount failed.'); }
    finally { setRecounting(false); }
  }

  return createPortal(
    <div ref={menuRef} id={id} role="region" aria-label="Token usage report" data-escape-layer={open ? '' : undefined}
      hidden={!open || !anchor} tabIndex={-1}
      className="fixed z-[100] rounded-xl border border-border bg-popover text-xs text-popover-foreground shadow-xl"
      style={anchor ? { right: anchor.right, bottom: anchor.bottom, width: anchor.maxWidth } : undefined}>
      <div className="overflow-y-auto overscroll-contain p-3" style={anchor ? { maxHeight: anchor.maxHeight } : undefined}>
        {open && (!base ? <p className="text-muted-foreground">No usage yet</p>
          : report ? <Report report={report} onRecount={recount} recounting={recounting} error={error} />
          : error ? <p role="alert" className="text-destructive">{error}</p>
          : <p className="text-muted-foreground">Loading…</p>)}
      </div>
    </div>,
    document.body,
  );
}

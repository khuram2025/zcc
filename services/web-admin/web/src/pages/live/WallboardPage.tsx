import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Bell, BookOpen, Bot, Ear, Hourglass, Maximize2, Megaphone, Minimize2, PhoneIncoming, PhoneMissed, Timer, Users, Volume2 } from "lucide-react";
import { useTenantId } from "@/lib/session";
import { useLive, useNow, type LiveAgent, type LiveCall, type Segment, type Suggestion } from "@/lib/live";
import { queueTargets, segmentFrom, SL_REFERENCE_PCT, suggestionFrom, type QueueStat } from "@server/live/projection";
import { api, errorText, post } from "@/lib/api";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Avatar, EmptyState, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { StatusPill } from "@/components/ds";
import { Dialog } from "@/components/ui/dialog";
import { Tip } from "@/components/ui/tooltip";
import { LANG_LABEL, LiveIndicator, SentimentBar, StateChip, STATE_META } from "@/components/live";
import { cn } from "@/lib/cn";
import { duration, phone, shortDuration, time } from "@/lib/format";
import { bucketLabel, num, useBatch, type Spec } from "@/lib/analytics";
import { useAiAgentsLive } from "@/lib/aiAgents";
import { useIntradayForecast } from "@/lib/forecast";
import { ApprovalsPanel } from "@/components/ApprovalsPanel";
import { Columns, color } from "@/components/charts/analytics";

/** Today's figures the live feed does not carry (reporting, refreshed every minute): AI resolution and calls by hour. */
const TODAY = { tp: "today" as const };
const TODAY_QUERIES: Record<string, Spec> = {
  ai: { metrics: ["conversations", "resolved_by_ai", "ai_resolution_rate_pct"] },
  hourly: { metrics: ["conversations"], dimensions: ["hour", "handled_by"], limit: 200 },
};
const HOURLY_PARTS = [
  { key: "ai", label: "Resolved by AI agents", match: ["ai"], color: color(2) },
  { key: "people", label: "Answered by people", match: ["agent", "ai_then_agent"], color: color(0) },
  { key: "none", label: "Abandoned or failed", match: ["none"], color: "hsl(var(--warning))" },
];

/** Full screen for a wall display: the browser's own full screen on the page, Escape leaves it. */
function useFullScreen() {
  const [on, setOn] = useState(!!document.fullscreenElement);
  useEffect(() => {
    const f = () => setOn(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", f);
    return () => document.removeEventListener("fullscreenchange", f);
  }, []);
  const toggle = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen?.().catch(() => toast.error("Full screen is not available in this browser"));
  };
  return { on, toggle };
}

const SLA_TARGET = SL_REFERENCE_PCT;

export function WallboardPage() {
  const tid = useTenantId();
  const { live, status, simulated, lag, onEvent } = useLive(tid);
  const now = useNow();
  const [openCall, setOpenCall] = useState<string | null>(null);
  const [defsOpen, setDefsOpen] = useState(false);
  const full = useFullScreen();
  const today = useBatch(tid, "wallboard", TODAY, TODAY_QUERIES);
  const aiLive = useAiAgentsLive(tid);
  const fc = useIntradayForecast(tid);

  if (!live && status==="reconnecting") return <div role="status"><EmptyState title="Live connection interrupted" description="Reconnecting to the contact center. Check your network if this message persists." /></div>;
  if (!live) {
    return (
      <div className="px-6 py-8">
        <div className="grid gap-4 sm:grid-cols-3 xl:grid-cols-6">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-[104px] rounded-xl" />)}</div>
        <Skeleton className="mt-5 h-80 rounded-xl" />
      </div>
    );
  }

  const queues = [...live.queues.values()].sort((a, b) => a.name.localeCompare(b.name));
  const agents = [...live.agents.values()].sort((a, b) => a.extension.localeCompare(b.extension));
  const calls = [...live.calls.values()].filter((c) => c.state !== "ended");
  const waiting = calls.filter((c) => c.state === "queued");
  const longest = waiting.reduce((m, c) => Math.max(m, now - (c.queued_at ?? c.started_at)), 0);
  const tot = queues.reduce(
    (a, q) => ({ offered: a.offered + q.offered, answered: a.answered + q.answered, abandoned: a.abandoned + q.abandoned, sla: a.sla + q.answered_in_sla, handle: a.handle + q.handle_seconds }),
    { offered: 0, answered: 0, abandoned: 0, sla: 0, handle: 0 },
  );
  const sl = tot.answered + tot.abandoned ? Math.round((tot.sla / (tot.answered + tot.abandoned)) * 100) : null;
  const aiTot = today.data?.ai?.result?.totals;
  const aiResolved = num(aiTot, "resolved_by_ai");
  const aiRate = num(aiTot, "ai_resolution_rate_pct");
  const hourlyRows = today.data?.hourly?.result?.rows ?? [];
  // Hours of the chart: those with conversations, widened to the forecast's busy hours (grey bars, P1-05).
  const forecast = fc.data?.available ? fc.data : null;
  const hourOf = (v: string) => Number(v.slice(11, 13));
  const seen = new Set(hourlyRows.map((r) => String(r.hour ?? "")).filter(Boolean).map(hourOf));
  for (const f of forecast?.hours ?? []) if (f.forecast > 0) seen.add(f.hour);
  const span = seen.size ? Array.from({ length: Math.max(...seen) - Math.min(...seen) + 1 }, (_, i) => Math.min(...seen) + i) : [];
  const day = forecast?.date ?? String(hourlyRows[0]?.hour ?? "").slice(0, 10);
  const hours = span.map((h) => `${day}T${String(h).padStart(2, "0")}:00:00`);
  const hourly = HOURLY_PARTS.map((p) => ({
    key: p.key, label: p.label, color: p.color,
    values: span.map((h) => hourlyRows.filter((r) => hourOf(String(r.hour ?? "")) === h && p.match.includes(String(r.handled_by))).reduce((a, r) => a + (num(r, "conversations") ?? 0), 0)),
  }));
  const ghost = forecast ? { key: "forecast", label: "Forecast", values: span.map((h) => forecast.hours[h]?.forecast ?? null) } : undefined;
  const pace = forecast && forecast.forecast_so_far > 0 ? Math.round((forecast.actual_so_far / forecast.forecast_so_far) * 100) : null;
  const abandonRate = tot.offered ? (tot.abandoned / tot.offered) * 100 : null;
  const limits = queues.map((q) => q.abandon_limit_pct).filter((x): x is number => x != null);
  const abandonLimit = limits.length ? Math.min(...limits) : null;
  const onCalls = (q: QueueStat) => calls.filter((c) => (c.state === "talking" || c.state === "held") && (c.queue_id ? c.queue_id === q.id : c.queue === q.name)).length;
  const staffed = agents.filter((a) => a.state !== "offline" && a.state !== "away");
  const available = agents.filter((a) => a.state === "available");
  const belowTarget = queues.map((q) => ({ q, t: queueTargets(q) })).filter((x) => x.t.below.length);
  const talking = calls.filter((c) => c.state === "talking" || c.state === "held").sort((a, b) => (a.sentiment ?? 0) - (b.sentiment ?? 0));

  return (
    <div className="px-6 py-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">Live wallboard</h1>
          <p className="text-[13px] text-muted-fg">Queues, agents and AI alerts in real time. Today since midnight.</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <LiveIndicator status={status} lag={lag} simulated={simulated} />
          <span className="font-mono text-[13px] tabular text-muted-fg">{time(now)}</span>
          <Button variant="secondary" size="sm" onClick={() => setDefsOpen(true)}><BookOpen className="h-3.5 w-3.5" />Definitions</Button>
          <Button variant="secondary" size="sm" onClick={full.toggle} aria-pressed={full.on}>
            {full.on ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}{full.on ? "Leave full screen" : "Full screen"}
          </Button>
        </div>
      </div>

      <ApprovalsPanel tid={tid} />
      {belowTarget.length > 0 && <TargetBanner items={belowTarget} />}

      <div className="grid gap-3 sm:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Waiting now" value={waiting.length} icon={<Hourglass />} tone={waiting.length > 3 ? "danger" : waiting.length > 0 ? "warning" : "success"} sub={waiting.length ? `Longest ${duration(longest / 1000)}` : "No one waiting"} />
        <Kpi
          label="Service level"
          value={sl === null ? "–" : `${sl}%`}
          icon={<Timer />}
          tone={sl === null || sl >= SLA_TARGET ? "success" : sl >= SLA_TARGET - 10 ? "warning" : "danger"}
          sub={<SlaBar value={sl} />}
        />
        <Kpi label="Answered today" value={tot.answered.toLocaleString("en-US")} icon={<PhoneIncoming />} tone="info" sub={`of ${tot.offered.toLocaleString("en-US")} offered`} />
        <Kpi label="Resolved by AI agents" value={aiResolved === null ? "–" : aiResolved.toLocaleString("en-US")} icon={<Bot />} tone="ai"
          sub={aiRate !== null ? `${aiRate}% of today's conversations` : today.isError ? "Reports are not reachable" : "No AI conversations yet today"} />
        <Kpi label="Abandoned" value={tot.abandoned} icon={<PhoneMissed />} tone={abandonRate !== null && abandonRate > (abandonLimit ?? 10) ? "danger" : "neutral"}
          sub={abandonRate !== null ? `${abandonRate.toFixed(1)}% of offered${abandonLimit !== null ? ` · lowest queue limit ${abandonLimit}%` : ""}` : "–"} />
        <Kpi label="Agents available" value={`${available.length}/${staffed.length}`} icon={<Users />} tone={available.length ? "success" : "warning"} sub={`${agents.filter((a) => a.state === "busy").length} on calls · ${agents.filter((a) => a.state === "wrap_up").length} in wrap-up`} />
      </div>

      <div className="mt-5 grid gap-5 2xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 space-y-5">
          <Card>
            <CardHeader title="Queues" description={`Service level is the share of calls answered within each queue's answer time. The mark on each bar is the queue's goal, or ${SLA_TARGET}% as a reference when it has none.`} />
            <div className="mt-3">
              <Table>
                <thead><tr><Th>Queue</Th><Th className="text-right">Waiting</Th><Th className="text-right">Longest wait</Th><Th className="text-right">Offered</Th><Th className="text-right">Answered</Th><Th className="text-right">Abandoned</Th><Th>Service level</Th><Th className="text-right">On calls</Th><Th className="text-right">Avg handle</Th></tr></thead>
                <tbody>
                  {queues.length === 0 && <tr><Td colSpan={9} className="py-8 text-center text-muted-fg">No queue activity yet today.</Td></tr>}
                  {queues.map((q) => {
                    const t = queueTargets(q);
                    const qsl = t.serviceLevel === null ? null : Math.round(t.serviceLevel);
                    const slLow = t.below.includes("service_level");
                    const abLow = t.below.includes("abandon");
                    const wait = q.longest_wait_since ? (now - q.longest_wait_since) / 1000 : 0;
                    return (
                      <tr key={q.id ?? q.name}>
                        <Td className="font-medium">
                          <span className="flex flex-wrap items-center gap-1.5">{q.name}{t.below.length > 0 && <StatusPill tone="danger" className="below-target">Below target</StatusPill>}</span>
                        </Td>
                        <Td className="text-right tabular"><span className={cn("inline-flex min-w-7 justify-center rounded-md px-1.5 py-0.5 font-semibold", q.waiting > 2 ? "bg-danger/10 text-danger" : q.waiting > 0 ? "bg-warning/10 text-warning" : "text-muted-fg")}>{q.waiting}</span></Td>
                        <Td className={cn("text-right tabular", wait > 30 ? "font-semibold text-danger" : "text-muted-fg")}>{q.waiting ? duration(wait) : "–"}</Td>
                        <Td className="text-right tabular">{q.offered}</Td>
                        <Td className="text-right tabular">{q.answered}</Td>
                        <Td className={cn("text-right tabular", abLow && "font-semibold text-danger dark:text-red-300")}>
                          {q.abandoned}{abLow && t.abandonRate !== null && <span className="block text-[11.5px] font-normal">{t.abandonRate}%, limit {t.limit}%</span>}
                        </Td>
                        <Td>
                          <div className="flex items-center gap-2">
                            <SlaBar value={qsl} target={t.goal ?? SLA_TARGET} judged={t.goal !== null} className="w-24" />
                            <span className={cn("w-10 text-right text-[12.5px] font-medium tabular", slLow && "font-semibold text-danger dark:text-red-300")}>{qsl === null ? "–" : `${qsl}%`}</span>
                          </div>
                          <span className="text-[11.5px] text-muted-fg">{t.goal !== null ? `Goal ${t.goal}%` : "No goal set"}</span>
                        </Td>
                        <Td className="text-right tabular">{onCalls(q)}</Td>
                        <Td className="text-right tabular text-muted-fg">{q.answered ? shortDuration(q.handle_seconds / q.answered) : "–"}</Td>
                      </tr>
                    );
                  })}
                </tbody>
              </Table>
            </div>
          </Card>

          <Card>
            <CardHeader title="Conversations today by hour" description="Who handled each conversation: an AI agent on its own, people (also after an AI handover), or nobody. From reports, refreshed every minute." />
            <CardBody>
              {today.isError ? <p className="py-6 text-center text-[13px] text-muted-fg">Reports are not reachable right now.</p>
                : hours.length === 0 ? <p className="py-6 text-center text-[13px] text-muted-fg">{today.isLoading ? "Loading" : "No conversations yet today."}</p>
                : <Columns labels={hours.map((h) => bucketLabel(h, "hour"))} longLabels={hours.map((h) => bucketLabel(h, "hour", true))} series={hourly} ghost={ghost} height={190} totalLabel="Conversations" />}
              <p className="mt-3 text-[12px] text-muted-fg" data-testid="forecast-note">
                {forecast ? (
                  <>
                    Grey bars: forecast of {Math.round(forecast.total_forecast)} conversations today, the average {forecast.weekday} of the last {forecast.weeks_used} weeks.
                    {pace != null && <> So far {Math.round(forecast.actual_so_far)} against {Math.round(forecast.forecast_so_far)} expected ({pace}%).</>}
                    {forecast.accuracy && <> On the last {forecast.accuracy.days_tested} days this method was off by {forecast.accuracy.wape_pct}% an hour and {forecast.accuracy.daily_error_pct}% a day.</>}
                  </>
                ) : fc.data && !fc.data.available ? <>No forecast yet. {fc.data.reason}</> : fc.isError ? "The forecast is not available right now." : null}
              </p>
            </CardBody>
          </Card>

          <Card>
            <CardHeader
              title="Agents"
              description="Click an agent on a call to see the live transcript, then listen, whisper or barge."
              action={
                <div className="hidden flex-wrap gap-3 text-[12px] text-muted-fg md:flex">
                  {(["available", "ringing", "busy", "wrap_up", "away"] as const).map((s) => (
                    <span key={s} className="inline-flex items-center gap-1.5"><span className={cn("h-2 w-2 rounded-full", STATE_META[s].dot)} />{STATE_META[s].label} <b className="font-semibold text-fg tabular">{agents.filter((a) => a.state === s).length}</b></span>
                  ))}
                </div>
              }
            />
            <CardBody>
              {agents.length === 0 ? (
                <EmptyState icon={<Users />} title="No agents signed in" className="py-8" />
              ) : (
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                  {agents.map((a) => <AgentTile key={a.extension} a={a} call={a.call_uuid ? live.calls.get(a.call_uuid) : undefined} now={now} onOpen={setOpenCall} />)}
                </div>
              )}
            </CardBody>
          </Card>
        </div>

        <div className="space-y-5">
          <Card>
            <CardHeader title="AI alerts" description="Raised by the supervisor AI while calls are in progress." action={<Bell className="h-4 w-4 text-muted-fg" />} />
            <CardBody className="max-h-[360px] space-y-2 overflow-y-auto scroll-thin">
              {live.alerts.length === 0 && <p className="py-6 text-center text-[13px] text-muted-fg">No alerts. All calls look healthy.</p>}
              {live.alerts.slice(0, 12).map((al) => (
                <button
                  key={al.id}
                  onClick={() => al.call_uuid && live.calls.get(al.call_uuid)?.state !== "ended" && live.calls.has(al.call_uuid) && setOpenCall(al.call_uuid)}
                  className={cn(
                    "flex w-full items-start gap-3 rounded-lg border p-3 text-left animate-slide-up",
                    al.severity === "critical" ? "border-danger/30 bg-danger/[0.04]" : al.severity === "warning" ? "border-warning/30 bg-warning/[0.05]" : "border-border bg-subtle",
                  )}
                >
                  <AlertTriangle className={cn("mt-0.5 h-4 w-4 shrink-0", al.severity === "critical" ? "text-danger" : al.severity === "warning" ? "text-warning" : "text-info")} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-medium leading-snug">{al.message}</span>
                    <span className="mt-0.5 block text-[11.5px] text-muted-fg">{al.severity === "critical" ? "Critical" : al.severity === "warning" ? "Warning" : "Info"} · {time(al.at)}</span>
                  </span>
                </button>
              ))}
            </CardBody>
          </Card>

          <Card>
            <CardHeader title="Customer sentiment" description={`Live calls with people, most negative first.${aiLive.data?.live != null ? ` ${aiLive.data.live} more with AI agents now.` : ""}`} />
            <CardBody className="space-y-1">
              {talking.length === 0 && <p className="py-6 text-center text-[13px] text-muted-fg">No calls in progress.</p>}
              {talking.slice(0, 10).map((c) => {
                const agent = c.agent_extension ? live.agents.get(c.agent_extension) : undefined;
                return (
                  <button key={c.call_uuid} onClick={() => setOpenCall(c.call_uuid)} className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-subtle">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 truncate text-[13px] font-medium">{c.caller_name ?? phone(c.caller_id_number)}<Badge className="px-1 py-0 text-[10px]">{LANG_LABEL[c.language] ?? c.language}</Badge></div>
                      <div className="truncate text-[12px] text-muted-fg">{agent?.name ?? c.agent_extension} · {c.topic ?? c.queue} · {duration((now - (c.answered_at ?? c.started_at)) / 1000)}</div>
                    </div>
                    <SentimentBar score={c.sentiment} />
                  </button>
                );
              })}
            </CardBody>
          </Card>
        </div>
      </div>

      <DefinitionsDialog open={defsOpen} onClose={() => setDefsOpen(false)} />
      <MonitorDialog tid={tid} uuid={openCall} onClose={() => setOpenCall(null)} call={openCall ? live.calls.get(openCall) : undefined} agent={openCall ? live.agents.get(live.calls.get(openCall)?.agent_extension ?? "") : undefined} onEvent={onEvent} />
    </div>
  );
}

const DEFINITIONS: Array<[string, string]> = [
  ["Waiting now", "Callers in a queue who have not reached a person yet, and the longest current wait."],
  ["Service level", "Share of today's queue calls answered within the queue's answer time (short abandons left out). Each queue's own goal marks its bar; 80% is a reference when it has none."],
  ["Answered today", "Queue calls a person answered since midnight, of all calls offered to queues."],
  ["Resolved by AI agents", "Conversations today that an AI agent finished without a person, from reports (refreshed every minute)."],
  ["Abandoned", "Callers who hung up while waiting in a queue. A queue over its abandon limit is flagged."],
  ["Below target", "From 10 contacts today, a queue under its service level goal or over its abandon limit. Supervisors see the banner at once."],
  ["On calls", "Calls of the queue that a person is talking on now (held calls included)."],
  ["Agents available", "Signed-in people free for the next call, of everyone signed in and not away."],
];

function DefinitionsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()} title="Definitions" description="How the numbers on this wallboard are counted. Counts start at midnight.">
      <dl className="space-y-3 text-[13px]">
        {DEFINITIONS.map(([k, v]) => (
          <div key={k}><dt className="font-semibold">{k}</dt><dd className="text-muted-fg">{v}</dd></div>
        ))}
      </dl>
    </Dialog>
  );
}

function Kpi({ label, value, sub, icon, tone }: { label: string; value: React.ReactNode; sub?: React.ReactNode; icon: React.ReactNode; tone: "success" | "warning" | "danger" | "info" | "neutral" | "ai" }) {
  const t = { success: "text-success bg-success/10", warning: "text-warning bg-warning/10", danger: "text-danger bg-danger/10", info: "text-info bg-info/10", neutral: "text-muted-fg bg-muted", ai: "text-ai bg-ai/10" }[tone];
  return (
    <div className="rounded-xl border border-border bg-card p-4 shadow-card">
      <div className="flex items-center justify-between">
        <span className="text-[12.5px] font-medium text-muted-fg">{label}</span>
        <span className={cn("flex h-7 w-7 items-center justify-center rounded-lg [&>svg]:h-4 [&>svg]:w-4", t)}>{icon}</span>
      </div>
      <div className="mt-2 text-[28px] font-semibold leading-none tracking-tight tabular">{value}</div>
      <div className="mt-2 text-[12px] text-muted-fg">{sub}</div>
    </div>
  );
}

/** Queues under their own targets, for supervisors: one line each, worst first, updated with the live feed. */
function TargetBanner({ items }: { items: Array<{ q: QueueStat; t: ReturnType<typeof queueTargets> }> }) {
  return (
    <div role="status" aria-live="polite" data-testid="target-banner" className="mb-4 flex gap-3 rounded-xl border border-danger/30 bg-danger/5 px-4 py-3 text-[13px]">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden />
      <div>
        <p className="font-semibold">{items.length === 1 ? "A queue is below its targets" : `${items.length} queues are below their targets`}</p>
        <ul className="mt-1 space-y-0.5">
          {items.map(({ q, t }) => (
            <li key={q.id ?? q.name}>
              <b className="font-medium">{q.name}</b>:{" "}
              {[
                t.below.includes("service_level") && t.serviceLevel !== null ? `service level ${t.serviceLevel}% (goal ${t.goal}%)` : null,
                t.below.includes("abandon") && t.abandonRate !== null ? `${t.abandonRate}% hung up waiting (limit ${t.limit}%)` : null,
              ].filter(Boolean).join("; ")}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** judged = false: the queue has no goal, so the bar is not coloured as good or bad (80% is only a reference mark). */
function SlaBar({ value, className, target = SLA_TARGET, judged = true }: { value: number | null; className?: string; target?: number; judged?: boolean }) {
  const tone = value === null ? "bg-st-offline" : !judged ? "bg-primary" : value >= target ? "bg-success" : value >= target - 10 ? "bg-warning" : "bg-danger";
  return (
    <span className={cn("relative block h-1.5 w-full overflow-hidden rounded-full bg-muted", className)} role="meter" aria-valuenow={value ?? 0} aria-valuemin={0} aria-valuemax={100} aria-label="Service level">
      <span className={cn("absolute inset-y-0 left-0 rounded-full transition-[width] duration-500", tone)} style={{ width: `${value ?? 0}%` }} />
      <span className="absolute inset-y-0 w-0.5 bg-fg/40" style={{ left: `${target}%` }} />
    </span>
  );
}

function AgentTile({ a, call, now, onOpen }: { a: LiveAgent; call?: LiveCall; now: number; onOpen: (uuid: string) => void }) {
  const onCall = !!call && (a.state === "busy" || a.state === "ringing");
  const canOpen = !!call && a.state === "busy";
  const body = (
    <>
      <div className="flex items-center gap-3">
        <div className="relative">
          <Avatar name={a.name} size={36} />
          <span className={cn("absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full ring-2 ring-card", STATE_META[a.state].dot)} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13.5px] font-medium">{a.name}</div>
          <div className="text-[12px] text-muted-fg">Ext {a.extension} · {a.handled} handled</div>
        </div>
      </div>
      <div className="mt-3 flex items-center justify-between gap-2">
        <StateChip state={a.state} />
        <span className="font-mono text-[12px] tabular text-muted-fg">{duration((now - a.since) / 1000)}</span>
      </div>
      {onCall && call && (
        <div className="mt-3 border-t border-border pt-2.5">
          <div className="truncate text-[12.5px]"><span className="text-muted-fg">With</span> <span className="font-medium">{call.caller_name ?? phone(call.caller_id_number)}</span></div>
          <div className="mt-1 flex items-center justify-between gap-2">
            <span className="truncate text-[12px] text-muted-fg">{call.topic ?? call.queue}</span>
            {a.state === "busy" && <SentimentBar score={call.sentiment} />}
          </div>
        </div>
      )}
    </>
  );
  const cls = cn("rounded-xl border bg-card p-3.5 text-left transition-all", a.state === "ringing" ? "border-st-ringing/50 animate-ring" : "border-border", a.state === "offline" && "opacity-60");
  return canOpen && call ? (
    <button className={cn(cls, "hover:border-primary/40 hover:shadow-pop")} onClick={() => onOpen(call.call_uuid)}>{body}</button>
  ) : (
    <div className={cls}>{body}</div>
  );
}

function MonitorDialog({ tid, uuid, call, agent, onClose, onEvent }: {
  tid: string;
  uuid: string | null;
  call?: LiveCall;
  agent?: LiveAgent;
  onClose: () => void;
  onEvent: (fn: (e: import("@server/events/types").Envelope) => void) => () => void;
}) {
  const [segs, setSegs] = useState<Segment[]>([]);
  const [sugs, setSugs] = useState<Suggestion[]>([]);
  const [mode, setMode] = useState<string | null>(null);
  const now = useNow();

  useEffect(() => {
    if (!uuid) return;
    setSegs([]);
    setSugs([]);
    setMode(null);
    api<{ transcript: Segment[]; suggestions: Suggestion[] }>(`/tenants/${tid}/live/calls/${uuid}`).then((d) => { setSegs(d.transcript); setSugs(d.suggestions); }).catch(() => {});
    return onEvent((e) => {
      const seg = segmentFrom(e);
      if (seg?.callId === uuid) setSegs((s) => [...s, seg.seg]);
      const sug = suggestionFrom(e);
      if (sug?.callId === uuid) setSugs((s) => [sug.sug, ...s.filter((x) => x.id !== sug.sug.id)]);
    });
  }, [uuid, tid]); // eslint-disable-line react-hooks/exhaustive-deps

  const transcript = useMemo(() => segs.slice(-14), [segs]);

  async function monitor(m: "listen" | "whisper" | "barge") {
    try {
      await post(`/tenants/${tid}/live/monitor`, { call_uuid: uuid, mode: m });
      setMode(m);
      toast.success(m === "listen" ? "Listening in. The agent and caller cannot hear you." : m === "whisper" ? "Whispering. Only the agent can hear you." : "Barged in. Everyone can hear you.");
    } catch (e) {
      toast.error(errorText(e));
    }
  }

  return (
    <Dialog
      open={!!uuid}
      onOpenChange={(v) => !v && onClose()}
      wide
      title={call ? `${call.caller_name ?? phone(call.caller_id_number)} with ${agent?.name ?? call.agent_extension ?? "queue"}` : "Call"}
      description={call ? `${call.queue ?? ""} · ${call.topic ?? ""} · ${call.state === "ended" ? "Call ended" : duration((now - (call.answered_at ?? call.started_at)) / 1000)}` : undefined}
      footer={
        call && call.state !== "ended" ? (
          <div className="flex w-full flex-wrap items-center gap-2">
            <span className="mr-auto text-[12px] text-muted-fg">{mode ? `Mode: ${mode}` : "Join the call"}</span>
            <Tip label="Hear the call without being heard"><Button variant={mode === "listen" ? "primary" : "secondary"} onClick={() => monitor("listen")}><Ear className="h-4 w-4" />Listen</Button></Tip>
            <Tip label="Speak to the agent only"><Button variant={mode === "whisper" ? "primary" : "secondary"} onClick={() => monitor("whisper")}><Volume2 className="h-4 w-4" />Whisper</Button></Tip>
            <Tip label="Join so everyone hears you"><Button variant={mode === "barge" ? "danger" : "outlineDanger"} onClick={() => monitor("barge")}><Megaphone className="h-4 w-4" />Barge</Button></Tip>
          </div>
        ) : undefined
      }
    >
      <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_220px]">
        <div>
          <div className="mb-2 flex items-center justify-between text-[12px] font-medium text-muted-fg">
            <span>Live transcript</span>
            {call && <SentimentBar score={call.sentiment} />}
          </div>
          <div className="h-[300px] space-y-2 overflow-y-auto rounded-xl border border-border bg-subtle p-3 scroll-thin">
            {transcript.length === 0 && <p className="py-10 text-center text-[13px] text-muted-fg">Waiting for speech…</p>}
            {transcript.map((s, i) => (
              <div key={i} className={cn("flex", s.speaker === "agent" ? "justify-end" : "justify-start")}>
                <div dir="auto" className={cn("max-w-[85%] rounded-xl px-3 py-2 text-[13px]", s.speaker === "agent" ? "bg-primary text-primary-fg" : "border border-border bg-card")}>{s.text}</div>
              </div>
            ))}
          </div>
        </div>
        <div>
          <div className="mb-2 text-[12px] font-medium text-muted-fg">AI suggestions shown to the agent</div>
          <div className="space-y-2">
            {sugs.length === 0 && <p className="text-[12.5px] text-muted-fg">None yet.</p>}
            {sugs.slice(0, 3).map((s) => (
              <div key={s.id} className="rounded-lg border border-border p-2.5">
                <div className="text-[12.5px] font-medium">{s.title}</div>
                <div className="mt-0.5 text-[12px] text-muted-fg">{s.text}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </Dialog>
  );
}

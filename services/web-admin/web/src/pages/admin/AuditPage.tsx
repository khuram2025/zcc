import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, Download, Eraser, FileClock, KeyRound, Search, ShieldAlert, ShieldCheck, ShieldQuestion, X } from "lucide-react";
import { toast } from "sonner";
import { api, errorText } from "@/lib/api";
import { tenantPath, useTenantId } from "@/lib/session";
import type { Page } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Avatar, EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { dateTime, relative } from "@/lib/format";

interface Entry {
  id: string; action: string; target: string | null; detail: Record<string, unknown>; at: string;
  actor_user_id: string | null; actor_name: string | null; seal_seq: string | null; row_hash: string | null;
}

interface Check {
  id: string; at: string; kind: "nightly" | "on_demand"; ok: boolean; checked: string; unsealed: string;
  first_bad_id: string | null; problem: string | null; head_seq: string | null; head_hash: string | null;
  runs_checked: string; runs_missing: string; missing_run_ids: string[];
}
interface Integrity { last_check: Check | null; last_nightly: Check | null; head: { seq: string; hash: string; sealed_at: string } | null; unsealed: number }

const LABEL: Record<string, string> = {
  "privacy.erase": "Erased a customer's data",
  "privacy.erase_preview": "Previewed a customer data erasure",
  "auth.login": "Signed in",
  "auth.password_changed": "Changed own password",
  "pbx.extension_created": "Created extension",
  "pbx.extension_updated": "Updated extension",
  "pbx.extension_deleted": "Deleted extension",
  "pbx.extension_password_reset": "Reset SIP password",
  "admin.user_created": "Added user",
  "admin.user_updated": "Updated user",
  "admin.user_deleted": "Deleted user",
  "admin.user_password_reset": "Reset user password",
  "ai.action.executed": "AI action ran",
  "ai.action.checked": "AI action checked (dry run)",
  "ai.action.replayed": "AI action repeated (no change)",
  "ai.action.refused": "AI action refused",
  "ai.action.failed": "AI action failed",
  "ai_agent.create": "Created AI agent",
  "ai_agent.save_draft": "Saved AI agent draft",
  "ai_agent.publish": "Published AI agent",
  "ai_agent.rollback": "Rolled back AI agent",
  "ai_agent.archive": "Archived AI agent",
  "audit.check.passed": "Audit check passed",
  "audit.check.failed": "Audit check found a problem",
  "audit.export": "Exported the audit log",
  "calls.export": "Exported calls",
};

const CATEGORIES = [
  { value: "all", label: "All activity" },
  { value: "ai", label: "AI agents and actions" },
  { value: "sign_in", label: "Sign-ins" },
  { value: "users", label: "Users and settings" },
  { value: "phone", label: "Phone system" },
  { value: "calls", label: "Calls and recordings" },
  { value: "audit", label: "Audit checks and exports" },
];

const OUTCOME_TONE: Record<string, "success" | "warning" | "danger" | "info" | "neutral"> = {
  executed: "neutral", checked: "neutral", replayed: "neutral", refused: "warning", failed: "danger",
};

const tool = (t: string | null) => (t ?? "").replace(/^action\//, "").replace(/_/g, " ");
const SKIP = new Set(["actor_user_id", "tool", "kind", "outcome", "args_sha256", "tool_call_id", "grant_id", "connection_id"]);

function summary(e: Entry) {
  const d = e.detail ?? {};
  if (e.action.startsWith("ai.action.")) {
    const parts: string[] = [];
    if (d.connector) parts.push(`system: ${String(d.connector)}`);
    if (d.record_id) parts.push(`record: ${String(d.record_id)}`);
    if (d.undo_of) parts.push(`undoes run ${String(d.undo_of).slice(0, 8)}…`);
    if (d.effect) parts.push(`policy: ${String(d.effect).replace(/_/g, " ")}`);
    if (Array.isArray(d.approvals) && d.approvals.length) parts.push(`approved by: ${d.approvals.join(", ")}`);
    if (d.caller_confirmed) parts.push("caller confirmed");
    if (d.conversation_id) parts.push(`conversation: ${String(d.conversation_id)}`);
    if (d.error) parts.push(`reason: ${String(d.error)}`);
    return parts.join(" · ");
  }
  return Object.entries(d).filter(([k]) => !SKIP.has(k)).map(([k, v]) => `${k.replace(/_/g, " ")}: ${Array.isArray(v) ? v.join(", ") : typeof v === "object" && v ? JSON.stringify(v) : String(v)}`).join(" · ");
}

function who(e: Entry) {
  if (e.actor_name) return { name: e.actor_name, sub: null as string | null };
  if (e.action.startsWith("ai.action.")) {
    const src = String(e.detail?.source ?? "");
    return { name: e.detail?.source === "person" ? "Supervisor" : "AI agent", sub: src && src !== "person" ? src : null };
  }
  if (e.action.startsWith("audit.check")) return { name: "Audit check", sub: null };
  return { name: e.actor_user_id ? "Removed user" : "Platform admin", sub: null };
}

const num = (s: string | number | null | undefined) => Number(s ?? 0).toLocaleString();

function IntegrityCard({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["audit", tid, "integrity"], queryFn: () => api<Integrity>(`/tenants/${tid}/audit/integrity`) });
  const check = useMutation({
    mutationFn: () => api<Check>(`/tenants/${tid}/audit/integrity/check`, { method: "POST" }),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: ["audit", tid] });
      if (c.ok) toast.success(`Audit log verified: ${num(c.checked)} entries unchanged`);
      else toast.error(c.problem ?? "The audit check found a problem");
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const c = q.data?.last_check ?? null;
  const tone = !c ? "neutral" : c.ok ? "success" : "danger";
  const Icon = !c ? ShieldQuestion : c.ok ? ShieldCheck : ShieldAlert;
  return (
    <Card className="mb-4" data-testid="audit-integrity">
      <div className="flex flex-wrap items-start gap-4 p-5" role="status">
        <span className={tone === "success" ? "rounded-xl bg-success/10 p-2.5 text-success" : tone === "danger" ? "rounded-xl bg-danger/10 p-2.5 text-danger" : "rounded-xl bg-muted p-2.5 text-muted-fg"}>
          <Icon className="h-5 w-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          {q.isLoading ? <Skeleton className="h-10 w-80" /> : (
            <>
              <div className="text-[15px] font-semibold">
                {!c ? "Not checked yet" : c.ok ? "No entry has been changed or removed" : "The audit check found a problem"}
              </div>
              <div className="mt-1 text-[13px] text-muted-fg">
                {!c ? "Entries are sealed into a tamper-evident chain within a minute. The full check runs every night." : (
                  <>
                    {c.ok ? `${num(c.checked)} entries verified` : c.problem}
                    {!c.ok && c.first_bad_id && <> (entry #{c.first_bad_id})</>}
                    {" · "}{num(c.runs_checked)} AI action runs checked{Number(c.runs_missing) > 0 && <span className="font-medium text-danger">, {num(c.runs_missing)} without an entry</span>}
                    {" · "}{c.kind === "nightly" ? "nightly check" : "checked on request"} {relative(c.at)}
                  </>
                )}
              </div>
              {q.data?.head && (
                <div className="mt-1 text-[12px] text-muted-fg">
                  Chain position {num(q.data.head.seq)}, fingerprint <span className="font-mono">{q.data.head.hash.slice(0, 16)}</span>
                  {q.data.unsealed > 0 && <> · {num(q.data.unsealed)} new entries waiting to be sealed</>}
                  {q.data.last_nightly && <> · last nightly check {relative(q.data.last_nightly.at)}</>}
                </div>
              )}
            </>
          )}
        </div>
        <Button variant="secondary" size="sm" loading={check.isPending} onClick={() => check.mutate()}>Check now</Button>
      </div>
    </Card>
  );
}

export function AuditPage() {
  const tid = useTenantId();
  const navigate = useNavigate();
  // ?q= opens the log filtered, e.g. from the Inbox's "What the AI used and did" (conversation/<id>).
  const [sp] = useSearchParams();
  const [text, setText] = useState(sp.get("q") ?? "");
  const [search, setSearch] = useState(sp.get("q") ?? "");
  const [category, setCategory] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const params = new URLSearchParams();
  if (search) params.set("q", search);
  if (category !== "all") params.set("category", category);
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  const qs = params.toString();
  const filtered = qs !== "";

  const query = useInfiniteQuery({
    queryKey: ["audit", tid, "list", qs],
    initialPageParam: "",
    queryFn: ({ pageParam }) => api<Page<Entry>>(`/tenants/${tid}/audit?limit=50${qs ? `&${qs}` : ""}${pageParam ? `&cursor=${pageParam}` : ""}`),
    getNextPageParam: (p) => p.next_cursor ?? undefined,
  });
  const rows = query.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader title="Audit log" description="Who did what, and when: people, AI agents and the copilot. Entries cannot be edited or deleted, and a nightly check proves it."
        actions={<>
          <Button variant="secondary" onClick={() => navigate(tenantPath(tid, "audit/security"))}><KeyRound className="size-4" /> Sign-in and access</Button>
          <Button variant="secondary" onClick={() => navigate(tenantPath(tid, "audit/privacy"))}><Eraser className="size-4" /> Customer data</Button>
          <Button variant="secondary" onClick={() => navigate(tenantPath(tid, "audit/system?tab=history"))}><Activity className="size-4" /> System and settings history</Button>
        </>} />
      <IntegrityCard tid={tid} />
      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
          <form className="relative w-full max-w-[16rem]" onSubmit={(e) => { e.preventDefault(); setSearch(text.trim()); }}>
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
            <Input value={text} onChange={(e) => setText(e.target.value)} onBlur={() => setSearch(text.trim())} placeholder="Person, action, record or conversation"
              className="h-8 pl-9 text-[13px]" aria-label="Search the audit log" />
          </form>
          <div className="w-52">
            <label htmlFor="audit-category" className="sr-only">Kind of activity</label>
            <Select id="audit-category" value={category} onValueChange={setCategory} className="h-8 text-[13px]" options={CATEGORIES} />
          </div>
          <label className="inline-flex items-center gap-1.5 text-[12.5px] text-muted-fg">From
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-8 w-[9.5rem] text-[13px]" aria-label="From date" />
          </label>
          <label className="inline-flex items-center gap-1.5 text-[12.5px] text-muted-fg">To
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="h-8 w-[9.5rem] text-[13px]" aria-label="To date" />
          </label>
          {filtered && <Button variant="ghost" size="sm" onClick={() => { setText(""); setSearch(""); setCategory("all"); setFrom(""); setTo(""); }}><X className="h-3.5 w-3.5" />Clear</Button>}
          <a href={`/api/v1/tenants/${tid}/audit?${qs}${qs ? "&" : ""}format=csv`} download
            className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-[13px] font-medium shadow-sm transition-colors hover:bg-muted"
            title="Download every entry that matches (up to 50,000) as CSV, with each entry's chain fingerprint">
            <Download className="h-3.5 w-3.5" />Export CSV
          </a>
        </div>
        {query.isLoading ? (
          <div className="space-y-2 p-5">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : rows.length === 0 ? (
          <EmptyState icon={<FileClock />} title={filtered ? "Nothing matches these filters" : "No activity yet"} />
        ) : (
          <Table>
            <thead><tr><Th>When</Th><Th>Who</Th><Th>Action</Th><Th>Target</Th><Th>Details</Th></tr></thead>
            <tbody>
              {rows.map((r) => {
                const w = who(r);
                const outcome = r.action.startsWith("ai.action.") ? String(r.detail?.outcome ?? r.action.slice(10)) : null;
                return (
                  <tr key={r.id} className="hover:bg-subtle/60">
                    <Td className="whitespace-nowrap tabular text-muted-fg">{dateTime(r.at)}</Td>
                    <Td>
                      <span className="inline-flex items-center gap-2 whitespace-nowrap">
                        <Avatar name={w.name} size={22} />
                        <span>{w.name}{w.sub && <span className="block text-[11.5px] text-muted-fg">{w.sub}</span>}</span>
                      </span>
                    </Td>
                    <Td className="whitespace-nowrap font-medium">
                      {LABEL[r.action] ?? r.action}
                      {outcome && <Badge tone={OUTCOME_TONE[outcome] ?? "neutral"} className="ml-2">{outcome}</Badge>}
                    </Td>
                    <Td>{r.target && <Badge className="font-mono">{r.target.startsWith("action/") ? tool(r.target) : r.target.replace(/^web_user\/(.{8}).*/, "user/$1…")}</Badge>}</Td>
                    <Td className="max-w-[420px] truncate text-[12.5px] text-muted-fg" title={summary(r)}>{summary(r)}</Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
        {query.hasNextPage && (
          <div className="flex justify-center border-t border-border p-3">
            <Button variant="ghost" loading={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>Load more</Button>
          </div>
        )}
      </Card>
    </div>
  );
}

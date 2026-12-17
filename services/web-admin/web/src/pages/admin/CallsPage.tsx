import { RecordingsLibrary } from "./RecordingsLibrary";
import { useSearchParams, useLocation } from "react-router-dom";
import { Clock3, Disc3, RefreshCw } from "lucide-react";
import { Metric } from "@/components/Insights";
import { selectRecords, summarizeRecords, type Outcome } from "@/lib/insights";
import { Fragment, useEffect, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { FileText, Lock, PhoneCall, PhoneIncoming, PhoneMissed, Play, Search, X } from "lucide-react";
import { api } from "@/lib/api";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import type { Cdr, Page } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tip } from "@/components/ui/tooltip";
import { CallDetail } from "@/components/CallDetail";
import { useServiceAvailable } from "@/lib/svc";
import { EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { dateTime, duration } from "@/lib/format";

const CAUSE: Record<string, string> = {
  NORMAL_CLEARING: "Completed",
  ORIGINATOR_CANCEL: "Caller hung up",
  NO_ANSWER: "No answer",
  USER_BUSY: "Busy",
  NO_USER_RESPONSE: "Not reachable",
  CALL_REJECTED: "Rejected",
  UNALLOCATED_NUMBER: "Number not found",
};

export function CallsPage() {
  const [params]=useSearchParams();
  const loc=useLocation();
  const number=typeof loc.state?.number==="string"?loc.state.number:"";
  if (params.get("view")==="recordings") return <RecordingsLibrary/>;
  return <CallList key={loc.key} number={number}/>;
}

/** Team call history. Recordings (view=recordings) have their own page: RecordingsLibrary. */
function CallList({number}:{number:string}) {
  const tid = useTenantId();
  const [filter,setFilter]=useState<Outcome>("all");
  const [from,setFrom]=useState("");
  const [to,setTo]=useState("");
  const [route,setRoute]=useState("");
  const [q, setQ] = useState(number);
  const [search,change]=useState(number);
  const [playing, setPlaying] = useState<string | null>(null);
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const admin = roles.has("tenant_admin");
  const privileged = admin || roles.has("supervisor") || roles.has("quality");
  const insights = useServiceAvailable("conv-intel");
  const query = useInfiniteQuery({
    queryKey: ["cdrs", tid, search],
    initialPageParam: "",
    queryFn: ({ pageParam }) => api<Page<Cdr>>(`/tenants/${tid}/cdrs?limit=50&q=${encodeURIComponent(search)}${pageParam ? `&cursor=${pageParam}` : ""}`),
    getNextPageParam: (p) => p.next_cursor ?? undefined,
  });
  const source = query.data?.pages.flatMap((p) => p.items) ?? [];
  const rows = selectRecords(source,filter,from,to,route);
  const stats=summarizeRecords(rows);
  const routes=[...new Set([route,...source.map(c=>c.route_tag||"Direct")].filter(Boolean))].sort();
  const unavailable=query.isPending||query.isError;
  const canPlay=me?.user.recording_playback_allowed===true;

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader title="Team call history" description="Explore team calls, outcomes and talk time. Open a conversation for available insights. Recorded calls are easiest to review under Recordings."
        actions={<Button variant="secondary" onClick={()=>void query.refetch()} loading={query.isFetching&&!query.isFetchingNextPage}><RefreshCw size={15}/>Refresh</Button>}/>
      <div className="zc-metrics">
        <Metric label="Calls in view" icon={PhoneCall} value={unavailable?"—":stats.total}/>
        <Metric label="Answer rate" icon={PhoneIncoming} tone="teal" value={unavailable||stats.rate==null?"—":stats.rate+"%"} note={unavailable?undefined:stats.answered+" answered"}/>
        <Metric label="Average talk" icon={Clock3} tone="amber" value={unavailable||stats.average==null?"—":duration(stats.average)}/>
        <Metric label="Recorded" icon={Disc3} tone="violet" value={unavailable?"—":stats.recorded}/>
      </div>
      <Card>
        <form
          className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-3"
          onSubmit={(e) => {
            e.preventDefault();
            setPlaying(null);
            change(q.trim());
          }}
        >
          <div className="relative w-full max-w-xs">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search a number" className="pl-9" aria-label="Search calls by number" />
          </div>
          <Button type="submit" variant="secondary">Search</Button>
          {<select className="zc-select" aria-label="Call outcome" value={filter} onChange={e=>{setFilter(e.target.value as Outcome);setPlaying(null)}}>
            <option value="all">All outcomes</option><option value="answered">Answered</option><option value="unanswered">Unanswered</option><option value="recordings">Recorded only</option>
          </select>}
          <select className="zc-select" aria-label="Call route" value={route} onChange={e=>{setRoute(e.target.value);setPlaying(null)}}><option value="">All routes</option>{routes.map(r=><option key={r}>{r}</option>)}</select>
          <label className="text-xs text-muted-fg">From <input className="zc-select" type="date" max={to||undefined} value={from} onChange={e=>{setFrom(e.target.value);setPlaying(null)}}/></label>
          <label className="text-xs text-muted-fg">To <input className="zc-select" type="date" min={from||undefined} value={to} onChange={e=>{setTo(e.target.value);setPlaying(null)}}/></label>
          {(q||search||from||to||route||filter!=="all") && <Button type="button" variant="ghost" onClick={() => { setQ("");setRoute("");setPlaying(null);setFrom("");setTo("");setFilter("all");change(""); }}>Reset</Button>}
        </form>
        <p className="px-5 py-3 text-xs text-muted-fg" aria-live="polite">Showing {rows.length} of {source.length} loaded calls. {query.hasNextPage?"Load more to include earlier calls.":""} Dates use your local time.</p>
        {query.isError && <div role="alert" className="p-5 text-danger">Call history unavailable. <button onClick={()=>void query.refetch()} className="underline">Retry</button></div>}
        {query.isLoading ? (
          <div className="space-y-2 p-5">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : query.isError&&!rows.length ? null : rows.length === 0 ? (
          <EmptyState icon={<PhoneCall />} title={source.length?"No matching calls in this selection":"No calls found"} description={query.hasNextPage?"Try loading more records or changing your filters.":"Change your search or date range."} />
        ) : (
          <Table>
            <thead><tr><Th>Started</Th><Th>From</Th><Th>To</Th><Th>Result</Th><Th className="text-right">Talk time</Th><Th className="text-right">Total</Th><Th>Route</Th><Th className="w-px text-right">Recording</Th></tr></thead>
            <tbody>
              {rows.map((c) => {
                const answered = !!c.answer_stamp;
                return (
                  <Fragment key={c.id}>
                  <tr className={playing === c.id ? "bg-subtle/60" : "hover:bg-subtle/60"}>
                    <Td className="whitespace-nowrap tabular text-muted-fg">{dateTime(c.start_stamp)}</Td>
                    <Td className="font-mono">{c.caller_id_number ?? "Unknown"}</Td>
                    <Td className="font-mono">{c.destination_number}</Td>
                    <Td>
                      <span className="inline-flex items-center gap-2">
                        {answered ? <PhoneIncoming className="h-4 w-4 text-success" /> : <PhoneMissed className="h-4 w-4 text-danger" />}
                        <span>{answered ? "Answered" : CAUSE[c.hangup_cause ?? ""] ?? c.hangup_cause ?? "Not answered"}</span>
                      </span>
                    </Td>
                    <Td className="text-right tabular">{answered ? duration(c.billsec) : "–"}</Td>
                    <Td className="text-right tabular text-muted-fg">{duration(c.duration)}</Td>
                    <Td>{c.route_tag ? <Badge>{c.route_tag}</Badge> : <span className="text-muted-fg">Direct</span>}</Td>
                    <Td className="text-right">
                      {c.recorded || (answered && insights) ? (
                        <Tip label={playing === c.id ? "Close" : c.recorded && canPlay ? "Play recording" : "See available call details"}>
                          <Button
                            variant={playing === c.id ? "secondary" : "ghost"}
                            size="sm"
                            aria-label={playing === c.id ? "Close call details" : `Open call from ${c.caller_id_number ?? "unknown"}`}
                            onClick={() => setPlaying((p) => (p === c.id ? null : c.id))}
                          >
                            {playing === c.id ? <X className="h-4 w-4" /> : c.recorded && canPlay ? <Play className="h-4 w-4" /> : <FileText className="h-4 w-4" />}
                            {playing === c.id ? "Close" : c.recorded && canPlay ? "Play" : "Details"}
                          </Button>
                        </Tip>
                      ) : (
                        <span className="whitespace-nowrap text-[12px] text-muted-fg">Not recorded</span>
                      )}
                    </Td>
                  </tr>
                  {playing === c.id && (
                    <tr className="bg-subtle/60">
                      <td colSpan={8} className="px-5 pb-3 pt-0">
                        <CallDetail
                          tid={tid}
                          callId={c.call_uuid}
                          audioSrc={c.recorded && canPlay ? `/api/v1/tenants/${tid}/cdrs/${c.id}/recording` : undefined}
                          fallbackSeconds={c.billsec}
                          privileged={privileged}
                          admin={admin}
                          autoPlay={c.recorded && canPlay}
                        />
                      </td>
                    </tr>
                  )}
                  </Fragment>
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

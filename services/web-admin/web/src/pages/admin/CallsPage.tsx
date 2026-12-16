import { DeleteRecordingDialog } from "@/components/DeleteRecordingDialog";
import { Trash2 } from "lucide-react";
import { ExampleReviews } from "@/components/AiCallReview";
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
  return <CallList key={loc.key} recordings={params.get("view")==="recordings"} number={number}/>;
}

function CallList({recordings,number}:{recordings:boolean;number:string}) {
  const tid = useTenantId();
  const [filter,setFilter]=useState<Outcome>(recordings?"recordings":"all");
  const [from,setFrom]=useState("");
  const [to,setTo]=useState("");
  const [route,setRoute]=useState("");
  const [q, setQ] = useState(number);
  const [search,change]=useState(number);
  const [startAudio,start] = useState(false);
  const [playing, setPlaying] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Cdr | null>(null);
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
  useEffect(()=>{
    if(recordings && query.hasNextPage && !query.isFetching && !query.isError && source.length<500) void query.fetchNextPage();
  },[recordings,query.hasNextPage,query.isFetching,query.isError,source.length,query.fetchNextPage]);
  const rows = selectRecords(source,filter,from,to,route);
  const stats=summarizeRecords(rows);
  const routes=[...new Set([route,...source.map(c=>c.route_tag||"Direct")].filter(Boolean))].sort();
  const unavailable=query.isPending||query.isError;
  const canPlay=me?.user.recording_playback_allowed===true;
  const canDelete = recordings && admin && canPlay && me?.user.recording_delete_allowed === true;

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      {canDelete && deleting && <DeleteRecordingDialog key={deleting.id} tid={tid} call={deleting} close={() => setDeleting(null)} />}
      <PageHeader title={recordings?"Recordings":"Team call history"} description={recordings?"Choose Play to listen, or open Transcript to review the call without starting audio. Playback is audited.":"Explore team calls, outcomes and talk time. Open a conversation for available insights."}
        actions={<Button variant="secondary" onClick={()=>void query.refetch()} loading={query.isFetching&&!query.isFetchingNextPage}><RefreshCw size={15}/>Refresh</Button>}/>
      <div className="zc-metrics">
        <Metric label="Calls in view" icon={PhoneCall} value={unavailable?"—":stats.total}/>
        <Metric label="Answer rate" icon={PhoneIncoming} tone="teal" value={unavailable||stats.rate==null?"—":stats.rate+"%"} note={unavailable?undefined:stats.answered+" answered"}/>
        <Metric label="Average talk" icon={Clock3} tone="amber" value={unavailable||stats.average==null?"—":duration(stats.average)}/>
        <Metric label="Recorded" icon={Disc3} tone="violet" value={unavailable?"—":stats.recorded}/>
      </div>
      {recordings&&canPlay&&privileged&&me?.user.extension==="1001"&&<ExampleReviews tid={tid}/>}
      {recordings&&me&&!canPlay&&<div role="status" className="mb-4 flex items-start gap-3 rounded-xl border border-warning/40 bg-warning/10 p-4 text-sm"><Lock size={17}/><div><strong>Playback is locked for {me.user.extension ? "extension "+me.user.extension : "this account"}</strong><p className="mt-1">Recording playback permission is required to listen and read transcripts. You can still search call details.</p></div></div>}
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
          {!recordings&&<select className="zc-select" aria-label="Call outcome" value={filter} onChange={e=>{setFilter(e.target.value as Outcome);setPlaying(null)}}>
            <option value="all">All outcomes</option><option value="answered">Answered</option><option value="unanswered">Unanswered</option><option value="recordings">Recorded only</option>
          </select>}
          <select className="zc-select" aria-label="Call route" value={route} onChange={e=>{setRoute(e.target.value);setPlaying(null)}}><option value="">All routes</option>{routes.map(r=><option key={r}>{r}</option>)}</select>
          <label className="text-xs text-muted-fg">From <input className="zc-select" type="date" max={to||undefined} value={from} onChange={e=>{setFrom(e.target.value);setPlaying(null)}}/></label>
          <label className="text-xs text-muted-fg">To <input className="zc-select" type="date" min={from||undefined} value={to} onChange={e=>{setTo(e.target.value);setPlaying(null)}}/></label>
          {(q||search||from||to||route||(!recordings&&filter!=="all")) && <Button type="button" variant="ghost" onClick={() => { setQ("");setRoute("");setPlaying(null);setFrom("");setTo("");setFilter(recordings?"recordings":"all");change(""); }}>Reset</Button>}
        </form>
        <p className="px-5 py-3 text-xs text-muted-fg" aria-live="polite">Showing {rows.length} of {source.length} loaded calls. {query.hasNextPage?"Load more to include earlier calls.":""} Dates use your local time.</p>
        {query.isError && <div role="alert" className="p-5 text-danger">Call history unavailable. <button onClick={()=>void query.refetch()} className="underline">Retry</button></div>}
        {query.isLoading ? (
          <div className="space-y-2 p-5">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : query.isError&&!rows.length ? null : rows.length === 0 ? (
          <EmptyState icon={<PhoneCall />} title={source.length?"No matching calls in this selection":"No calls found"} description={query.hasNextPage?"Try loading more records or changing your filters.":"Change your search or date range."} />
        ) : recordings ? (
          <div className="divide-y divide-border" data-testid="recording-library">
            {rows.map(c=><article key={c.id} className={playing===c.id?"bg-subtle/60":""}>
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="flex min-w-0 items-center gap-3">
                  {canPlay?<Button size="sm" aria-label={playing===c.id?"Close recording":"Play recording from "+(c.caller_id_number??"unknown")+" to "+c.destination_number+" at "+dateTime(c.start_stamp)} variant={playing===c.id?"secondary":"primary"} onClick={()=>{start(true);setPlaying(playing===c.id?null:c.id)}}>
                    {playing===c.id?<><X size={15}/>Close</>:<><Play size={15}/>Play</>}
                  </Button>:<span className="flex items-center gap-1.5 rounded-lg bg-muted px-3 py-2 text-xs text-muted-fg"><Lock size={14}/>Locked</span>}
                  <div className="min-w-0"><h3 className="truncate text-sm font-semibold">{c.caller_id_number??"Unknown"} → {c.destination_number}</h3>
                  <p className="mt-0.5 text-xs text-muted-fg">{dateTime(c.start_stamp)} · {c.route_tag||"Direct"}</p></div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="flex items-center gap-1.5 font-mono text-sm tabular"><Clock3 size={14}/>{duration(c.billsec)}</span>
                  {canPlay&&privileged&&<Button size="sm" variant="secondary" aria-expanded={playing===c.id} onClick={()=>{start(false);setPlaying(playing===c.id?null:c.id)}}><FileText size={14}/>{playing===c.id?"Hide review":"Transcript & analysis"}</Button>}
                  {canDelete && <Button size="sm" variant="outlineDanger" aria-label={`Delete recording for call #${c.id}`} onClick={() => { setPlaying(null); setDeleting(c); }}><Trash2 size={14}/>Delete</Button>}
                </div>
              </div>
              {canPlay&&playing===c.id&&<div className="px-3 pb-3"><CallDetail tid={tid} callId={c.call_uuid} audioSrc={"/api/v1/tenants/"+tid+"/cdrs/"+c.id+"/recording"} fallbackSeconds={c.billsec} privileged={privileged} admin={admin} autoPlay={startAudio}/></div>}
            </article>)}
          </div>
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

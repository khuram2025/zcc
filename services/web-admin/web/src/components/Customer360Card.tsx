import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bot, Building2, Clock, ExternalLink, Mail, MessageSquare, MessagesSquare, Phone, PhoneIncoming, PhoneMissed,
  PhoneOutgoing, Star, Undo2, UserRound,
} from "lucide-react";
import { toast } from "sonner";
import { ApiError } from "@/lib/api";
import { svc } from "@/lib/svc";
import { relative, dateTime, phone as fmtPhone } from "@/lib/format";
import { rolesIn, useMe } from "@/lib/session";
import { cn } from "@/lib/cn";
import { Skeleton } from "@/components/ui/misc";

/**
 * Customer 360 card, first version (build plan P1-08): who is calling, from ZenConnect's own data (channels:
 * profile, identities, last contact, open conversations, satisfaction, history) and the company's business
 * systems (integrations lookup: CRM and ERP slots). Every block names where its facts come from. Asked for
 * with the caller's number while the call rings, so it is on screen before the agent answers.
 */

interface Identity { kind: string; value: string }
interface TimelineItem {
  kind: "conversation" | "call"; at: string; conversation_id?: string; channel: string; status?: string; subject?: string;
  preview?: string; call_id?: string; direction?: string; number?: string; duration_sec?: number; answered?: boolean; ai_agent?: string;
}
export interface CustomerCard {
  customer: { id: string; display_name: string; language?: string; identities: Identity[]; created_at: string };
  last_contact: TimelineItem | null;
  open_conversations: Array<{ id: string; channel: string; status: string; subject?: string; queue_name?: string; created_at: string; last_message_at: string | null }>;
  satisfaction: { answers: number; average: number | null; last_score: number | null; last_at: string | null; last_channel?: string; opted_out_at: string | null };
  counts_90d: { conversations: number; calls: number };
  timeline: TimelineItem[];
  merges: number;
}
interface Contact { connection_id: string; connector: string; external_id: string; type: string; display_name: string; company?: string; email?: string; phone?: string; url?: string }
interface Lookup { matches: Contact[]; sources: Array<{ connection_id: string; connector: string; name: string; status: string; matches: number }> }
interface Manifest { id: string; name: string; category: string }
interface Merge { id: string; merged_id: string; merged_name?: string; identities: Identity[]; conversations: number; merged_at: string; unmerged_at: string | null }

const CHANNEL: Record<string, string> = {
  voice: "Phone", chat: "Web chat", whatsapp: "WhatsApp", email: "E-mail", sms: "SMS", messenger: "Messenger", instagram: "Instagram", telegram: "Telegram",
};
const LANG: Record<string, string> = { ar: "Arabic", en: "English", fr: "French", ur: "Urdu", hi: "Hindi" };

/** Where a block of facts comes from. */
function Source({ children }: { children: React.ReactNode }) {
  return <span className="ml-auto shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10.5px] font-medium normal-case tracking-normal text-muted-fg" data-testid="source">{children}</span>;
}

function Block({ title, source, children }: { title: string; source: string; children: React.ReactNode }) {
  return (
    <section className="border-t border-border pt-3">
      <h4 className="mb-1.5 flex items-center gap-2 text-[11.5px] font-semibold uppercase tracking-wide text-muted-fg">{title}<Source>{source}</Source></h4>
      {children}
    </section>
  );
}

const usable = (n: string | null | undefined) => !!n && /^\+?\d{6,16}$/.test(n.replace(/[\s-]/g, ""));

export function Customer360Card({ tid, number, compact = false }: { tid: string; number: string | null | undefined; compact?: boolean }) {
  const me = useMe();
  const sup = rolesIn(me.data).has("supervisor") || rolesIn(me.data).has("tenant_admin");
  const qc = useQueryClient();
  const p = (number ?? "").replace(/[\s-]/g, "");
  const ok = usable(p);
  const card = useQuery({
    queryKey: ["channels", tid, "card", p],
    queryFn: async () => {
      try {
        return await svc<CustomerCard>("channels", `tenants/${tid}/customers/card?phone=${encodeURIComponent(p)}&timeline=${compact ? 3 : 6}`);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null; // nobody with this number yet
        throw e;
      }
    },
    enabled: ok,
    retry: false,
    staleTime: 15_000,
  });
  // Business systems: optional, so a failure only empties their slots.
  const lookup = useQuery({
    queryKey: ["integrations", tid, "lookup", p],
    queryFn: () => svc<Lookup>("integrations", `tenants/${tid}/integrations/lookup?phone=${encodeURIComponent(p)}`),
    enabled: ok && !compact,
    retry: false,
    staleTime: 60_000,
  });
  const connectors = useQuery({
    queryKey: ["integrations", "connectors"],
    queryFn: () => svc<{ items: Manifest[] }>("integrations", "integrations/connectors"),
    enabled: ok && !compact,
    retry: false,
    staleTime: 600_000,
  });
  const category = useMemo(() => new Map((connectors.data?.items ?? []).map((m) => [m.id, m])), [connectors.data]);
  const merges = useQuery({
    queryKey: ["channels", tid, "merges", card.data?.customer.id],
    queryFn: () => svc<{ items: Merge[] }>("channels", `tenants/${tid}/customers/${card.data!.customer.id}/merges`),
    enabled: sup && !compact && !!card.data && card.data.merges > 0,
    retry: false,
  });
  const unmerge = useMutation({
    mutationFn: (m: Merge) => svc("channels", `tenants/${tid}/customers/${card.data!.customer.id}/unmerge`, { method: "POST", body: { merge_id: m.id } }),
    onSuccess: () => {
      toast.success("Merge undone. The other profile has its own history again.");
      void qc.invalidateQueries({ queryKey: ["channels", tid] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.title : "Could not undo the merge"),
  });
  const [showAll, setShowAll] = useState(false);

  if (!ok) {
    return <p className="text-[12.5px] text-muted-fg" data-testid="c360-none">No caller number on this call, so there is no customer card.</p>;
  }
  if (card.isLoading) return <Skeleton className="h-28" />;
  if (card.isError) return <p className="text-[12.5px] text-muted-fg" data-testid="c360-error">Customer details are not available right now.</p>;
  const c = card.data;

  const crm = (lookup.data?.matches ?? []).filter((m) => category.get(m.connector)?.category === "crm");
  const erp = (lookup.data?.matches ?? []).filter((m) => category.get(m.connector)?.category === "erp");
  const other = (lookup.data?.matches ?? []).filter((m) => !["crm", "erp"].includes(category.get(m.connector)?.category ?? ""));
  const systems = (lookup.data?.sources ?? []);
  const hasCat = (cat: string) => systems.some((s) => category.get(s.connector)?.category === cat);
  const slot = (title: string, cat: string, items: Contact[]) => (
    <div className="space-y-1.5" data-testid={`c360-${cat}`}>
      <div className="flex items-center gap-2 text-[12px] font-medium">{title}</div>
      {lookup.isLoading ? <Skeleton className="h-8" /> : items.length > 0 ? items.slice(0, 2).map((m) => (
        <div key={m.connection_id + m.external_id} className="flex items-start gap-2 rounded-lg border border-border p-2 text-[12.5px]">
          <Building2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-fg" aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium">{m.display_name}{m.company ? ` · ${m.company}` : ""}</div>
            <div className="truncate text-[11.5px] text-muted-fg">{m.type}{m.email ? ` · ${m.email}` : ""}</div>
          </div>
          <Source>{category.get(m.connector)?.name ?? m.connector}</Source>
          {m.url && <a href={m.url} target="_blank" rel="noreferrer noopener" className="text-primary" aria-label={`Open ${m.display_name} in ${category.get(m.connector)?.name ?? m.connector}`}><ExternalLink className="h-3.5 w-3.5" /></a>}
        </div>
      )) : <p className="text-[12px] text-muted-fg">{hasCat(cat) ? "No record for this number." : `No ${title} connected.`}</p>}
    </div>
  );

  if (!c) {
    return (
      <div className="space-y-3 text-[13px]" data-testid="c360">
        <div className="flex items-center gap-2"><UserRound className="h-4 w-4 text-muted-fg" aria-hidden /><span className="font-medium">New caller</span><Source>ZenConnect</Source></div>
        <p className="text-[12.5px] text-muted-fg" data-testid="c360-new">No earlier calls, chats or e-mails from {fmtPhone(p)}.</p>
        {!compact && <Block title="Business systems" source="Integrations">{slot("CRM", "crm", crm)}{slot("ERP", "erp", erp)}</Block>}
      </div>
    );
  }

  const s = c.satisfaction;
  const lc = c.last_contact;
  const ids = c.customer.identities.filter((i) => i.kind !== "web_visitor");
  const items = showAll ? c.timeline : c.timeline.slice(0, compact ? 3 : 4);
  return (
    <div className="space-y-3 text-[13px]" data-testid="c360">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold" data-testid="c360-name">{c.customer.display_name || fmtPhone(p)}</div>
          <div className="text-[12px] text-muted-fg">
            {c.customer.language ? `Speaks ${LANG[c.customer.language] ?? c.customer.language} · ` : ""}customer since {new Date(c.customer.created_at).toLocaleDateString("en-GB", { month: "short", year: "numeric" })}
          </div>
        </div>
        <Source>ZenConnect</Source>
      </div>
      {ids.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label="Ways to reach this customer">
          {ids.map((i) => (
            <li key={i.kind + i.value} className="inline-flex max-w-full items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[11.5px]">
              {i.kind === "phone" ? <Phone className="h-3 w-3" aria-hidden /> : i.kind === "email" ? <Mail className="h-3 w-3" aria-hidden /> : <MessageSquare className="h-3 w-3" aria-hidden />}
              <span className="truncate">{i.kind === "phone" ? fmtPhone(i.value) : i.kind === "email" ? i.value : `${CHANNEL[i.kind] ?? i.kind} user`}</span>
            </li>
          ))}
        </ul>
      )}

      <dl className="grid grid-cols-2 gap-2" data-testid="c360-facts">
        <div className="rounded-lg bg-muted/60 p-2">
          <dt className="flex items-center gap-1 text-[11px] text-muted-fg"><Clock className="h-3 w-3" aria-hidden />Last contact</dt>
          <dd className="mt-0.5 text-[12.5px] font-medium" title={lc ? dateTime(lc.at) : undefined}>{lc ? `${relative(lc.at)} · ${lc.kind === "call" ? "call" : CHANNEL[lc.channel] ?? lc.channel}` : "None"}</dd>
        </div>
        <div className="rounded-lg bg-muted/60 p-2">
          <dt className="flex items-center gap-1 text-[11px] text-muted-fg"><Star className="h-3 w-3" aria-hidden />Satisfaction</dt>
          <dd className="mt-0.5 text-[12.5px] font-medium" data-testid="c360-csat">
            {s.average != null ? `${s.average.toFixed(1)} of 5 · ${s.answers} answer${s.answers === 1 ? "" : "s"}` : "No answers yet"}
          </dd>
          {s.opted_out_at && <dd className="text-[11px] text-muted-fg">Asked not to be surveyed</dd>}
        </div>
        <div className="rounded-lg bg-muted/60 p-2">
          <dt className="flex items-center gap-1 text-[11px] text-muted-fg"><MessagesSquare className="h-3 w-3" aria-hidden />Open</dt>
          <dd className="mt-0.5 text-[12.5px] font-medium">{c.open_conversations.length ? `${c.open_conversations.length} conversation${c.open_conversations.length === 1 ? "" : "s"}` : "Nothing open"}</dd>
        </div>
        <div className="rounded-lg bg-muted/60 p-2">
          <dt className="flex items-center gap-1 text-[11px] text-muted-fg"><Phone className="h-3 w-3" aria-hidden />Last 90 days</dt>
          <dd className="mt-0.5 text-[12.5px] font-medium">{c.counts_90d.calls} calls · {c.counts_90d.conversations} messages</dd>
        </div>
      </dl>

      {c.open_conversations.length > 0 && !compact && (
        <Block title="Open conversations" source="Channels">
          <ul className="space-y-1">
            {c.open_conversations.slice(0, 3).map((o) => (
              <li key={o.id} className="flex items-center gap-2 text-[12.5px]">
                <span className="font-medium">{CHANNEL[o.channel] ?? o.channel}</span>
                <span className="min-w-0 flex-1 truncate text-muted-fg">{o.subject || o.queue_name || o.status}</span>
                <span className="shrink-0 text-[11px] text-muted-fg">{relative(o.last_message_at ?? o.created_at)}</span>
              </li>
            ))}
          </ul>
        </Block>
      )}

      {items.length > 0 && (
        <Block title="Recent history" source="Calls and channels">
          <ol className="space-y-1.5" data-testid="c360-history">
            {items.map((t, i) => {
              const I = t.kind === "call" ? (t.answered === false ? PhoneMissed : t.direction === "out" ? PhoneOutgoing : PhoneIncoming) : MessageSquare;
              return (
                <li key={i} className="flex items-start gap-2 text-[12.5px]">
                  <I className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-fg" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <div className="truncate">
                      {t.kind === "call" ? `${t.answered === false ? "Missed call" : t.direction === "out" ? "Call out" : "Call in"}${t.duration_sec ? ` · ${Math.max(1, Math.round(t.duration_sec / 60))} min` : ""}` : (t.subject || CHANNEL[t.channel] || t.channel)}
                      {t.ai_agent && <span className="ml-1.5 inline-flex items-center gap-0.5 text-[11px] text-muted-fg"><Bot className="h-3 w-3" aria-hidden />{t.ai_agent}</span>}
                    </div>
                    {t.preview && !compact && <div className="truncate text-[11.5px] text-muted-fg">{t.preview}</div>}
                  </div>
                  <span className="shrink-0 text-[11px] text-muted-fg" title={dateTime(t.at)}>{relative(t.at)}</span>
                </li>
              );
            })}
          </ol>
          {!compact && c.timeline.length > 4 && (
            <button type="button" className="mt-1 text-[12px] font-medium text-primary hover:underline" onClick={() => setShowAll((v) => !v)}>
              {showAll ? "Show less" : `Show ${c.timeline.length - 4} more`}
            </button>
          )}
        </Block>
      )}

      {!compact && (
        <Block title="Business systems" source="Integrations">
          <div className="space-y-2.5">
            {slot("CRM", "crm", crm)}
            {slot("ERP", "erp", erp)}
            {other.length > 0 && slot("Other systems", "other", other)}
          </div>
        </Block>
      )}

      {sup && !compact && c.merges > 0 && (
        <Block title="Merged profiles" source="Channels">
          <ul className="space-y-1.5" data-testid="c360-merges">
            {(merges.data?.items ?? []).filter((m) => !m.unmerged_at).map((m) => (
              <li key={m.id} className="flex items-center gap-2 text-[12.5px]">
                <span className="min-w-0 flex-1 truncate">{m.merged_name || "Customer"} · {m.identities.map((i) => i.value).join(", ") || "no identities"}</span>
                <button type="button" disabled={unmerge.isPending}
                  className={cn("inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] font-medium text-primary hover:bg-primary/10", unmerge.isPending && "opacity-60")}
                  onClick={() => unmerge.mutate(m)}>
                  <Undo2 className="h-3.5 w-3.5" aria-hidden />Undo merge
                </button>
              </li>
            ))}
          </ul>
        </Block>
      )}
    </div>
  );
}

import { Bot, Radio } from "lucide-react";
import { useAiAgentsLive, type AiAgentsLive } from "@/lib/aiAgents";
import { useTenantId } from "@/lib/session";
import { PageHeader } from "@/components/ui/misc";
import { DataTable, KpiTile, StatusPill, type Column } from "@/components/ds";

const LANG: Record<string, string> = { ar: "Arabic", en: "English" };
const language = (code: string) => LANG[code.split("-")[0]!.toLowerCase()] ?? code;

/**
 * AI agents (build plan P0-03 menu entry; the full page with the AI team table, tiles and the agent
 * builder is P2-01 to P2-03). For now: the live count, and each AI agent with the calls it has now.
 */
export function AiAgentsPage() {
  const tid = useTenantId();
  const q = useAiAgentsLive(tid);
  const d = q.data;
  const columns: Array<Column<AiAgentsLive["agents"][number]>> = [
    {
      key: "name", header: "AI agent", sort: (a) => a.name,
      cell: (a) => (
        <span className="flex items-center gap-2 font-medium">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ai/10 text-ai" aria-hidden><Bot className="h-4 w-4" /></span>
          {a.name}
        </span>
      ),
    },
    { key: "languages", header: "Languages", cell: (a) => a.languages.map(language).join(", ") || "Not set", priority: 2 },
    {
      key: "live", header: "Live now", align: "right", sort: (a) => a.live,
      cell: (a) => (a.live > 0 ? <StatusPill tone="ai" pulse>{a.live} live</StatusPill> : <span className="text-muted-fg">Idle</span>),
    },
  ];
  return (
    <div className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6">
      <PageHeader title="AI agents" description="AI agents answering calls for your contact center, and the calls they are on now." />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <KpiTile label="Live AI calls" value={d?.live ?? null} icon={<Radio />} loading={q.isLoading}
          hint={d?.source === "unavailable" ? "The voice agent is not answering" : d?.source === "demo" ? "Demo company" : undefined} />
        <KpiTile label="AI agents" value={d ? d.agents.length : null} icon={<Bot />} loading={q.isLoading} />
      </div>
      <div className="mt-5">
        <DataTable
          caption="AI agents and their live calls"
          columns={columns}
          rows={d?.agents ?? []}
          rowKey={(a) => a.id}
          initialSort={{ key: "live", dir: "desc" }}
          empty={q.isError ? "AI agents could not be loaded. Try again in a moment." : q.isLoading ? "Loading AI agents" : "No AI agents yet"}
        />
      </div>
    </div>
  );
}

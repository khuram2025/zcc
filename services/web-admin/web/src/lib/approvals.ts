import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { svc, useServiceAvailable } from "@/lib/svc";

/**
 * Actions waiting for a person's approval (build plan P3-04, ADR 0023 section 4). Today they come from the
 * voice agent: an AI call holds a tool call until a supervisor approves or refuses it; with no answer in
 * `timeout_s` the action does not run and the caller goes to a person. Read from GET voice/sessions
 * (pending_approvals per live session) every 2 seconds while a screen shows them.
 */
export interface Approval {
  key: string;
  session_id: string;
  call_id: string;
  agent_name: string;
  caller_number: string | null;
  language: string | null;
  approval_id: string;
  tool: string;
  arguments: Record<string, unknown>;
  reasons: string[];
  approver_roles: string[];
  requested_at: string | null;
  timeout_s: number | null;
}

interface Session {
  session_id: string; call_id: string; agent_name: string; caller_number?: string | null; language?: string | null;
  pending_approvals?: Array<{ approval_id: string; tool: string; arguments?: Record<string, unknown>; reasons?: string[]; approver_roles?: string[]; requested_at?: string; timeout_s?: number }>;
}

export function useApprovals(tid: string | undefined) {
  const voice = useServiceAvailable("voice-agent");
  return useQuery({
    queryKey: ["approvals", tid],
    enabled: !!tid && voice,
    refetchInterval: 2000,
    retry: false,
    queryFn: async (): Promise<Approval[]> => {
      const r = await svc<{ items: Session[] }>("voice-agent", `tenants/${tid}/voice/sessions`);
      return r.items.flatMap((s) => (s.pending_approvals ?? []).map((a) => ({
        key: `${s.session_id}/${a.approval_id}`,
        session_id: s.session_id, call_id: s.call_id, agent_name: s.agent_name, caller_number: s.caller_number ?? null, language: s.language ?? null,
        approval_id: a.approval_id, tool: a.tool, arguments: a.arguments ?? {}, reasons: a.reasons ?? [], approver_roles: a.approver_roles ?? ["supervisor"],
        requested_at: a.requested_at ?? null, timeout_s: a.timeout_s ?? null,
      }))).sort((x, y) => (x.requested_at ?? "").localeCompare(y.requested_at ?? ""));
    },
  });
}

export function useDecide(tid: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ a, approved }: { a: Approval; approved: boolean }) =>
      svc("voice-agent", `tenants/${tid}/voice/sessions/${a.session_id}/approvals/${encodeURIComponent(a.approval_id)}`, { method: "POST", body: { approved } }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["approvals", tid] }),
  });
}

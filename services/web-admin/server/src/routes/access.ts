import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant, type Role } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { csvCell } from "./users-bulk.js";

// The access report (build plan P6-05, ADR 0035 section 5): who in a company can do what. Each person's roles map to
// the console's capabilities below, plus what is set per person (recording playback and deletion, two-step sign-in,
// queues) and the company's API keys. server/test/access.test.ts calls each capability's probe as every role and
// fails when the table and the routes disagree, so the report stays true when a route's roles change.

export interface Capability {
  key: string;
  label: string;
  roles: Role[];
  /** A request that needs exactly this capability: allowed unless 403. ":tid" is the company. */
  probe: { method: "GET" | "POST" | "PUT"; url: string; body?: unknown };
}

export const CAPABILITIES: Capability[] = [
  { key: "people_and_security", label: "Add people, give roles, set sign-in rules", roles: ["tenant_admin"],
    probe: { method: "GET", url: "/tenants/:tid/security" } },
  { key: "phone_system", label: "Change extensions, lines, routing and IVRs", roles: ["tenant_admin"],
    probe: { method: "POST", url: "/tenants/:tid/extensions", body: {} } },
  { key: "audit_log", label: "Read the audit log", roles: ["tenant_admin"],
    probe: { method: "GET", url: "/tenants/:tid/audit" } },
  { key: "customer_data", label: "Erase customer data, set retention", roles: ["tenant_admin"],
    probe: { method: "GET", url: "/tenants/:tid/privacy/requests" } },
  { key: "view_setup", label: "See extensions and lines", roles: ["tenant_admin", "supervisor"],
    probe: { method: "GET", url: "/tenants/:tid/extensions" } },
  { key: "analytics", label: "Call analytics and team call history", roles: ["tenant_admin", "supervisor"],
    probe: { method: "GET", url: "/tenants/:tid/analytics/calls/summary" } },
  { key: "coaching", label: "Coach agents, review their calls", roles: ["tenant_admin", "supervisor"],
    probe: { method: "GET", url: "/tenants/:tid/coaching/moments" } },
  { key: "live", label: "Watch live calls and queues", roles: ["tenant_admin", "supervisor", "agent"],
    probe: { method: "GET", url: "/tenants/:tid/live/snapshot" } },
  { key: "agent_desktop", label: "Take queue calls and chats", roles: ["tenant_admin", "supervisor", "agent"],
    probe: { method: "PUT", url: "/tenants/:tid/agent/state", body: {} } },
  { key: "phone", label: "Calls, voicemail, team chat and meetings", roles: ["tenant_admin", "supervisor", "agent", "developer"],
    probe: { method: "GET", url: "/tenants/:tid/directory" } },
  { key: "api_keys", label: "Create API keys, connect other systems", roles: ["tenant_admin", "developer"],
    probe: { method: "GET", url: "/tenants/:tid/api-keys" } },
];

const ROLE_NAME: Record<Role, string> = {
  platform_admin: "System administrator", tenant_admin: "Administrator", supervisor: "Supervisor", agent: "Agent", developer: "Developer",
};

interface Person {
  id: string; email: string; display_name: string; roles: Role[]; disabled: boolean; last_login_at: string | null;
  extension: string | null; mfa_enabled: boolean; sso: boolean; recording_playback: boolean; recording_delete: boolean;
  member_of: string[]; supervisor_of: string[];
}

export async function accessRoutes(api: FastifyInstance, ctx: Ctx) {
  const load = (tid: string, actor: string, format: "json" | "csv") => ctx.db.tenant(tid, async (c) => {
    const people = (await c.query<Person>(
      `SELECT u.id, u.email, u.display_name, u.roles, u.disabled, u.last_login_at, s.username AS extension,
              EXISTS (SELECT 1 FROM auth_mfa m WHERE m.user_id = u.id AND m.confirmed_at IS NOT NULL) AS mfa_enabled,
              EXISTS (SELECT 1 FROM auth_sso_identities i WHERE i.user_id = u.id) AS sso,
              u.recording_playback_allowed AS recording_playback,
              (u.recording_playback_allowed AND u.recording_delete_allowed AND 'tenant_admin' = ANY (u.roles)) AS recording_delete,
              coalesce((SELECT array_agg(q.display_name ORDER BY q.number)
                          FROM acd_agents a JOIN acd_queue_members qm ON qm.agent_id = a.id JOIN acd_queues q ON q.id = qm.queue_id
                         WHERE a.user_id = u.id OR (u.sip_subscriber_id IS NOT NULL AND a.sip_subscriber_id = u.sip_subscriber_id)), '{}') AS member_of,
              coalesce((SELECT array_agg(q.display_name ORDER BY q.number) FROM acd_queues q
                         WHERE s.username IS NOT NULL AND s.username = ANY (q.supervisor_extensions)), '{}') AS supervisor_of
         FROM web_users u LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
        ORDER BY u.disabled, u.display_name`)).rows;
    const keys = (await c.query(
      `SELECT k.name, k.scopes, k.created_at, k.expires_at, k.last_used_at, k.revoked_at, u.email AS created_by
         FROM api_keys k LEFT JOIN web_users u ON u.id = k.created_by ORDER BY k.revoked_at NULLS FIRST, k.created_at`)).rows;
    const policy = (await c.query("SELECT require_for_admins FROM auth_mfa_policy WHERE tenant_id = $1", [tid])).rows[0];
    await audit(c, tid, actor, "security.access_report", `tenant/${tid}`, { format, people: people.length });
    return { people, keys, mfaRequired: policy?.require_for_admins === true };
  });

  const can = (p: Person) => CAPABILITIES.filter((cap) => !p.disabled && p.roles.some((r) => cap.roles.includes(r))).map((cap) => cap.key);

  api.get<{ Params: { tid: string } }>("/tenants/:tid/access-report", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const r = await load(tid, principal.id, "json");
    return {
      generated_at: new Date().toISOString(),
      capabilities: CAPABILITIES.map(({ key, label, roles }) => ({ key, label, roles })),
      mfa_required_for_admins: r.mfaRequired,
      people: r.people.map((p) => ({ ...p, can: can(p) })),
      api_keys: r.keys,
      notes: [
        "System administrators of the appliance can act in this company with every role; they are not listed here.",
        "Supervisors and agents see the queues of the whole company; queue-scoped roles are not in this version.",
      ],
    };
  });

  api.get<{ Params: { tid: string } }>("/tenants/:tid/access-report.csv", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const r = await load(tid, principal.id, "csv");
    const head = ["name", "email", "roles", "status", "two_step_sign_in", "single_sign_on", "last_sign_in", "extension", "queues", "supervises",
      "recording_playback", "recording_delete", ...CAPABILITIES.map((cap) => cap.label)];
    const lines = [head.map(csvCell).join(",")];
    for (const p of r.people) {
      const has = new Set(can(p));
      lines.push([
        p.display_name, p.email, p.roles.map((x) => ROLE_NAME[x] ?? x).join("; "), p.disabled ? "disabled" : "active",
        p.mfa_enabled ? "on" : "off", p.sso ? "yes" : "no", p.last_login_at ? new Date(p.last_login_at).toISOString() : "", p.extension ?? "",
        p.member_of.join("; "), p.supervisor_of.join("; "), p.recording_playback && !p.disabled ? "yes" : "no", p.recording_delete && !p.disabled ? "yes" : "no",
        ...CAPABILITIES.map((cap) => (has.has(cap.key) ? "yes" : "no")),
      ].map(csvCell).join(","));
    }
    for (const k of r.keys) {
      lines.push([`API key: ${k.name}`, k.created_by ?? "", (k.scopes as string[]).join("; "), k.revoked_at ? "revoked" : k.expires_at && new Date(k.expires_at) < new Date() ? "expired" : "active",
        "", "", k.last_used_at ? new Date(k.last_used_at).toISOString() : ""].map(csvCell).join(","));
    }
    return reply
      .type("text/csv; charset=utf-8")
      .header("content-disposition", 'attachment; filename="access-report.csv"')
      .header("cache-control", "no-store")
      .send("﻿" + lines.join("\r\n") + "\r\n");
  });
}

import { recordedSql } from "../lib/recording-status.js";
import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { decodeCursor, encodeCursor, limitOf } from "../lib/audit.js";

type P = { Params: { tid: string } };
type Q = { Querystring: { limit?: string; cursor?: string; q?: string; direction?: string } };

// FreeSWITCH can end a call in a named routing step. Present the dialled
// number for these calls while retaining the original value for diagnostics.
const displayDestination = `CASE WHEN c.destination_number ~ '^(zc_|zxd_[0-9]+$|zx_cause$)'
  THEN coalesce(nullif(r.destination_number, ''), c.destination_number) ELSE c.destination_number END`;
const callsWithReport = `FROM cdrs c LEFT JOIN rpt_calls r ON r.tenant_id=c.tenant_id AND r.call_id=c.call_uuid::text`;

export async function tenantRoutes(api: FastifyInstance, ctx: Ctx) {
  // Overview: tenant, counts, and today's call stats from CDRs.
  api.get<P>("/tenants/:tid/overview", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor", "developer"]);
    return ctx.db.tenant(tid, async (c) => {
      const t = await c.query("SELECT id, slug, name, sip_domain, created_at FROM tenants WHERE id = $1", [tid]);
      const counts = await c.query(
        `SELECT (SELECT count(*) FROM sip_subscribers)::int AS extensions,
                (SELECT count(*) FROM web_users)::int AS users,
                (SELECT count(*) FROM web_users WHERE 'agent' = ANY(roles))::int AS agents`,
      );
      const today = await c.query(
        `SELECT count(*)::int AS calls,
                count(answer_stamp)::int AS answered,
                coalesce(round(avg(billsec) FILTER (WHERE answer_stamp IS NOT NULL)), 0)::int AS avg_talk_seconds,
                coalesce(sum(billsec), 0)::int AS talk_seconds
           FROM cdrs WHERE start_stamp >= date_trunc('day', now())`,
      );
      const hourly = await c.query(
        `SELECT extract(hour FROM h)::int AS hour, count(c.id)::int AS calls
           FROM generate_series(date_trunc('hour', now()) - interval '23 hours', date_trunc('hour', now()), interval '1 hour') h
           LEFT JOIN cdrs c ON c.start_stamp >= h AND c.start_stamp < h + interval '1 hour'
          GROUP BY h ORDER BY h`,
      );
      const recent = await c.query(
        `SELECT c.id::text, c.caller_id_number, ${displayDestination} AS destination_number, c.start_stamp,
                c.billsec, c.hangup_cause, c.answer_stamp IS NOT NULL AS answered
           ${callsWithReport} ORDER BY c.start_stamp DESC LIMIT 6`,
      );
      return { tenant: t.rows[0], counts: counts.rows[0], today: today.rows[0], hourly: hourly.rows, recent_calls: recent.rows };
    });
  });

  // Call history (read-only: cdrs are written by the PBX as zen_cdr).
  api.get<P & Q>("/tenants/:tid/cdrs", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    const limit = limitOf(req.query.limit);
    const cursor = decodeCursor(req.query.cursor);
    const q = (req.query.q ?? "").trim();
    const r = await ctx.db.tenant(tid, (c) =>
      c.query(
        `SELECT c.id::text, c.call_uuid, c.caller_id_number, ${displayDestination} AS destination_number,
                c.destination_number AS raw_destination, c.context, c.start_stamp, c.answer_stamp,
                c.end_stamp, c.duration, c.billsec, c.hangup_cause, c.route_tag, ${recordedSql} AS recorded
           ${callsWithReport}
          WHERE ($1::bigint IS NULL OR c.id < $1)
            AND ($2 = '' OR c.caller_id_number ILIKE '%' || $2 || '%' OR c.destination_number ILIKE '%' || $2 || '%'
                 OR r.destination_number ILIKE '%' || $2 || '%')
          ORDER BY c.id DESC LIMIT $3`,
        [cursor, q, limit + 1],
      ),
    );
    const items = r.rows.slice(0, limit);
    return { items, next_cursor: r.rows.length > limit ? encodeCursor(items[items.length - 1].id) : null };
  });

  api.get<P & Q>("/tenants/:tid/audit", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const limit = limitOf(req.query.limit);
    const cursor = decodeCursor(req.query.cursor);
    const r = await ctx.db.tenant(tid, (c) =>
      c.query(
        `SELECT a.id::text, a.action, a.target, a.detail, a.at, a.actor_user_id, u.display_name AS actor_name
           FROM audit_log a LEFT JOIN web_users u ON u.id = a.actor_user_id
          WHERE ($1::bigint IS NULL OR a.id < $1) ORDER BY a.id DESC LIMIT $2`,
        [cursor, limit + 1],
      ),
    );
    const items = r.rows.slice(0, limit);
    return { items, next_cursor: r.rows.length > limit ? encodeCursor(items[items.length - 1].id) : null };
  });
}

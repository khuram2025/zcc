// Single sign-on providers (build plan P6-05 second part, ADR 0035 s6). Server: routes/sso.ts.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Pencil, Plus, Trash2, Wifi, X } from "lucide-react";
import { api, ApiError, del, errorText, post } from "@/lib/api";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, PasswordInput } from "@/components/ui/input";
import { CopyField, Skeleton } from "@/components/ui/misc";
import { ROLE_LABEL } from "@/lib/types";

type Role = "tenant_admin" | "supervisor" | "agent" | "developer" | "quality" | "integration_admin" | "auditor";
const ROLES: Role[] = ["tenant_admin", "supervisor", "agent", "developer", "quality", "integration_admin", "auditor"];
export interface SsoProvider {
  id: string; name: string; issuer: string; client_id: string; scopes: string; groups_claim: string;
  role_map: { group: string; roles: Role[] }[]; default_roles: Role[]; create_users: boolean; email_domains: string[];
  enabled: boolean; has_secret: boolean; people: number;
}

export function SsoCard({ tid, readOnly = false }: { tid: string; readOnly?: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["sso", tid], queryFn: () => api<{ items: SsoProvider[]; callback_url: string }>(`/tenants/${tid}/sso/providers`) });
  const [editing, setEditing] = useState<SsoProvider | "new" | null>(null);
  const [removing, setRemoving] = useState<SsoProvider | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["sso", tid] });
  async function test(p: SsoProvider) {
    try {
      const r = await post<{ keys: number; encrypted: boolean }>(`/tenants/${tid}/sso/providers/${p.id}/test`);
      toast.success(`${p.name} answered: ${r.keys} signing key${r.keys === 1 ? "" : "s"}${r.encrypted ? "" : " (not encrypted: http)"}`);
    } catch (e) {
      toast.error(errorText(e));
    }
  }
  return (
    <Card className="mt-5" data-testid="sso-card">
      <CardHeader
        title="Single sign-on"
        description="People sign in with their work account (Microsoft Entra ID, Okta, Google Workspace, Keycloak or any OpenID Connect provider). Their groups decide their roles at each sign-in."
        action={readOnly ? undefined : <Button size="sm" onClick={() => setEditing("new")}><Plus className="h-4 w-4" />Add provider</Button>}
      />
      <CardBody>
        <fieldset disabled={readOnly} className="min-w-0 space-y-4">
        {!q.data ? <Skeleton className="h-16" /> : (
          <>
            {q.data.items.length === 0 && <p className="text-[13px] text-muted-fg">No provider yet. People sign in with their password.</p>}
            {q.data.items.map((p) => (
              <div key={p.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-border px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 font-medium">{p.name}
                    {!p.enabled && <Badge>Off</Badge>}
                    {!p.issuer.startsWith("https://") && <span className="inline-flex items-center gap-1 text-[12px] font-normal text-muted-fg"><AlertTriangle className="h-3.5 w-3.5 text-warning" aria-hidden />not encrypted (http)</span>}
                  </div>
                  <div className="break-all text-[12.5px] text-muted-fg">{p.issuer}</div>
                  <div className="text-[12.5px] text-muted-fg">
                    {p.role_map.length} group rule{p.role_map.length === 1 ? "" : "s"} · {p.create_users ? `adds new people from ${p.email_domains.join(", ") || "no domain"}` : "only people already here"} · {p.people} signed in so far
                  </div>
                </div>
                <Button variant="ghost" size="sm" onClick={() => test(p)}><Wifi className="h-4 w-4" />Test</Button>
                <Button variant="ghost" size="sm" onClick={() => setEditing(p)}><Pencil className="h-4 w-4" />Edit</Button>
                <Button variant="ghost" size="iconSm" aria-label={`Remove ${p.name}`} onClick={() => setRemoving(p)}><Trash2 className="h-4 w-4" /></Button>
              </div>
            ))}
            <CopyField label="Redirect address to register at the provider" value={q.data.callback_url} />
          </>
        )}
        </fieldset>
      </CardBody>
      {editing && <ProviderDialog tid={tid} provider={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void refresh(); }} />}
      <Dialog open={!!removing} onOpenChange={(v) => !v && setRemoving(null)} title={`Remove ${removing?.name}?`}
        description="People who signed in through it keep their accounts but must use a password (or another provider) from now on."
        footer={<>
          <Button variant="secondary" onClick={() => setRemoving(null)}>Cancel</Button>
          <Button variant="danger" onClick={async () => {
            try { await del(`/tenants/${tid}/sso/providers/${removing!.id}`); toast.success(`${removing!.name} removed`); void refresh(); } catch (e) { toast.error(errorText(e)); }
            setRemoving(null);
          }}>Remove</Button>
        </>} />
    </Card>
  );
}

function ProviderDialog({ tid, provider, onClose, onSaved }: { tid: string; provider: SsoProvider | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(provider?.name ?? "");
  const [issuer, setIssuer] = useState(provider?.issuer ?? "");
  const [clientId, setClientId] = useState(provider?.client_id ?? "");
  const [secret, setSecret] = useState("");
  const [clearSecret, setClearSecret] = useState(false);
  const [claim, setClaim] = useState(provider?.groups_claim ?? "groups");
  const [map, setMap] = useState<{ group: string; roles: Role[] }[]>(provider?.role_map.length ? provider.role_map : [{ group: "", roles: ["agent"] }]);
  const [defaults, setDefaults] = useState<Role[]>(provider?.default_roles ?? []);
  const [create, setCreate] = useState(provider?.create_users ?? false);
  const [domains, setDomains] = useState((provider?.email_domains ?? []).join(", "));
  const [enabled, setEnabled] = useState(provider?.enabled ?? true);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const toggle = (list: Role[], r: Role) => (list.includes(r) ? list.filter((x) => x !== r) : [...list, r]);

  async function save() {
    setBusy(true);
    setErr(null);
    const body = {
      name, issuer: issuer.trim(), client_id: clientId.trim(), groups_claim: claim.trim() || "groups",
      role_map: map.filter((m) => m.group.trim() && m.roles.length).map((m) => ({ group: m.group.trim(), roles: m.roles })),
      default_roles: defaults, create_users: create, email_domains: domains.split(/[,\s]+/).map((d) => d.trim().toLowerCase()).filter(Boolean), enabled,
      ...(secret ? { client_secret: secret } : clearSecret ? { client_secret: "" } : {}),
    };
    try {
      if (provider) await api(`/tenants/${tid}/sso/providers/${provider.id}`, { method: "PUT", body });
      else await post(`/tenants/${tid}/sso/providers`, body);
      toast.success(`${name} saved`);
      onSaved();
    } catch (e) {
      if (e instanceof ApiError) setErr(e); else toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} wide title={provider ? `Edit ${provider.name}` : "Add a sign-on provider"}
      description="From the provider's app registration: its issuer address, the client (application) ID and a client secret. Register the redirect address shown on the page."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={busy} disabled={!name.trim() || !issuer.trim() || !clientId.trim()} onClick={save}>Save</Button></>}>
      <div className="space-y-4" data-testid="sso-dialog">
        {err && !err.errors.length && <p role="alert" className="text-[13px] text-danger">{err.detail ?? err.title}</p>}
        <Field label="Name on the sign-in page" htmlFor="sso-name" error={err?.fieldError("name")}><Input id="sso-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Company account" /></Field>
        <Field label="Issuer address" htmlFor="sso-issuer" error={err?.fieldError("issuer")} hint="Entra ID: https://login.microsoftonline.com/<tenant id>/v2.0">
          <Input id="sso-issuer" value={issuer} onChange={(e) => setIssuer(e.target.value)} placeholder="https://" />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Client ID" htmlFor="sso-client" error={err?.fieldError("client_id")}><Input id="sso-client" value={clientId} onChange={(e) => setClientId(e.target.value)} /></Field>
          <Field label="Client secret" htmlFor="sso-secret" hint={provider?.has_secret ? "Stored. Leave empty to keep it." : "Never shown again after saving."}>
            <PasswordInput id="sso-secret" autoComplete="off" value={secret} onChange={(e) => { setSecret(e.target.value); setClearSecret(false); }} />
          </Field>
        </div>
        {provider?.has_secret && (
          <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={clearSecret} onChange={(e) => { setClearSecret(e.target.checked); setSecret(""); }} className="h-4 w-4 accent-[hsl(var(--primary))]" />Remove the stored secret (public client)</label>
        )}
        <Field label="Groups claim" htmlFor="sso-claim" hint="Where the token lists the person's groups (Entra ID and Okta: groups; Keycloak: realm_access.roles)">
          <Input id="sso-claim" value={claim} onChange={(e) => setClaim(e.target.value)} className="font-mono" />
        </Field>
        <fieldset className="space-y-2">
          <legend className="text-[13px] font-medium">Groups and roles</legend>
          <p className="text-[12.5px] text-muted-fg">A person gets the roles of every group they are in, at every sign-in. Entra ID sends group IDs.</p>
          {map.map((m, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2">
              <Input aria-label={`Group ${i + 1}`} value={m.group} onChange={(e) => setMap(map.map((x, j) => (j === i ? { ...x, group: e.target.value } : x)))} placeholder="Group name or ID" className="min-w-0 flex-1 basis-48" />
              {ROLES.map((r) => (
                <label key={r} className="flex items-center gap-1.5 text-[12.5px]">
                  <input type="checkbox" checked={m.roles.includes(r)} onChange={() => setMap(map.map((x, j) => (j === i ? { ...x, roles: toggle(x.roles, r) } : x)))} className="h-4 w-4 accent-[hsl(var(--primary))]" />{ROLE_LABEL[r]}
                </label>
              ))}
              <Button variant="ghost" size="iconSm" aria-label={`Remove group ${i + 1}`} onClick={() => setMap(map.filter((_, j) => j !== i))}><X className="h-4 w-4" /></Button>
            </div>
          ))}
          <Button variant="secondary" size="sm" onClick={() => setMap([...map, { group: "", roles: ["agent"] }])}><Plus className="h-4 w-4" />Add a group</Button>
        </fieldset>
        <fieldset>
          <legend className="text-[13px] font-medium">Roles for people in none of these groups</legend>
          <div className="mt-2 flex flex-wrap gap-3">
            {ROLES.map((r) => (
              <label key={r} className="flex items-center gap-1.5 text-[12.5px]"><input type="checkbox" checked={defaults.includes(r)} onChange={() => setDefaults(toggle(defaults, r))} className="h-4 w-4 accent-[hsl(var(--primary))]" />{ROLE_LABEL[r]}</label>
            ))}
          </div>
          <p className="mt-1 text-[12.5px] text-muted-fg">None ticked: they cannot sign in.</p>
        </fieldset>
        <label className="flex items-start gap-2 text-[13px]">
          <input type="checkbox" checked={create} onChange={(e) => setCreate(e.target.checked)} className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]" />
          <span>Add people on their first sign-in<span className="block text-[12.5px] text-muted-fg">Otherwise only people already in Users (same e-mail) can sign in this way.</span></span>
        </label>
        {create && (
          <Field label="Their e-mail domains" htmlFor="sso-domains" error={err?.fieldError("email_domains")} hint="Comma separated, e.g. example.com"><Input id="sso-domains" value={domains} onChange={(e) => setDomains(e.target.value)} /></Field>
        )}
        <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="h-4 w-4 accent-[hsl(var(--primary))]" />On (shown on the sign-in page)</label>
      </div>
    </Dialog>
  );
}

/** Sign-in page: one button per provider; the browser goes to the provider and comes back signed in. */
export function SsoButtons({ company, next }: { company: string | null; next: string | null }) {
  const q = useQuery({
    queryKey: ["sso-providers", company],
    queryFn: () => api<{ items: { id: string; name: string }[] }>(`/auth/sso/providers${company ? `?company=${encodeURIComponent(company)}` : ""}`),
    staleTime: 60_000, retry: 0,
  });
  const items = q.data?.items ?? [];
  if (!items.length) return null;
  return (
    <div className="mt-6 space-y-2" data-testid="sso-buttons">
      <div className="flex items-center gap-3 text-[12px] text-muted-fg"><span className="h-px flex-1 bg-border" />or<span className="h-px flex-1 bg-border" /></div>
      {items.map((p) => (
        <a key={p.id} href={`/api/v1/auth/sso/${p.id}/start${next ? `?next=${encodeURIComponent(next)}` : ""}`}
          className="flex h-11 w-full items-center justify-center gap-2 rounded-lg border border-border bg-card text-[14px] font-medium shadow-sm hover:bg-muted">
          Sign in with {p.name}
        </a>
      ))}
    </div>
  );
}

export const SSO_ERROR_TEXT: Record<string, string> = {
  refused_no_role: "Your account signed in, but none of your groups gives a role here. Ask your administrator to add your group.",
  refused_disabled: "Your account here is disabled. Ask your administrator.",
  refused_no_account: "There is no account here for your e-mail yet. Ask your administrator to add you.",
  refused_domain: "Accounts from your e-mail domain are not added automatically here. Ask your administrator.",
  refused_other_company: "Your e-mail belongs to another company on this system.",
  denied: "The sign-in was cancelled at your company's sign-in page.",
  expired: "The sign-in took too long or was started in another browser. Try again.",
  failed: "Single sign-on did not work. Try again, or use your password. Your administrator can check Sign-in and access.",
};

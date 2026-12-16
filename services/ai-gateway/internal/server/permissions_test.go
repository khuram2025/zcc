package server

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/permissions"
)

// Company AI action permissions end to end (P3-03, migration 075): saved by a company admin, applied to
// the AI gateway's binding check at once on this instance, tighten only, default deny once managed, amount
// limits, audited, readable by supervisors, refused to others, and exported as a report.
func TestCompanyPermissionsEndToEnd(t *testing.T) {
	h := newSettingsHarness(t)
	h.s.Permissions = &permissions.Set{Source: PermissionSource{Store: h.s.Settings.Store}}
	base := "/api/v1/tenants/" + tenantA + "/ai/permissions"
	voice := h.token(map[string]any{"sub": "service:voice-agent"})
	copilot := h.token(map[string]any{"sub": "service:conv-intel"})
	sup := h.token(map[string]any{"sub": "0b0c0d0e-0000-4000-8000-000000000009", "roles": []string{"supervisor"}})
	calls := 0
	authz := func(tok, agent string, amount string, confirmed bool) map[string]any {
		t.Helper()
		calls++
		_, body := h.do("POST", "/api/v1/tenants/"+tenantA+"/ai/tool_authorizations", tok, map[string]any{
			"conversation_id": "c-" + agent + amount + "-" + string(rune('a'+calls)), "tool_call": map[string]any{"id": "t" + amount, "name": "issue_refund", "arguments": map[string]any{"amount": jsonNum(amount)}},
			"context": map[string]any{"caller_confirmed": confirmed, "agent_id": agent}})
		return body["policy"].(map[string]any)
	}

	// No rows: the policy file decides (confirm).
	if d := authz(voice, "noor", "50", true); d["decision"] != "allow" {
		t.Fatalf("unmanaged: %v", d)
	}
	resp, body := h.do("GET", base, sup, nil)
	want(t, "supervisor reads", resp, body, 200)
	if body["can_edit"] != false || len(body["tools"].([]any)) != 1 || len(body["items"].([]any)) != 0 {
		t.Fatalf("read: %v", body)
	}

	// Validation and roles.
	resp, body = h.do("PUT", base+"/issue_refund", h.tenantAdmin(), map[string]any{"rules": []map[string]any{{"actor": "robots", "effect": "maybe"}}})
	want(t, "invalid", resp, body, 422)
	if resp, _ := h.do("PUT", base+"/issue_refund", sup, map[string]any{"rules": []any{}}); resp.StatusCode != 403 {
		t.Fatalf("supervisor saved: %d", resp.StatusCode)
	}
	if resp, _ := h.do("PUT", base+"/no_such_tool", h.tenantAdmin(), map[string]any{"rules": []any{}}); resp.StatusCode != 404 {
		t.Fatalf("unknown tool: %d", resp.StatusCode)
	}

	// Save: Noor may refund up to 200 (still confirmed by the caller); the copilot needs a company admin.
	resp, body = h.do("PUT", base+"/issue_refund", h.tenantAdmin(), map[string]any{"rules": []map[string]any{
		{"actor": "agent:noor", "effect": "allow", "max_amount": 200, "note": "Noor handles small refunds"},
		{"actor": "copilot", "effect": "approve", "approver_roles": []string{"tenant_admin"}},
	}})
	want(t, "save", resp, body, 200)
	if items := body["items"].([]any); len(items) != 2 {
		t.Fatalf("saved rows: %v", items)
	}
	// Applies at once on this instance.
	if d := authz(voice, "noor", "50", true); d["decision"] != "allow" {
		t.Fatalf("noor small refund: %v", d)
	}
	if d := authz(voice, "noor", "50", false); d["decision"] != "needs_confirmation" {
		t.Fatalf("allow row must not loosen confirm: %v", d)
	}
	if d := authz(voice, "noor", "150", true); d["decision"] != "needs_approval" {
		t.Fatalf("noor 150: the file's rule (over 100 -> approve) still applies under the company limit: %v", d)
	}
	if d := authz(voice, "noor", "250", true); d["decision"] != "deny" || !strings.Contains(strings.Join(strs(d["reasons"]), ";"), "limit of 200") {
		t.Fatalf("over the company limit: %v", d)
	}
	if d := authz(voice, "sara", "10", true); d["decision"] != "deny" || !strings.Contains(strings.Join(strs(d["reasons"]), ";"), "has not allowed AI agent sara") {
		t.Fatalf("default deny for another agent: %v", d)
	}
	if d := authz(copilot, "", "10", true); d["decision"] != "needs_approval" {
		t.Fatalf("copilot: %v", d)
	}
	// Another company is not affected.
	ctx := context.Background()
	admin, _ := pgx.Connect(ctx, h.db.AdminURL)
	defer admin.Close(ctx)
	var n int
	if err := admin.QueryRow(ctx, "SELECT count(*) FROM ai_action_permissions WHERE tenant_id = $1", tenantB).Scan(&n); err != nil || n != 0 {
		t.Fatalf("tenant B rows: %d %v", n, err)
	}
	// Audited with before and after.
	var detail string
	if err := admin.QueryRow(ctx, "SELECT detail::text FROM audit_log WHERE tenant_id = $1 AND action = 'ai.permissions.changed' ORDER BY id DESC LIMIT 1", tenantA).Scan(&detail); err != nil ||
		!strings.Contains(detail, `"agent:noor"`) || !strings.Contains(detail, `"before": []`) {
		t.Fatalf("audit: %s %v", detail, err)
	}

	// Report: company rows, the default deny line, and nothing for unmanaged tools here (only one tool).
	req, _ := http.NewRequest("GET", h.srv.URL+base+"/report.csv", nil)
	req.Header.Set("Authorization", "Bearer "+sup)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	res.Body.Close()
	csv := string(b)
	if res.StatusCode != 200 || !strings.HasPrefix(csv, "action,who,who_id,effect,max_amount,approver_roles,source") ||
		!strings.Contains(csv, "issue_refund,AI agent noor,agent:noor,allow,200,,company,Noor handles small refunds") ||
		!strings.Contains(csv, "issue_refund,the copilot,copilot,approve,,tenant_admin,company") ||
		!strings.Contains(csv, "issue_refund,everyone else,,deny,,,company default (deny)") {
		t.Fatalf("report %d:\n%s", res.StatusCode, csv)
	}

	// Clearing the rows returns the tool to the policy file.
	resp, body = h.do("PUT", base+"/issue_refund", h.tenantAdmin(), map[string]any{"rules": []any{}})
	want(t, "clear", resp, body, 200)
	if d := authz(voice, "sara", "10", true); d["decision"] != "allow" {
		t.Fatalf("after clearing: %v", d)
	}
}

func jsonNum(s string) any {
	var v float64
	for _, c := range s {
		v = v*10 + float64(c-'0')
	}
	return v
}

func strs(v any) []string {
	var out []string
	for _, x := range v.([]any) {
		out = append(out, x.(string))
	}
	return out
}

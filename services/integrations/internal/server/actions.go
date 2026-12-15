package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/engine"
	"github.com/khuram2025/zenconnect/services/integrations/internal/grant"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// ---- AI actions (ADR 0023) -------------------------------------------------------------
//
// Actions are offered to AI agents and the copilot through their runtime.
// The runtime gets "allow" and an action grant from the AI gateway's
// tool_authorizations, then calls invoke with the gateway's canonical
// arguments and the grant. Only service tokens may invoke. Write actions
// always need a grant; read actions check one when it is sent.

// Action declares one action.
type Action struct {
	Name          string               `json:"name"`
	Description   string               `json:"description"`
	InputSchema   map[string]any       `json:"input_schema"`
	Kind          string               `json:"kind"` // read | write
	Risk          string               `json:"risk"` // low | medium | high
	Reversible    bool                 `json:"reversible"`
	Undo          string               `json:"undo,omitempty"`
	Idempotency   string               `json:"idempotency"` // tool_call | none
	Capability    connector.Capability `json:"capability"`
	DefaultEffect string               `json:"default_effect"`
	// SideEffects is the older field ("none" for reads), kept for readers of v1.
	SideEffects string `json:"side_effects"`

	run func(s *Server, ctx context.Context, tid string, args json.RawMessage, ic invocation) (result any, ref map[string]any, err error)
}

// invocation is what an action knows about the call beyond its arguments.
type invocation struct {
	ConversationID string
	IdempotencyKey string
}

var actions = []Action{
	{
		Name:        "crm_lookup_contact",
		Description: "Find the caller's record in the connected CRMs by phone number. Returns names, companies and record links.",
		InputSchema: map[string]any{
			"type": "object", "additionalProperties": false, "required": []string{"phone"},
			"properties": map[string]any{"phone": map[string]any{"type": "string", "description": "Phone number, ideally E.164"}},
		},
		Kind: "read", Risk: "low", Reversible: true, Idempotency: "none", Capability: connector.CapContactLookup,
		DefaultEffect: "allow", SideEffects: "none", run: runLookup,
	},
	{
		Name:        "create_ticket",
		Description: "Open a support ticket for the customer in the connected helpdesk or CRM. Returns the ticket number.",
		InputSchema: map[string]any{
			"type": "object", "additionalProperties": false, "required": []string{"subject"},
			"properties": map[string]any{
				"subject":  map[string]any{"type": "string", "minLength": 3, "maxLength": 120},
				"details":  map[string]any{"type": "string", "maxLength": 1000},
				"priority": map[string]any{"enum": []string{"normal", "high"}},
			},
		},
		Kind: "write", Risk: "medium", Reversible: false, Idempotency: "tool_call", Capability: connector.CapTicketCreate,
		DefaultEffect: "confirm", SideEffects: "creates a ticket", run: runCreateTicket,
	},
}

func actionByName(name string) (Action, bool) {
	for _, a := range actions {
		if a.Name == name {
			return a, true
		}
	}
	return Action{}, false
}

func (s *Server) listTools(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, 200, map[string]any{"items": actions, "next_cursor": nil})
}

// strictArgs decodes an action's arguments, refusing unknown fields.
func strictArgs(raw json.RawMessage, v any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if dec.More() {
		return errors.New("trailing data")
	}
	return nil
}

var errArgs = errors.New("invalid arguments")

func runLookup(s *Server, ctx context.Context, tid string, raw json.RawMessage, _ invocation) (any, map[string]any, error) {
	var a struct {
		Phone string `json:"phone"`
	}
	if err := strictArgs(raw, &a); err != nil {
		return nil, nil, errArgs
	}
	res, err := s.Engine.Lookup(ctx, tid, a.Phone)
	if err != nil {
		return nil, nil, err
	}
	// Give the model only what it needs: no internal ids or owner ids.
	type slim struct {
		Name    string `json:"name"`
		Type    string `json:"type"`
		Company string `json:"company,omitempty"`
		Source  string `json:"source"`
	}
	out := []slim{}
	for _, m := range res.Matches {
		out = append(out, slim{Name: m.DisplayName, Type: m.Type, Company: m.Company, Source: m.Connector})
	}
	return map[string]any{"phone": res.Phone, "matches": out}, map[string]any{"matches": len(out)}, nil
}

func runCreateTicket(s *Server, ctx context.Context, tid string, raw json.RawMessage, ic invocation) (any, map[string]any, error) {
	var a struct {
		Subject  string `json:"subject"`
		Details  string `json:"details"`
		Priority string `json:"priority"`
	}
	if err := strictArgs(raw, &a); err != nil || len(strings.TrimSpace(a.Subject)) < 3 || len(a.Subject) > 120 ||
		len(a.Details) > 1000 || (a.Priority != "" && a.Priority != "normal" && a.Priority != "high") {
		return nil, nil, errArgs
	}
	t, err := s.Engine.CreateTicket(ctx, tid, connector.TicketRequest{
		IdempotencyKey: ic.IdempotencyKey, Subject: strings.TrimSpace(a.Subject), Details: a.Details,
		Priority: a.Priority, ConversationID: ic.ConversationID,
	})
	ref := map[string]any{"connector": t.Connector, "connection_id": t.ConnectionID}
	if err != nil {
		return nil, ref, err
	}
	ref["ticket_id"] = t.ID
	result := map[string]any{"ticket_id": t.ID, "created": true}
	if t.URL != "" {
		result["url"] = t.URL
	}
	return result, ref, nil
}

func (s *Server) invokeTool(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	act, ok := actionByName(r.PathValue("tool"))
	if !ok {
		problem(w, 404, "not_found", "Unknown tool", "")
		return
	}
	var req struct {
		Arguments      json.RawMessage `json:"arguments"`
		Grant          string          `json:"grant"`
		ConversationID string          `json:"conversation_id"`
		ToolCallID     string          `json:"tool_call_id"`
		// AuthorizationID is the v1 field; it was never checked and is ignored.
		AuthorizationID string `json:"authorization_id"`
	}
	if !decode(w, r, &req) {
		return
	}
	if len(bytes.TrimSpace(req.Arguments)) == 0 || bytes.Equal(bytes.TrimSpace(req.Arguments), []byte("null")) {
		req.Arguments = json.RawMessage(`{}`)
	}
	source := ""
	if c := claimsOf(r); c != nil {
		source = c.Subject
	}
	argsHash, _ := grant.ArgsHash(req.Arguments)
	detail := map[string]any{
		"tool": act.Name, "kind": act.Kind, "risk": act.Risk, "source": source, "args_sha256": argsHash,
		"conversation_id": req.ConversationID, "tool_call_id": req.ToolCallID,
	}
	refuse := func(status int, code, title, reason string) {
		detail["outcome"], detail["error"] = "refused", reason
		s.auditAction(r, tid, "ai.action.refused", act.Name, detail)
		problem(w, status, code, title, reason)
	}

	var g *grant.Claims
	if act.Kind == "write" || req.Grant != "" || s.RequireGrantForReads {
		if req.Grant == "" {
			refuse(403, "grant_required", "This action needs an action grant from the AI gateway", "no grant")
			return
		}
		var err error
		g, err = s.Grants.Consume(req.Grant, tid, act.Name, req.Arguments)
		if g != nil {
			detail["grant_id"], detail["effect"], detail["caller_confirmed"], detail["approvals"] =
				g.ID, g.Effect, g.CallerConfirmed, g.Approvals
			if req.ConversationID == "" {
				detail["conversation_id"] = g.ConversationID
			}
			if req.ToolCallID == "" {
				detail["tool_call_id"] = g.ToolCallID
			}
		}
		switch {
		case errors.Is(err, grant.ErrUsed):
			refuse(409, "grant_used", "This action grant was already used", "grant already used")
			return
		case err != nil:
			refuse(403, "grant_invalid", "The action grant does not allow this call", err.Error())
			return
		}
	}

	ic := invocation{ConversationID: req.ConversationID}
	if g != nil {
		if ic.ConversationID == "" {
			ic.ConversationID = g.ConversationID
		}
		ic.IdempotencyKey = idempotencyKey(tid, ic.ConversationID, g.ToolCallID, g.ID)
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	start := time.Now()
	result, ref, err := act.run(s, ctx, tid, req.Arguments, ic)
	detail["ms"] = time.Since(start).Milliseconds()
	for k, v := range ref {
		detail[k] = v
	}
	switch {
	case err == nil:
		detail["outcome"] = "executed"
		s.auditAction(r, tid, "ai.action.executed", act.Name, detail)
		out := map[string]any{"result": result}
		if g != nil {
			out["grant_id"] = g.ID
		}
		writeJSON(w, 200, out)
	case errors.Is(err, errArgs):
		detail["outcome"], detail["error"] = "refused", "invalid arguments"
		s.auditAction(r, tid, "ai.action.refused", act.Name, detail)
		problem(w, 422, "validation_failed", "Invalid arguments", "")
	case errors.Is(err, engine.ErrBadPhone):
		detail["outcome"], detail["error"] = "refused", "not a phone number"
		s.auditAction(r, tid, "ai.action.refused", act.Name, detail)
		problem(w, 422, "validation_failed", "Invalid phone", "", connector.FieldError{Field: "arguments.phone", Message: "not a phone number"})
	case errors.Is(err, engine.ErrNoTicketConnection):
		detail["outcome"], detail["error"] = "failed", err.Error()
		s.auditAction(r, tid, "ai.action.failed", act.Name, detail)
		problem(w, 409, "no_connection", "No connection is set up for this action", err.Error())
	default:
		detail["outcome"], detail["error"] = "failed", truncate(err.Error(), 300)
		s.auditAction(r, tid, "ai.action.failed", act.Name, detail)
		if k := connector.KindOf(err); k != "" {
			problem(w, 502, string(k), "The connected system did not complete the action", truncate(err.Error(), 300))
			return
		}
		s.internal(w, r, err)
	}
}

// idempotencyKey is stable for one tool call of one conversation, so a
// runtime that retries the same call does not open a second ticket.
func idempotencyKey(tid, conv, toolCallID, grantID string) string {
	if conv == "" || toolCallID == "" {
		return grantID
	}
	sum := sha256.Sum256([]byte(tid + "|" + conv + "|" + toolCallID))
	return hex.EncodeToString(sum[:16])
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// auditAction writes the audit_log row and publishes the matching event
// (integration.action.executed|failed|refused). Arguments and results are
// never stored: they can hold customer data; args_sha256 proves which ran.
func (s *Server) auditAction(r *http.Request, tid, action, tool string, detail map[string]any) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer cancel()
	if err := s.Store.AppendAudit(ctx, tid, store.AuditEntry{Action: action, Target: "action/" + tool, Detail: detail}); err != nil {
		s.Log.Error("audit action", "tool", tool, "action", action, "err", err)
	}
	s.Engine.Bus().Publish(ctx, tid, "integration.action."+strings.TrimPrefix(action, "ai.action."), correlationID(r), "action/"+tool, detail)
}

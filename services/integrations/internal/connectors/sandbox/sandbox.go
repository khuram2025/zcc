// Package sandbox is a built-in record system with synthetic data: orders,
// bookings and cases that AI actions can read and change without any outside
// account (build plan P3-02). It is for tests, demos and agent test calls; it
// talks to nothing outside the process.
//
// Records live in memory per connection and survive the engine rebuilding the
// connection's instance, but not a restart of the service: each start (or a
// connection created with seed on) begins from the same synthetic records.
package sandbox

import (
	"context"
	"fmt"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

var Manifest = connector.Manifest{
	ID:       "sandbox",
	Name:     "Sandbox (synthetic records)",
	Category: "test",
	Description: "Made-up orders, bookings and support cases for trying AI actions: look up an order, book an appointment, " +
		"update a case, undo it, log campaign call results. Nothing leaves ZenConnect.",
	Capabilities: []connector.Capability{connector.CapRecordRead, connector.CapRecordWrite},
	Fields: []connector.Field{
		{Name: "seed", Label: "Start with sample records", Type: connector.FieldBool, Default: true},
		{Name: "simulate_outage", Label: "Simulate an outage", Type: connector.FieldBool, Default: false,
			Help: "Answer every call as if the system could not be reached (for trying retries, the circuit breaker and the write queue). Records are kept."},
	},
	Egress: []string{},
	Docs:   "Records are kept in memory and start again from the sample set when the integrations service restarts.",
}

func Register(r *connector.Registry) { r.Register(Manifest, New) }

// writable lists the fields each object accepts; orders are read-only.
var writable = map[string]map[string]bool{
	"booking": {"customer_phone": true, "customer_name": true, "service": true, "start": true, "duration_min": true, "status": true, "notes": true},
	"case":    {"customer_phone": true, "subject": true, "status": true, "priority": true, "notes": true},
	"order":   {},
	// activity: a call logged against a customer (the dialer's campaign results, P4-14).
	"activity": {"customer_phone": true, "customer_ref": true, "customer_name": true, "campaign": true, "attempt_id": true,
		"attempt_no": true, "outcome": true, "handled_by": true, "ai_agent": true, "ai_outcome": true, "disposition": true,
		"agent_extension": true, "summary": true, "ended_at": true, "talk_seconds": true, "type": true},
}

type rec struct {
	fields  map[string]any
	version int
}

type db struct {
	mu      sync.Mutex
	objects map[string]map[string]*rec // object -> id -> record
	next    map[string]int
	keys    map[string]string // object/idempotency key -> id
}

var (
	dbsMu sync.Mutex
	dbs   = map[string]*db{}
)

// forConnection returns the connection's records, creating (and seeding) them once.
func forConnection(id string, seed bool) *db {
	dbsMu.Lock()
	defer dbsMu.Unlock()
	if d, ok := dbs[id]; ok {
		return d
	}
	d := &db{objects: map[string]map[string]*rec{"order": {}, "booking": {}, "case": {}, "activity": {}},
		next: map[string]int{"order": 1001, "booking": 5001, "case": 7001, "activity": 90001}, keys: map[string]string{}}
	if seed {
		d.seed()
	}
	dbs[id] = d
	return d
}

func (d *db) seed() {
	day := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	phones := []string{"+15550100", "+15550101", "+15550102", "+15550103"}
	names := []string{"Layla Haddad", "Omar Farouk", "Grace Chen", "Daniel Okafor"}
	statuses := []string{"shipped", "processing", "delivered", "cancelled"}
	for i := 0; i < 8; i++ {
		d.put("order", map[string]any{"customer_phone": phones[i%4], "customer_name": names[i%4], "status": statuses[i%4],
			"total": fmt.Sprintf("USD %d.%02d", 40+i*17, (i*13)%100), "delivery_date": day.AddDate(0, 0, i-3).Format("2006-01-02")})
	}
	for i := 0; i < 4; i++ {
		d.put("booking", map[string]any{"customer_phone": phones[i], "customer_name": names[i], "service": "installation visit",
			"start": day.Add(time.Duration(9+i) * time.Hour).Format(time.RFC3339), "duration_min": 60, "status": "confirmed"})
	}
	subjects := []string{"Router keeps dropping", "Refund not received", "Wrong item delivered"}
	for i := 0; i < 3; i++ {
		d.put("case", map[string]any{"customer_phone": phones[i], "subject": subjects[i], "status": "open", "priority": "normal"})
	}
}

func (d *db) put(object string, fields map[string]any) (string, *rec) {
	prefix := map[string]string{"order": "ORD-", "booking": "BK-", "case": "CS-", "activity": "ACT-"}[object]
	id := prefix + strconv.Itoa(d.next[object])
	d.next[object]++
	r := &rec{fields: fields, version: 1}
	d.objects[object][id] = r
	return id, r
}

func view(object, id string, r *rec) connector.Record {
	f := make(map[string]any, len(r.fields))
	for k, v := range r.fields {
		f[k] = v
	}
	return connector.Record{Object: object, ID: id, Fields: f, Version: strconv.Itoa(r.version)}
}

type conn struct {
	d    *db
	down bool
}

func (c *conn) outage() error {
	if c.down {
		return connector.Errf(connector.KindUnreachable, "sandbox outage simulated: connection refused")
	}
	return nil
}

func New(cfg connector.Config, _ connector.Deps) (connector.Connector, error) {
	seed := true
	if v, ok := cfg.Values["seed"].(bool); ok {
		seed = v
	}
	return &conn{d: forConnection(cfg.ConnectionID, seed), down: cfg.Bool("simulate_outage")}, nil
}

func (c *conn) Check(context.Context) (string, error) {
	if err := c.outage(); err != nil {
		return "", err
	}
	c.d.mu.Lock()
	defer c.d.mu.Unlock()
	return fmt.Sprintf("sandbox: %d orders, %d bookings, %d cases, %d call activities", len(c.d.objects["order"]),
		len(c.d.objects["booking"]), len(c.d.objects["case"]), len(c.d.objects["activity"])), nil
}

func (c *conn) Objects() []string { return []string{"activity", "booking", "case", "order"} }

func (c *conn) GetRecord(_ context.Context, object, id string) (connector.Record, error) {
	if err := c.outage(); err != nil {
		return connector.Record{}, err
	}
	c.d.mu.Lock()
	defer c.d.mu.Unlock()
	r, ok := c.d.objects[object][id]
	if !ok {
		return connector.Record{}, connector.ErrRecordNotFound
	}
	return view(object, id, r), nil
}

func (c *conn) SearchRecords(_ context.Context, object string, q connector.RecordQuery) ([]connector.Record, error) {
	if err := c.outage(); err != nil {
		return nil, err
	}
	c.d.mu.Lock()
	defer c.d.mu.Unlock()
	m, ok := c.d.objects[object]
	if !ok {
		return nil, connector.ErrRecordNotFound
	}
	ids := make([]string, 0, len(m))
	for id := range m {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	out := []connector.Record{}
	for _, id := range ids {
		r := m[id]
		match := true
		for k, v := range q.Where {
			if fmt.Sprint(r.fields[k]) != v {
				match = false
				break
			}
		}
		if match {
			out = append(out, view(object, id, r))
			if q.Limit > 0 && len(out) >= q.Limit {
				break
			}
		}
	}
	return out, nil
}

func checkFields(object string, fields map[string]any) error {
	allowed, ok := writable[object]
	if !ok {
		return connector.ErrRecordNotFound
	}
	if len(allowed) == 0 {
		return connector.Errf(connector.KindInvalid, "%s records are read-only", object)
	}
	for k := range fields {
		if !allowed[k] {
			return connector.Errf(connector.KindInvalid, "%s has no field %q", object, k)
		}
	}
	return nil
}

func (c *conn) CreateRecord(_ context.Context, object string, fields map[string]any, key string) (connector.Record, error) {
	if err := c.outage(); err != nil {
		return connector.Record{}, err
	}
	if err := checkFields(object, fields); err != nil {
		return connector.Record{}, err
	}
	c.d.mu.Lock()
	defer c.d.mu.Unlock()
	if key != "" {
		if id, ok := c.d.keys[object+"/"+key]; ok {
			if r, ok := c.d.objects[object][id]; ok {
				return view(object, id, r), nil
			}
		}
	}
	f := make(map[string]any, len(fields))
	for k, v := range fields {
		f[k] = v
	}
	id, r := c.d.put(object, f)
	if key != "" {
		c.d.keys[object+"/"+key] = id
	}
	return view(object, id, r), nil
}

func (c *conn) UpdateRecord(_ context.Context, object, id string, fields map[string]any, ifVersion string) (connector.Record, connector.Record, error) {
	if err := c.outage(); err != nil {
		return connector.Record{}, connector.Record{}, err
	}
	if err := checkFields(object, fields); err != nil {
		return connector.Record{}, connector.Record{}, err
	}
	c.d.mu.Lock()
	defer c.d.mu.Unlock()
	r, ok := c.d.objects[object][id]
	if !ok {
		return connector.Record{}, connector.Record{}, connector.ErrRecordNotFound
	}
	if ifVersion != "" && ifVersion != strconv.Itoa(r.version) {
		return connector.Record{}, connector.Record{}, connector.ErrVersionConflict
	}
	before := view(object, id, r)
	for k, v := range fields {
		if v == nil {
			delete(r.fields, k)
		} else {
			r.fields[k] = v
		}
	}
	r.version++
	return before, view(object, id, r), nil
}

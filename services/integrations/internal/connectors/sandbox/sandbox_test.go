package sandbox

import (
	"context"
	"errors"
	"testing"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

func open(t *testing.T, id string, seed bool) *conn {
	t.Helper()
	c, err := New(connector.Config{ConnectionID: id, Values: map[string]any{"seed": seed}}, connector.Deps{})
	if err != nil {
		t.Fatal(err)
	}
	return c.(*conn)
}

func TestSeedSearchAndReadOnlyOrders(t *testing.T) {
	ctx := context.Background()
	c := open(t, "t-seed", true)
	if _, err := c.GetRecord(ctx, "order", "ORD-1001"); err != nil {
		t.Fatalf("seeded order: %v", err)
	}
	open_, err := c.SearchRecords(ctx, "case", connector.RecordQuery{Where: map[string]string{"status": "open"}, Limit: 2})
	if err != nil || len(open_) != 2 {
		t.Fatalf("search: %v %d", err, len(open_))
	}
	if _, err := c.CreateRecord(ctx, "order", map[string]any{"total": 1}, ""); err == nil {
		t.Fatal("orders must be read-only")
	}
	if _, err := c.CreateRecord(ctx, "booking", map[string]any{"colour": "red"}, ""); err == nil {
		t.Fatal("unknown field accepted")
	}
	if _, err := c.GetRecord(ctx, "order", "ORD-0"); !errors.Is(err, connector.ErrRecordNotFound) {
		t.Fatalf("missing record: %v", err)
	}
	// Records survive a rebuilt instance of the same connection; an unseeded connection starts empty.
	if _, err := open(t, "t-seed", true).GetRecord(ctx, "order", "ORD-1001"); err != nil {
		t.Fatal(err)
	}
	if rs, _ := open(t, "t-empty", false).SearchRecords(ctx, "order", connector.RecordQuery{}); len(rs) != 0 {
		t.Fatalf("unseeded connection has %d orders", len(rs))
	}
}

func TestIdempotentCreateAndVersionGuard(t *testing.T) {
	ctx := context.Background()
	c := open(t, "t-write", true)
	f := map[string]any{"customer_phone": "+15550109", "service": "checkup", "start": "2027-01-04T10:00:00Z"}
	a, err := c.CreateRecord(ctx, "booking", f, "k1")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := c.CreateRecord(ctx, "booking", f, "k1")
	if a.ID != b.ID {
		t.Fatalf("same key made two bookings: %s %s", a.ID, b.ID)
	}
	before, after, err := c.UpdateRecord(ctx, "booking", a.ID, map[string]any{"status": "cancelled", "notes": nil}, a.Version)
	if err != nil || before.Version == after.Version || after.Fields["status"] != "cancelled" {
		t.Fatalf("update: %v %+v %+v", err, before, after)
	}
	if _, _, err := c.UpdateRecord(ctx, "booking", a.ID, map[string]any{"status": "booked"}, a.Version); !errors.Is(err, connector.ErrVersionConflict) {
		t.Fatalf("stale version: %v", err)
	}
}

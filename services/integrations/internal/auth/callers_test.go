package auth

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCallerKeysAreBoundToTheirService(t *testing.T) {
	sharedPub, sharedPriv, _ := ed25519.GenerateKey(rand.Reader)
	chPub, chPriv, _ := ed25519.GenerateKey(rand.Reader)
	dir := t.TempDir()
	path := filepath.Join(dir, "channels.json")
	if err := os.WriteFile(path, JWKSFor(chPub, "channels-1"), 0o644); err != nil {
		t.Fatal(err)
	}
	files, err := ParseCallerFiles("channels=" + path)
	if err != nil {
		t.Fatal(err)
	}
	v := &Verifier{Keys: Callers{Shared: StaticKeys{"web": sharedPub}, Files: files}, Issuer: "zenconnect", Audience: "integrations"}
	mint := func(priv ed25519.PrivateKey, kid, sub string, roles ...string) string {
		now := time.Now().Unix()
		c := map[string]any{"iss": "zenconnect", "aud": "integrations", "sub": sub, "tid": "t", "iat": now, "exp": now + 60}
		if len(roles) > 0 {
			c["roles"] = roles
		}
		tok, err := Mint(priv, kid, c)
		if err != nil {
			t.Fatal(err)
		}
		return tok
	}
	ctx := context.Background()
	if c, err := v.Verify(ctx, mint(chPriv, "channels-1", "service:channels")); err != nil || c.Subject != "service:channels" {
		t.Fatalf("channels token: %v", err)
	}
	for name, tok := range map[string]string{
		"another service":    mint(chPriv, "channels-1", "service:voice-agent"),
		"a person":           mint(chPriv, "channels-1", "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10", "tenant_admin"),
		"roles on a service": mint(chPriv, "channels-1", "service:channels", "platform_admin"),
	} {
		if _, err := v.Verify(ctx, tok); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	// Shared keys still sign for anyone (web-admin signs for people).
	if _, err := v.Verify(ctx, mint(sharedPriv, "web", "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10", "agent")); err != nil {
		t.Fatalf("shared key: %v", err)
	}
	if _, err := ParseCallerFiles("Bad Name=/x"); err == nil {
		t.Fatal("bad service name accepted")
	}
}

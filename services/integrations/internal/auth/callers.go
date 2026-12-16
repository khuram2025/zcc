package auth

import (
	"context"
	"crypto/ed25519"
	"fmt"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
)

// CallerFile is the public JWKS of one service that signs its own tokens (ADR 0025), e.g. channels'
// secrets/ai-gateway-callers/channels.json. Every key in it may only sign tokens for service:<Service>.
// The file is read again when it changes (checked at most every 10 s), so a rotated key works without a restart.
type CallerFile struct {
	Service string
	Path    string

	mu      sync.Mutex
	keys    map[string]ed25519.PublicKey
	mod     time.Time
	checked time.Time
}

func (f *CallerFile) Keys(context.Context) (map[string]ed25519.PublicKey, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.keys != nil && time.Since(f.checked) < 10*time.Second {
		return f.keys, nil
	}
	f.checked = time.Now()
	st, err := os.Stat(f.Path)
	if err != nil {
		if f.keys != nil {
			return f.keys, nil // keep the last good set
		}
		return nil, err
	}
	if f.keys != nil && st.ModTime().Equal(f.mod) {
		return f.keys, nil
	}
	b, err := os.ReadFile(f.Path)
	if err != nil {
		return f.keys, err
	}
	k, err := ParseJWKS(b)
	if err != nil {
		if f.keys != nil {
			return f.keys, nil
		}
		return nil, err
	}
	f.keys, f.mod = k, st.ModTime()
	return k, nil
}

// Callers adds service-bound caller keys to a shared key source. A caller key id that is also in the
// shared source is refused (one key, one meaning).
type Callers struct {
	Shared KeySource
	Files  []*CallerFile
}

func (c Callers) Keys(ctx context.Context) (map[string]ed25519.PublicKey, error) {
	shared, err := c.Shared.Keys(ctx)
	if err != nil {
		return nil, err
	}
	out := make(map[string]ed25519.PublicKey, len(shared))
	for k, v := range shared {
		out[k] = v
	}
	for _, f := range c.Files {
		ks, err := f.Keys(ctx)
		if err != nil {
			continue // that caller is locked out until its file is readable; everyone else still works
		}
		for kid, k := range ks {
			if _, dup := out[kid]; !dup {
				out[kid] = k
			}
		}
	}
	return out, nil
}

// BoundSubject names the only subject a caller key may sign for.
func (c Callers) BoundSubject(ctx context.Context, kid string) (string, bool) {
	if shared, err := c.Shared.Keys(ctx); err == nil {
		if _, ok := shared[kid]; ok {
			return "", false
		}
	}
	for _, f := range c.Files {
		if ks, err := f.Keys(ctx); err == nil {
			if _, ok := ks[kid]; ok {
				return "service:" + f.Service, true
			}
		}
	}
	return "", false
}

var callerName = regexp.MustCompile(`^[a-z][a-z0-9-]{1,40}$`)

// ParseCallerFiles reads "service=path,service=path" (INTEGRATIONS_CALLER_KEYS).
func ParseCallerFiles(s string) ([]*CallerFile, error) {
	var out []*CallerFile
	for _, part := range strings.Split(s, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		svc, path, ok := strings.Cut(part, "=")
		svc, path = strings.TrimSpace(svc), strings.TrimSpace(path)
		if !ok || !callerName.MatchString(svc) || path == "" {
			return nil, fmt.Errorf("caller key %q: want service=path", part)
		}
		out = append(out, &CallerFile{Service: svc, Path: path})
	}
	return out, nil
}

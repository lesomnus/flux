package directory

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// parse is of a file that names no others.
func parse(raw []byte) (*snapshot, error) { return parseFile(raw, &secretFiles{}) }

const split = `
tenants:
  - id: acme
    secret_file: acme-tenant
    keys: [{ kid: acme, alg: HS256, secret_file: acme-key }]
    staff: [{ name: app, role: admin, token_file: acme-staff }]
operators: [{ name: ops, token_file: ops }]
boards:
  - id: talk
    tenant: acme
    guard:
      challenge: { kind: captcha, provider: turnstile, site_key: x, secret_file: captcha }
      hook: { url: "https://example.com", secret_file: hook }
`

func TestSecretFiles(t *testing.T) {
	dir := t.TempDir()
	in := func(name string) string { return filepath.Join(dir, name) }
	long := strings.Repeat("s", 32)
	for _, name := range []string{"acme-tenant", "acme-key", "acme-staff", "ops", "captcha", "hook"} {
		write(t, in(name), name+long+"\n") // as an editor leaves it
	}
	write(t, in("d.yaml"), split)
	f, err := OpenFile(in("d.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	tenant, _ := f.Tenant(t.Context(), "acme")
	key, _ := f.Key(t.Context(), "acme")
	b, _ := f.Board(t.Context(), "talk")
	if string(tenant.Secret) != "acme-tenant"+long || string(key.Public.([]byte)) != "acme-key"+long ||
		b.Guard.Challenge.Secret != "captcha"+long || b.Guard.Hook.Secret != "hook"+long {
		t.Errorf("%+v %+v %+v", tenant, key, b.Guard)
	}
	if c, err := f.Authenticate(t.Context(), "acme-staff"+long); err != nil || c.Tenant != "acme" {
		t.Error(c, err)
	}
	if c, err := f.Authenticate(t.Context(), "ops"+long); err != nil || !c.Operator {
		t.Error(c, err)
	}

	// A secret alone may change, and one that goes away leaves all as it was.
	if changed, err := f.Reload(); changed || err != nil {
		t.Error(changed, err)
	}
	write(t, in("acme-key"), "other"+long)
	if changed, err := f.Reload(); !changed || err != nil {
		t.Error(changed, err)
	}
	if err := os.Remove(in("hook")); err != nil {
		t.Fatal(err)
	}
	good := f.read.Load()
	if _, err := f.Reload(); err == nil {
		t.Error("a file that is not there is no error")
	}
	if f.read.Load() != good {
		t.Error("a reload that failed counts for the age")
	}
	if key, _ = f.Key(t.Context(), "acme"); string(key.Public.([]byte)) != "other"+long {
		t.Errorf("%+v", key)
	}
	// It is taken as soon as it is there, though the file that names it did not change.
	write(t, in("hook"), "third"+long)
	if changed, err := f.Reload(); !changed || err != nil {
		t.Error(changed, err)
	}
}

func TestSecretFilesRefused(t *testing.T) {
	dir := t.TempDir()
	good := filepath.Join(dir, "good")
	write(t, good, strings.Repeat("s", 32))
	write(t, filepath.Join(dir, "short"), "hush")
	write(t, filepath.Join(dir, "empty"), "\n")
	path := filepath.Join(dir, "d.yaml")
	for doc, ok := range map[string]bool{
		"tenants: [{ id: a, secret_file: good }]":                                                   true,
		"tenants: [{ id: a, secret_file: " + good + " }]":                                           true,
		"tenants: [{ id: a, secret_file: missing }]":                                                false,
		"tenants: [{ id: a, secret_file: empty }]":                                                  false,
		"tenants: [{ id: a, secret_file: short }]":                                                  false,
		"tenants: [{ id: a, secret: 0123456789abcdef, secret_file: good }]":                         false,
		"operators: [{ name: a, token_file: short }]":                                               false,
		"operators: [{ name: a, token_file: good, token_sha256: " + strings.Repeat("0", 64) + " }]": false,
	} {
		write(t, path, doc)
		_, err := OpenFile(path)
		if (err == nil) != ok {
			t.Errorf("%s: %v", doc, err)
		}
		if err != nil && strings.Contains(err.Error(), "hush") {
			t.Errorf("the secret is in the error: %v", err)
		}
	}
}

// The kubelet has a directory for each state of a volume and turns a link from one to the
// next.
func TestFileBehindALink(t *testing.T) {
	dir := t.TempDir()
	in := func(name string) string { return filepath.Join(dir, name) }
	for state, secret := range map[string]string{"1": "one", "2": "two"} {
		if err := os.Mkdir(in(state), 0o700); err != nil {
			t.Fatal(err)
		}
		write(t, in(state+"/d.yaml"), "tenants: [{ id: a, secret_file: s }]")
		write(t, in(state+"/s"), secret+strings.Repeat("s", 16))
	}
	for name, to := range map[string]string{"..data": "1", "..new": "2", "d.yaml": "..data/d.yaml", "s": "..data/s"} {
		if err := os.Symlink(to, in(name)); err != nil {
			t.Fatal(err)
		}
	}
	f, err := OpenFile(in("d.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(in("..new"), in("..data")); err != nil {
		t.Fatal(err)
	}
	if changed, err := f.Reload(); err != nil || !changed {
		t.Error(changed, err)
	}
	if tenant, _ := f.Tenant(t.Context(), "a"); !strings.HasPrefix(string(tenant.Secret), "two") {
		t.Errorf("%s", tenant.Secret)
	}
}

// The example of docs/msg.md, as somebody would copy it.
func TestTheExampleForGit(t *testing.T) {
	raw, err := os.ReadFile("../../docs/msg.md")
	if err != nil {
		t.Fatal(err)
	}
	_, doc, _ := strings.Cut(string(raw), "## Managing boards in git")
	_, doc, _ = strings.Cut(doc, "```yaml\n# directory.yaml\n")
	doc, _, ok := strings.Cut(doc, "```")
	if !ok {
		t.Fatal("there is no example")
	}
	dir := t.TempDir()
	for _, name := range []string{"acme-tenant", "posts-signing", "posts-backend", "helpdesk-backend", "helpdesk-hook"} {
		write(t, filepath.Join(dir, name), name+strings.Repeat("s", 32))
	}
	write(t, filepath.Join(dir, "directory.yaml"), doc)
	f, err := OpenFile(filepath.Join(dir, "directory.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if b, err := f.Board(t.Context(), "posts-comments"); err != nil || b.Access != RoomMembers || b.Preset != PresetComments {
		t.Errorf("%+v %v", b, err)
	}
	if b, err := f.Board(t.Context(), "helpdesk-chat"); err != nil || b.Tenant != "acme" || b.Preset != PresetChat {
		t.Errorf("%+v %v", b, err)
	}
	for kid, board := range map[string]string{"posts-2026": "posts-comments", "helpdesk-2026": "helpdesk-chat"} {
		k, err := f.Key(t.Context(), kid)
		if err != nil {
			t.Fatal(err)
		}
		for _, b := range []string{"posts-comments", "helpdesk-chat"} {
			if k.Covers(b) != (b == board) {
				t.Errorf("%s: %s", kid, b)
			}
		}
	}
	for name, board := range map[string]string{"posts-backend": "posts-comments", "helpdesk-backend": "helpdesk-chat"} {
		c, err := f.Authenticate(t.Context(), name+strings.Repeat("s", 32))
		if err != nil {
			t.Fatal(err)
		}
		for _, b := range []string{"posts-comments", "helpdesk-chat"} {
			if c.Boards.Covers(b) != (b == board) {
				t.Errorf("%s: %s", name, b)
			}
		}
	}
}

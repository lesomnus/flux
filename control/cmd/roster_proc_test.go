package cmd_test

import (
	"bytes"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/lesomnus/payday/pdid"

	"github.com/lesomnus/flux/control/rosterapp"
)

// RosterBin names the roster these tests are run against:
//
//	GOBIN=/tmp/bin go install github.com/lesomnus/roster/cmd/roster@<version>
//	FLUX_TEST_ROSTER=/tmp/bin/roster go test ./cmd
//
// Without it they are skipped.
//
// WORKAROUND(roster#817): a process and not roster's own `rostertest`, because
// roster's server packages do not compile with the payday this module is on.
// Tracked in lesomnus/flux#4: switch to `rostertest` once roster builds against
// the current payday.
const RosterBin = "FLUX_TEST_ROSTER"

// rosterProc is a roster of its own, put up the way an operator does, by its
// command line: acme, a customer, with flux in it, and beta, whose people run
// flux.
type rosterProc struct {
	addr string
	// key is flux's deployment key.
	key        string
	acme, beta pdid.Id
	// people of acme's: the administrator, a moderator, two with no role; and
	// beta's administrator.
	admin, mia, nora, sam, op pdid.Id

	dir string
	bin string
	cmd *exec.Cmd
}

var theRoster *rosterProc

func TestMain(m *testing.M) {
	code := func() int {
		if bin := os.Getenv(RosterBin); bin != "" {
			dir, err := os.MkdirTemp("", "flux-roster")
			if err != nil {
				panic(err)
			}
			defer os.RemoveAll(dir)
			theRoster = &rosterProc{dir: dir, bin: bin}
			if err := theRoster.up(); err != nil {
				fmt.Fprintln(os.Stderr, "roster:", err)
				return 1
			}
			defer func() {
				_ = theRoster.cmd.Process.Kill()
				_ = theRoster.cmd.Wait()
			}()
		}

		return m.Run()
	}()
	os.Exit(code)
}

func (r *rosterProc) command(args ...string) *exec.Cmd {
	c := exec.Command(r.bin, args...)
	c.Dir = r.dir
	db := func(name string) string {
		return "file:" + filepath.Join(r.dir, name) + "?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_txlock=immediate"
	}
	c.Env = append(os.Environ(),
		"ROSTER_DB_DRIVER=sqlite3", "ROSTER_DB_DSN="+db("roster.db"),
		"ROSTER_CONTROL_DB_DRIVER=sqlite3", "ROSTER_CONTROL_DB_DSN="+db("control.db"),
		"ROSTER_WATCH_BROKER=memory", "ROSTER_CONTROL_WATCH_BROKER=memory", "ROSTER_SPIN_LEASE=local",
		`ROSTER_VOUCH_KEYS=["dev:XfYoVszmos0DoMNUOSy1vJfaOLVOrq7x6QiNlqRr0G8="]`,
		"ROSTER_SERVER_ADDR="+r.addr,
	)

	return c
}

func (r *rosterProc) run(args ...string) (string, error) {
	c := r.command(append([]string{"--as", "admin"}, args...)...)
	var out, said bytes.Buffer
	c.Stdout, c.Stderr = &out, &said
	if err := c.Run(); err != nil {
		return "", fmt.Errorf("%s: %w: %s", strings.Join(args, " "), err, said.String())
	}

	return out.String(), nil
}

var idIn = regexp.MustCompile(`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`)

func (r *rosterProc) up() error {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	r.addr = l.Addr().String()
	l.Close()

	c := r.command("init", "--operator", "admin", "--password-stdin")
	c.Stdin = strings.NewReader("operator-password")
	if out, err := c.CombinedOutput(); err != nil {
		return fmt.Errorf("init: %w: %s", err, out)
	}
	doc := filepath.Join(r.dir, "flux.yaml")
	if err := os.WriteFile(doc, rosterapp.Document, 0o600); err != nil {
		return err
	}

	for _, args := range [][]string{
		{"tenant", "add", "@acme"},
		{"tenant", "add", "@beta"},
		{"holder", "add", "@acme/mia"},
		{"holder", "add", "@acme/nora"},
		{"holder", "add", "@acme/sam"},
		{"app", "install", "--tenant", "acme", "--file", doc, "--administer", "admin"},
		{"app", "install", "--tenant", "beta", "--file", doc, "--administer", "admin"},
		{"host", "add", `{"tenant":{"alias":"acme"},"name":"acme.flux.test"}`},
		{"host", "add", `{"tenant":{"alias":"beta"},"name":"beta.flux.test"}`},
		{"binding", "add", `{"role":{"slug":{"alias":"flux-moderator","tenant":{"alias":"acme"}}},"holder":{"slug":{"alias":"mia","tenant":{"alias":"acme"}}}}`},
	} {
		if _, err := r.run(args...); err != nil {
			return err
		}
	}
	for of, to := range map[string]*pdid.Id{
		"tenant @acme": &r.acme, "tenant @beta": &r.beta,
		"holder @acme/admin": &r.admin, "holder @acme/mia": &r.mia, "holder @acme/nora": &r.nora,
		"holder @acme/sam": &r.sam, "holder @beta/admin": &r.op,
	} {
		kind, ref, _ := strings.Cut(of, " ")
		out, err := r.run(kind, "get", "-o", "json", ref)
		if err != nil {
			return err
		}
		id := idIn.FindString(out)
		if id == "" {
			return fmt.Errorf("%s: no id in %s", of, out)
		}
		*to = pdid.MustParse(id)
	}

	out, err := r.run("control", "key", "add", "--allow",
		"/roster.NominationService/List,/roster.FrontService/WhoseHost,/roster.SyncService/Watch", "flux")
	if err != nil {
		return err
	}
	r.key = strings.TrimSpace(out)

	r.cmd = r.command("serve")
	log, err := os.Create(filepath.Join(r.dir, "log"))
	if err != nil {
		return err
	}
	r.cmd.Stdout, r.cmd.Stderr = log, log
	if err := r.cmd.Start(); err != nil {
		return err
	}
	for range 100 {
		if c, err := net.Dial("tcp", r.addr); err == nil {
			return c.Close()
		}
		time.Sleep(100 * time.Millisecond)
	}
	b, _ := os.ReadFile(log.Name())

	return fmt.Errorf("serve: does not listen: %s", b)
}

// staffKey is a key of somebody's in acme for flux.
func (r *rosterProc) staffKey(t *testing.T, holder, name string, methods ...string) string {
	out, err := r.run("key", "add", "--tenant", "acme", "--holder", holder, "--app", "flux", "--name", name, "--allow", strings.Join(methods, ","))
	if err != nil {
		t.Fatal(err)
	}

	return strings.TrimSpace(out)
}

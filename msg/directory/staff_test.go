package directory

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/lesomnus/flux/msg/admin"
)

func TestStaff(t *testing.T) {
	long := func(s string) string { return strings.Repeat(s, minToken) }
	sum := sha256.Sum256([]byte(long("m")))
	doc := func(staff, operators string) string {
		return "operators: [" + operators + "]\ntenants:\n  - id: acme\n    secret: 0123456789abcdef\n    staff: [" + staff + "]\n"
	}
	s, err := parse([]byte(doc(
		"{name: a, role: admin, token: "+long("a")+"}, {name: m, role: moderator, token_sha256: "+hex.EncodeToString(sum[:])+"}",
		"{name: a, token: "+long("o")+"}")))
	if err != nil {
		t.Fatal(err)
	}
	f := &File{}
	f.cur.Store(s)
	for token, want := range map[string]admin.Caller{
		long("a"): {ID: "a", Name: "a", Tenant: "acme", Role: admin.RoleAdmin},
		long("m"): {ID: "m", Name: "m", Tenant: "acme", Role: admin.RoleModerator},
		long("o"): {ID: "a", Name: "a", Operator: true},
	} {
		if c, err := f.Authenticate(t.Context(), token); err != nil || !reflect.DeepEqual(*c, want) {
			t.Errorf("want %+v, got %+v %v", want, c, err)
		}
	}
	for _, token := range []string{"", "x", hex.EncodeToString(sum[:])} {
		if _, err := f.Authenticate(t.Context(), token); !errors.Is(err, admin.ErrUnauthenticated) {
			t.Errorf("%q: %v", token, err)
		}
	}

	for name, d := range map[string]string{
		"short":            doc("{name: a, role: admin, token: short}", ""),
		"none":             doc("{name: a, role: admin}", ""),
		"no role":          doc("{name: a, token: "+long("a")+"}", ""),
		"bad digest":       doc("{name: a, role: admin, token_sha256: abcd}", ""),
		"shared token":     doc("{name: a, role: admin, token: "+long("a")+"}", "{name: o, token: "+long("a")+"}"),
		"name twice":       doc("{name: a, role: admin, token: "+long("a")+"}, {name: a, role: admin, token: "+long("b")+"}", ""),
		"operator's role":  doc("", "{name: a, role: admin, token: "+long("a")+"}"),
		"name of anything": doc("{name: 'a b', role: admin, token: "+long("a")+"}", ""),
	} {
		if _, err := parse([]byte(d)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestBoardsOfStaff(t *testing.T) {
	const (
		token = "01234567890123456789012345678901"
		staff = "tenants: [{id: a, secret: 0123456789abcdef, staff: [{name: s, role: admin, token: " + token + "%s}]}]"
	)
	for boards, want := range map[string]admin.Boards{"": nil, ", boards: [posts-*, chat]": {"posts-*", "chat"}} {
		s, err := parse(fmt.Appendf(nil, staff, boards))
		if err != nil {
			t.Fatal(boards, err)
		}
		if c := s.staff[sha256.Sum256([]byte(token))]; !reflect.DeepEqual(c.Boards, want) {
			t.Errorf("%q: %v", boards, c.Boards)
		}
	}
	// None of them may be taken for a token of the whole tenant.
	for _, boards := range []string{"", " []", " ~", ` [""]`, ` ["*"]`, ` ["a*b"]`, " [a b]", " {a: b}"} {
		if _, err := parse(fmt.Appendf(nil, staff, ", boards:"+boards)); err == nil {
			t.Errorf("%q: accepted", boards)
		}
	}
	for _, boards := range []string{"[a]", "[]", "~"} {
		if _, err := parse([]byte("operators: [{name: o, token: " + token + ", boards: " + boards + "}]")); err == nil {
			t.Errorf("an operator of %s: accepted", boards)
		}
	}
}

func TestCaller(t *testing.T) {
	op := &admin.Caller{ID: "o", Operator: true}
	mod := &admin.Caller{ID: "m", Tenant: "a", Role: admin.RoleModerator}
	nobody := &admin.Caller{}
	if !op.Sees("a") || !op.Has(admin.RoleAdmin) || !mod.Sees("a") || mod.Sees("b") || mod.Sees("") ||
		mod.Has(admin.RoleAdmin) || !mod.Has(admin.RoleModerator) ||
		nobody.Sees("") || nobody.Has(admin.RoleModerator) || nobody.Has("") {
		t.Error("who may what")
	}
}

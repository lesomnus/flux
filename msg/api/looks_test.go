package api

import (
	"testing"
	"time"

	"github.com/lesomnus/flux/msg/store"
)

func TestLooks(t *testing.T) {
	var l looks
	at := func(by, tenant string) look { return look{by, store.RoomKey{Tenant: tenant, Board: "b", Room: "r"}} }
	now := time.Now()
	if l.recent(at("ann", "a"), now) {
		t.Error("nobody looked")
	}
	l.add([]look{at("ann", "a"), at("ann", "b")}, now)
	if !l.recent(at("ann", "a"), now.Add(lookEvery-1)) || l.recent(at("ann", "a"), now.Add(lookEvery)) || l.recent(at("bob", "a"), now) {
		t.Error("remembers the wrong ones, or for too long")
	}
	l.forget("a")
	if l.recent(at("ann", "a"), now) || !l.recent(at("ann", "b"), now) {
		t.Error("forgets the wrong tenant")
	}
	l.add(make([]look, maxLooks), now)
	if l.recent(at("ann", "b"), now) {
		t.Error("remembers without an end")
	}
}

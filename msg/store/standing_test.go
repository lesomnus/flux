package store

import (
	"testing"
	"time"
)

func TestStandingScopes(t *testing.T) {
	soon, late, past := time.Now().Add(time.Minute), time.Now().Add(time.Hour), time.Now().Add(-time.Minute)
	st := &Standing{
		Sanctions: []Sanction{
			{ID: 1, Kind: Mute},
			{ID: 2, Kind: Ban, Board: ptr("b"), ExpiresAt: &soon},
			{ID: 3, Kind: Ban, Board: ptr("b"), Room: ptr("r"), ExpiresAt: &late},
			{ID: 4, Kind: Ban, ExpiresAt: &past},
			{ID: 5, Kind: Mute, Board: ptr("b")},
		},
		Grants: []Grant{{Role: "writer", Board: "b"}, {Role: "writer", Board: "b", Room: ptr("r")}, {Role: "moderator", Board: "b", Room: ptr("r")}},
	}
	for _, tt := range []struct {
		board, room string
		sanction    int64
		roles       int
	}{{"b", "r", 3, 2}, {"b", "x", 2, 1}, {"b", "", 2, 1}, {"c", "r", 1, 0}} {
		if v := st.Sanction(tt.board, tt.room); v == nil || v.ID != tt.sanction {
			t.Errorf("%s/%s: %+v", tt.board, tt.room, v)
		}
		if r := st.Roles(tt.board, tt.room); len(r) != tt.roles {
			t.Errorf("%s/%s: %v", tt.board, tt.room, r)
		}
	}
	if v := (&Standing{}).Sanction("b", "r"); v != nil {
		t.Error(v)
	}
}

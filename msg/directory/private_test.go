package directory

import (
	"fmt"
	"testing"
)

func TestPrivateRooms(t *testing.T) {
	const doc = "tenants: [{id: t, secret: 0123456789abcdef}]\nboards: [{id: b, tenant: t, %s}]\n"
	none := Board{Access: RoomOpen, MemberRooms: MemberRooms{AccessOff, 20}, Direct: Direct{AccessOff, false, 8, StaffReported}}
	for given, want := range map[string]Board{
		"preset: chat": none,
		"member_rooms: {create: off}, direct: {from: off}": none,
		"access: members, member_rooms: {create: users, max: 3}, direct: {from: shared, anonymous: true, max_people: 2, staff: all}": {
			Access: RoomMembers, MemberRooms: MemberRooms{AccessUsers, 3}, Direct: Direct{AccessShared, true, 2, StaffAll},
		},
	} {
		s, err := parse(fmt.Appendf(nil, doc, given))
		if err != nil {
			t.Fatal(given, err)
		}
		if b := s.boards["b"]; b.Access != want.Access || b.MemberRooms != want.MemberRooms || b.Direct != want.Direct {
			t.Errorf("%s: %+v", given, b)
		}
	}
	for _, bad := range []string{
		"access: x", "member_rooms: {create: staff}", "member_rooms: {max: -1}", "direct: {from: anyone}",
		"direct: {max_people: 21}", "direct: {max_people: 1}", "direct: {staff: none}", "direct: {x: 1}",
	} {
		if _, err := parse(fmt.Appendf(nil, doc, bad)); err == nil {
			t.Errorf("%s is taken", bad)
		}
	}

	c := serveControl(t)
	if b, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID); err != nil || b.Access != none.Access || b.MemberRooms != none.MemberRooms || b.Direct != none.Direct {
		t.Errorf("a control plane of before: %+v %v", b, err)
	}
	c = serveControl(t)
	c.board["access"] = "members"
	c.board["memberRooms"] = obj{"create": "anyone", "max": 5}
	c.board["direct"] = obj{"from": "users", "anonymous": true, "maxPeople": 3, "staff": "all"}
	b, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID)
	if err != nil || b.Access != RoomMembers || b.MemberRooms != (MemberRooms{AccessAnyone, 5}) || b.Direct != (Direct{AccessUsers, true, 3, StaffAll}) {
		t.Errorf("%+v %v", b, err)
	}
}

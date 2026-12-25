package directory

import (
	"errors"
	"fmt"
)

// RoomAccess says who gets to know anything of a room.
type RoomAccess string

const (
	// RoomOpen is whoever reads the board.
	RoomOpen RoomAccess = "open"
	// RoomMembers is the members of the room, and staff.
	RoomMembers RoomAccess = "members"
)

func (a RoomAccess) Valid() bool { return a == RoomOpen || a == RoomMembers }

const (
	// AccessOff is nobody.
	AccessOff Access = "off"
	// AccessShared is users, with those they are in a member-only room with.
	AccessShared Access = "shared"
	// AccessStaff is staff alone.
	AccessStaff Access = "staff"
)

// MemberRooms is of the rooms that participants make and look after themselves. The
// zero value has none.
type MemberRooms struct {
	// Create says who makes them: off, anyone, users or writers. Off keeps their owners from
	// changing who is in them as well.
	Create Access `yaml:"create"`
	// Max is about how many one participant owns.
	Max int `yaml:"max"`
}

// StaffReads is how much of direct messages staff get to read.
type StaffReads string

const (
	// StaffReported is what was reported and is not dealt with, with what is around it.
	StaffReported StaffReads = "reported"
	StaffAll      StaffReads = "all"
)

// Direct is of messages between a few participants. The zero value has none.
type Direct struct {
	// From says who starts a conversation: off, users, shared or staff.
	From Access `yaml:"from"`
	// Anonymous has participants that the site did not vouch for take part.
	Anonymous bool `yaml:"anonymous"`
	// MaxPeople is how many take part in one at most.
	MaxPeople int        `yaml:"max_people"`
	Staff     StaffReads `yaml:"staff"`
}

const (
	defaultMemberRooms  = 20
	defaultDirectPeople = 8
	// MostDirectPeople bounds [Direct.MaxPeople].
	MostDirectPeople = 20
)

func (b *Board) normalizePrivate() error {
	m, d := &b.MemberRooms, &b.Direct
	def(&b.Access, RoomOpen)
	def(&m.Create, AccessOff)
	def(&d.From, AccessOff)
	def(&d.Staff, StaffReported)
	if m.Max == 0 {
		m.Max = defaultMemberRooms
	}
	if d.MaxPeople == 0 {
		d.MaxPeople = defaultDirectPeople
	}
	switch {
	case !b.Access.Valid():
		return fmt.Errorf("access is open or members, not %q", b.Access)
	case m.Create != AccessOff && !m.Create.Valid():
		return fmt.Errorf("member_rooms.create is off, anyone, users or writers, not %q", m.Create)
	case m.Max < 0:
		return errors.New("negative member_rooms.max")
	case d.From != AccessOff && d.From != AccessUsers && d.From != AccessShared && d.From != AccessStaff:
		return fmt.Errorf("direct.from is off, users, shared or staff, not %q", d.From)
	case d.MaxPeople < 2 || d.MaxPeople > MostDirectPeople:
		return fmt.Errorf("direct.max_people is 2 to %d", MostDirectPeople)
	case d.Staff != StaffReported && d.Staff != StaffAll:
		return fmt.Errorf("direct.staff is reported or all, not %q", d.Staff)
	}
	return nil
}

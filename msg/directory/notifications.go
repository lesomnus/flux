package directory

import (
	"errors"
	"fmt"
	"time"
)

// NotifyLevel is what a participant wants to be told of.
type NotifyLevel string

const (
	NotifyOff NotifyLevel = "off"
	// NotifyMentions is mentions and replies.
	NotifyMentions NotifyLevel = "mentions"
	// NotifyAll is those, and every message of the rooms they follow.
	NotifyAll NotifyLevel = "all"
)

func (l NotifyLevel) Valid() bool {
	return l == NotifyOff || l == NotifyMentions || l == NotifyAll
}

// Notifications are how participants of a board that has the feature are told of what
// they miss. A field nobody set is the default.
type Notifications struct {
	// Level is of those who chose none.
	Level NotifyLevel `yaml:"level"`
	// AutoFollow has whoever writes a message in a room follow it.
	AutoFollow bool `yaml:"auto_follow"`
	// Window is from the first message to the notification.
	Window time.Duration `yaml:"window"`
	// Pause is from one notification of a room to the next, while it is not read.
	Pause time.Duration `yaml:"pause"`
	// Daily is how many a participant gets in a day, in UTC.
	Daily int `yaml:"daily"`
	// Snippet puts the beginning of the message and the name of its sender in push
	// messages.
	Snippet bool `yaml:"snippet"`
	// DigestHour is when digests are made, in UTC.
	DigestHour int `yaml:"digest_hour"`
}

// DefaultNotifications is what a board has that says nothing.
var DefaultNotifications = Notifications{Level: NotifyAll, Window: time.Minute, Pause: 10 * time.Minute, Daily: 20}

func (n *Notifications) normalize() error {
	def(&n.Level, DefaultNotifications.Level)
	if n.Window == 0 {
		n.Window = DefaultNotifications.Window
	}
	if n.Pause == 0 {
		n.Pause = DefaultNotifications.Pause
	}
	if n.Daily == 0 {
		n.Daily = DefaultNotifications.Daily
	}
	switch {
	case !n.Level.Valid():
		return fmt.Errorf("notifications: level is off, mentions or all, not %q", n.Level)
	case n.Window < time.Second || n.Window > time.Hour:
		return errors.New("notifications: window is from 1s to 1h")
	case n.Pause < time.Second || n.Pause > 24*time.Hour:
		return errors.New("notifications: pause is from 1s to 24h")
	case n.Daily < 0 || n.Daily > 1000:
		return errors.New("notifications: daily is 1000 at most")
	case n.DigestHour < 0 || n.DigestHour > 23:
		return errors.New("notifications: digest_hour is from 0 to 23")
	}
	return nil
}

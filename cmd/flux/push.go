package main

import (
	"flag"
	"fmt"
	"strconv"
	"strings"

	"github.com/lesomnus/flux/msg/push"
)

// pushConfig says whether and where push messages go.
type pushConfig struct {
	contact string
	hosts   string
	inside  bool
}

// flags registers the settings. A bad variable is an error of what it returns.
func (c *pushConfig) flags(fs *flag.FlagSet, getenv func(string) string) error {
	var err error
	if v := getenv("FLUX_PUSH_PRIVATE"); v != "" {
		if c.inside, err = strconv.ParseBool(v); err != nil {
			err = fmt.Errorf("FLUX_PUSH_PRIVATE: %w", err)
		}
	}
	fs.StringVar(&c.contact, "push-contact", getenv("FLUX_PUSH_CONTACT"), "mailto: or https: URL of whoever runs this server, for push services; nothing is pushed when empty ($FLUX_PUSH_CONTACT)")
	fs.StringVar(&c.hosts, "push-hosts", getenv("FLUX_PUSH_HOSTS"), "hosts of push services, separated by commas, such as *.example.com, or * for any; those of the usual browsers when empty ($FLUX_PUSH_HOSTS)")
	fs.BoolVar(&c.inside, "push-private", c.inside, "let push messages go to http and to private addresses, for development ($FLUX_PUSH_PRIVATE)")
	return err
}

func (c *pushConfig) check() error {
	if c.contact == "" {
		return nil
	}
	if err := push.CheckContact(c.contact); err != nil {
		return fmt.Errorf("FLUX_PUSH_CONTACT: %w", err)
	}
	return nil
}

// services is nil for the usual ones.
func (c *pushConfig) services() (hosts []string) {
	for h := range strings.SplitSeq(c.hosts, ",") {
		if h = strings.ToLower(strings.TrimSpace(h)); h != "" {
			hosts = append(hosts, h)
		}
	}
	return hosts
}

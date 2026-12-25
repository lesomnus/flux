package main

import (
	"bytes"
	"os"
	"strings"
)

// Every secret in deploy/ has one of these in it, for this to know it by.
var examples = []string{"only-for-development", "development-directory-token", "development-secret"}

func example(s string) bool {
	for _, e := range examples {
		if strings.Contains(s, e) {
			return true
		}
	}
	return false
}

// careless lists what is right for a checkout and lets anybody in elsewhere. It is
// logged and not refused, as nothing here tells one from the other.
func (c *config) careless() (what []string) {
	if example(c.sessionSecrets) {
		what = append(what, "FLUX_SESSION_SECRETS is that of the examples: anybody can make sessions, of moderators too, and links to files")
	}
	if example(c.directory.token) {
		what = append(what, "FLUX_DIRECTORY_TOKEN is that of the examples: anybody who reaches the control plane's directory can read every tenant's secrets")
	}
	if c.directory.file != "" {
		if raw, err := os.ReadFile(c.directory.file); err == nil && example(string(bytes.ToLower(raw))) {
			what = append(what, "the directory file has secrets or tokens of the examples: anybody can sign users in, or administer everything")
		}
	}
	if example(c.files.s3.SecretKey) {
		what = append(what, "the key of the object store is that of the examples")
	}
	if c.webhooksInside {
		what = append(what, "FLUX_WEBHOOKS_PRIVATE is on: the staff of any tenant can have this server call addresses of its own network")
	}
	if c.push.inside {
		what = append(what, "FLUX_PUSH_PRIVATE is on: any visitor can have this server call addresses of its own network")
	}
	return what
}

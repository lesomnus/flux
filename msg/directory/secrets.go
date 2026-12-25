package directory

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// secretFiles are the files that a directory file names in place of its secrets, so that
// it can be shown to anybody and they need not.
type secretFiles struct {
	dir  string            // of the directory file, which names go by
	read map[string]string // what was in each
}

// fill reads what every `secret_file` and `token_file` names into the field beside it.
func (f *secretFiles) fill(doc *fileDoc) error {
	staff := func(ds []staffDoc) error {
		for i := range ds {
			if err := f.into(&ds[i].Token, &ds[i].TokenFile); err != nil {
				return fmt.Errorf("staff %q: token_file: %w", ds[i].Name, err)
			}
		}
		return nil
	}
	if err := staff(doc.Operators); err != nil {
		return err
	}
	for i := range doc.Tenants {
		t := &doc.Tenants[i]
		if err := f.into(&t.Secret, &t.SecretFile); err != nil {
			return fmt.Errorf("tenant %q: secret_file: %w", t.ID, err)
		}
		if err := staff(t.Staff); err != nil {
			return fmt.Errorf("tenant %q: %w", t.ID, err)
		}
		for j := range t.Keys {
			k := &t.Keys[j]
			if err := f.into(&k.Secret, &k.SecretFile); err != nil {
				return fmt.Errorf("key %q: secret_file: %w", k.Kid, err)
			}
		}
	}
	for i := range doc.Boards {
		b := &doc.Boards[i]
		if err := f.into(&b.Guard.Challenge.Secret, &b.Guard.Challenge.SecretFile); err != nil {
			return fmt.Errorf("board %q: challenge.secret_file: %w", b.ID, err)
		}
		if err := f.into(&b.Guard.Hook.Secret, &b.Guard.Hook.SecretFile); err != nil {
			return fmt.Errorf("board %q: hook.secret_file: %w", b.ID, err)
		}
	}
	return nil
}

func (f *secretFiles) into(secret, name *string) error {
	if *name == "" {
		return nil
	}
	if *secret != "" {
		return errors.New("the secret itself is there, too")
	}
	path := *name
	if !filepath.IsAbs(path) {
		path = filepath.Join(f.dir, path)
	}
	s, err := readSecret(path)
	if err != nil {
		return err
	}
	if s == "" {
		return fmt.Errorf("%s is empty", path)
	}
	f.read[path] = s
	*secret, *name = s, ""
	return nil
}

// same reports whether each file still has what was read from it.
func (f *secretFiles) same() bool {
	for path, was := range f.read {
		if now, err := readSecret(path); err != nil || now != was {
			return false
		}
	}
	return true
}

// readSecret leaves out the end of the last line, which editors and `echo` add.
func readSecret(path string) (string, error) {
	raw, err := os.ReadFile(path)
	return strings.TrimRight(string(raw), "\r\n"), err
}

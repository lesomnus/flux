package directory

import (
	"errors"
	"fmt"
	"strings"
)

// Files are what messages of a board may carry, where it has the feature. A field
// nobody set is the default.
type Files struct {
	// MaxBytes is of one file.
	MaxBytes int64 `yaml:"max_bytes"`
	// MaxCount is how many a message carries.
	MaxCount int `yaml:"max_count"`
	// Types are media types, `image/*` or `*/*`.
	Types []string `yaml:"types"`
	// Upload says who may, of those who may write. Users by default: whoever makes up a
	// visitor could fill the store otherwise.
	Upload Access `yaml:"upload"`
}

const (
	// maxFileBytes is what an object store takes in one request.
	maxFileBytes = 5 << 30
	maxFileCount = 20
)

// DefaultFiles is what a board has that says nothing.
var DefaultFiles = Files{
	MaxBytes: 10 << 20, MaxCount: 10, Upload: AccessUsers,
	Types: []string{"image/*", "audio/*", "video/*", "application/pdf", "text/plain"},
}

func (f *Files) normalize() error {
	if f.MaxBytes == 0 {
		f.MaxBytes = DefaultFiles.MaxBytes
	}
	if f.MaxCount == 0 {
		f.MaxCount = DefaultFiles.MaxCount
	}
	def(&f.Upload, DefaultFiles.Upload)
	if len(f.Types) == 0 {
		f.Types = DefaultFiles.Types
	}
	if f.MaxBytes < 0 || f.MaxBytes > maxFileBytes {
		return errors.New("files: max_bytes is 5 GiB at most")
	}
	if f.MaxCount < 0 || f.MaxCount > maxFileCount {
		return errors.New("files: max_count is 20 at most")
	}
	if !f.Upload.Valid() {
		return fmt.Errorf("files: unknown upload %q", f.Upload)
	}
	types := make([]string, len(f.Types))
	for i, t := range f.Types {
		t = strings.ToLower(t)
		kind, rest, ok := strings.Cut(t, "/")
		if !ok || kind == "" || rest == "" || strings.ContainsAny(t, " ;,") ||
			kind == "*" && rest != "*" || strings.Contains(rest, "*") && rest != "*" {
			return fmt.Errorf("files: %q is not a type, a kind like image/*, or */*", f.Types[i])
		}
		types[i] = t
	}
	f.Types = types
	return nil
}

// Takes reports whether files of the media type may be uploaded.
func (f *Files) Takes(typ string) bool {
	kind, _, _ := strings.Cut(typ, "/")
	for _, t := range f.Types {
		if t == "*/*" || t == typ || t == kind+"/*" {
			return true
		}
	}
	return false
}

package files

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// Receiver is a [Backend] that gets the bytes through flux.
type Receiver interface {
	// Put stores exactly size bytes, or nothing. Until all are there nothing is seen
	// of them. For an image it says how large it is, or 0.
	Put(ctx context.Context, key string, r io.Reader, size int64) (width, height int, err error)
}

// ErrSize is for an upload that is not as long as was said.
var ErrSize = errors.New("files: not the size that was asked for")

// Dir keeps files in a directory, for development and for a single server. Several
// servers need the same directory.
type Dir struct{ path string }

// temporary has what is being uploaded. It is no board's: their ids have no dot.
const temporary = ".uploading"

func NewDir(path string) (*Dir, error) {
	if path == "" {
		return nil, errors.New("files: no directory")
	}
	return &Dir{path}, nil
}

func (d *Dir) at(key string) string { return filepath.Join(d.path, filepath.FromSlash(key)) }

// Check makes the directory, and clears out what a server left behind that stopped in
// the middle of an upload.
func (d *Dir) Check(context.Context) error {
	tmp := d.at(temporary)
	if err := os.MkdirAll(tmp, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(tmp, "check-")
	if err != nil {
		return err
	}
	f.Close()
	os.Remove(f.Name())
	left, err := os.ReadDir(tmp)
	for _, e := range left {
		if i, err := e.Info(); err == nil && time.Since(i.ModTime()) > 24*time.Hour {
			os.Remove(filepath.Join(tmp, e.Name()))
		}
	}
	return err
}

func (d *Dir) Put(_ context.Context, key string, r io.Reader, size int64) (width, height int, err error) {
	f, err := os.CreateTemp(d.at(temporary), "file-")
	if err != nil {
		return 0, 0, err
	}
	defer os.Remove(f.Name()) // nothing is there any more when all went well
	defer f.Close()
	n, err := io.Copy(f, io.LimitReader(r, size+1))
	if err != nil {
		return 0, 0, err
	}
	if n != size {
		return 0, 0, ErrSize
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return 0, 0, err
	}
	width, height = Shape(f)
	if err := errors.Join(f.Sync(), f.Close()); err != nil {
		return 0, 0, err
	}
	if err := os.MkdirAll(filepath.Dir(d.at(key)), 0o700); err != nil {
		return 0, 0, err
	}
	return width, height, os.Rename(f.Name(), d.at(key))
}

func (d *Dir) Size(_ context.Context, key string) (int64, error) {
	i, err := os.Stat(d.at(key))
	if errors.Is(err, fs.ErrNotExist) {
		return 0, ErrNotFound
	}
	if err != nil {
		return 0, err
	}
	return i.Size(), nil
}

func (d *Dir) Delete(_ context.Context, key string) error {
	if err := os.Remove(d.at(key)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("files: %w", err)
	}
	return nil
}

func (d *Dir) Serve(w http.ResponseWriter, r *http.Request, key string, _ Treatment) error {
	f, err := os.Open(d.at(key))
	if errors.Is(err, fs.ErrNotExist) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	defer f.Close()
	i, err := f.Stat()
	if err != nil {
		return err
	}
	http.ServeContent(w, r, "", i.ModTime(), f)
	return nil
}

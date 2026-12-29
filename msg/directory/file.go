package directory

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"

	"go.yaml.in/yaml/v3"

	"github.com/lesomnus/flux/msg/admin"
)

// File is a [Directory] kept in one YAML file, for development and for
// self-hosting without the control plane. Its secrets may be in files of their own.
type File struct {
	path string
	raw  []byte
	with *secretFiles
	cur  atomic.Pointer[snapshot]
	read atomic.Int64 // when it last was, and good, in Unix nanoseconds
}

type snapshot struct {
	boards  map[string]*Board
	tenants map[string]*Tenant
	keys    map[string]*Key
	staff   staffTokens
}

// OpenFile reads the file once and fails when it is not right.
func OpenFile(path string) (*File, error) {
	f := &File{path: path}
	if _, err := f.Reload(); err != nil {
		return nil, err
	}
	return f, nil
}

// Watch reads the file at every interval until ctx ends. A file that does not
// parse is logged and what was read before stays. It polls the content rather
// than file events, since mounted config maps replace links, not files.
func (f *File) Watch(ctx context.Context, interval time.Duration, log *slog.Logger) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		if changed, err := f.Reload(); err != nil {
			log.Error("directory file not reloaded", "path", f.path, "error", err)
		} else if changed {
			log.Info("directory file reloaded", "path", f.path)
		}
	}
}

// Reload reads the file now. It must not be called concurrently with itself.
func (f *File) Reload() (changed bool, err error) {
	raw, err := os.ReadFile(f.path)
	if err != nil {
		return false, err
	}
	if f.raw != nil && bytes.Equal(raw, f.raw) && f.with.same() {
		f.read.Store(time.Now().UnixNano())
		return false, nil
	}
	with := &secretFiles{dir: filepath.Dir(f.path), read: map[string]string{}}
	s, err := parseFile(raw, with)
	if err != nil {
		return false, fmt.Errorf("%s: %w", f.path, err)
	}
	f.raw, f.with = raw, with
	f.cur.Store(s)
	f.read.Store(time.Now().UnixNano())
	return true, nil
}

// Age is how long ago the file was last read and good.
func (f *File) Age() time.Duration { return time.Since(time.Unix(0, f.read.Load())) }

func (f *File) Board(_ context.Context, id string) (*Board, error) {
	return get(f.cur.Load().boards, id)
}

func (f *File) Tenant(_ context.Context, id string) (*Tenant, error) {
	return get(f.cur.Load().tenants, id)
}

func (f *File) Key(_ context.Context, kid string) (*Key, error) {
	return get(f.cur.Load().keys, kid)
}

func get[T any](m map[string]*T, id string) (*T, error) {
	if v, ok := m[id]; ok {
		return v, nil
	}
	return nil, ErrNotFound
}

type fileDoc struct {
	Tenants []struct {
		ID         string `yaml:"id"`
		Secret     string `yaml:"secret"`
		SecretFile string `yaml:"secret_file"`
		Keys       []struct {
			Kid        string    `yaml:"kid"`
			Alg        string    `yaml:"alg"`
			PublicKey  string    `yaml:"public_key"`
			JWK        *JWK      `yaml:"jwk"`
			Secret     string    `yaml:"secret"`
			SecretFile string    `yaml:"secret_file"`
			Boards     yaml.Node `yaml:"boards"` // [readBoards]
		} `yaml:"keys"`
		Staff []staffDoc `yaml:"staff"`
	} `yaml:"tenants"`
	Operators []staffDoc `yaml:"operators"`
	Boards    []struct {
		ID         string    `yaml:"id"`
		Tenant     string    `yaml:"tenant"`
		Preset     Preset    `yaml:"preset"`
		Anonymity  Anonymity `yaml:"anonymity"`
		PublicRead bool      `yaml:"public_read"`
		UserIDs    bool      `yaml:"user_ids"`
		Write      Access    `yaml:"write"`
		React      Access    `yaml:"react"`
		Pin        Access    `yaml:"pin"`
		Origins    []string  `yaml:"origins"`
		Retention  struct {
			MaxAge    time.Duration `yaml:"max_age"`
			MaxEvents int64         `yaml:"max_events"`
			MaxBytes  int64         `yaml:"max_bytes"`
		} `yaml:"retention"`
		Limits     Limits     `yaml:"limits"`
		Moderation Moderation `yaml:"moderation"`
		Features   struct {
			Typing        *bool `yaml:"typing"`
			Presence      *bool `yaml:"presence"`
			RoomList      bool  `yaml:"room_list"`
			Search        bool  `yaml:"search"`
			Files         bool  `yaml:"files"`
			Notifications bool  `yaml:"notifications"`
		} `yaml:"features"`
		Presence      Presence      `yaml:"presence"`
		Files         Files         `yaml:"files"`
		Access        RoomAccess    `yaml:"access"`
		MemberRooms   MemberRooms   `yaml:"member_rooms"`
		Direct        Direct        `yaml:"direct"`
		Notifications Notifications `yaml:"notifications"`
		Guard         Guard         `yaml:"guard"`
		Render        *Render       `yaml:"render"`
		// Deprecated: the name of Render before v0.1.0, until v0.2.0.
		Content *Render `yaml:"content"`
	} `yaml:"boards"`
}

// readBoards reads the `boards` of a credential from the node of it, which tells a list with
// nothing in it from none: that must not be taken for all.
func readBoards(n yaml.Node) (bs admin.Boards, err error) {
	if n.IsZero() {
		return nil, nil
	}
	if err := n.Decode(&bs); err != nil {
		return nil, err
	}
	if len(bs) == 0 {
		return nil, errors.New("boards has none in it: leave it out for all of the tenant")
	}
	return bs, bs.Check()
}

func parseFile(raw []byte, with *secretFiles) (*snapshot, error) {
	var doc fileDoc
	dec := yaml.NewDecoder(bytes.NewReader(raw))
	dec.KnownFields(true)
	if err := dec.Decode(&doc); err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}

	if err := with.fill(&doc); err != nil {
		return nil, err
	}
	s := &snapshot{
		boards:  map[string]*Board{},
		tenants: map[string]*Tenant{},
		keys:    map[string]*Key{},
		staff:   staffTokens{},
	}
	if err := s.staff.addOperators(doc.Operators); err != nil {
		return nil, err
	}
	for _, t := range doc.Tenants {
		if t.ID == "" || len(t.Secret) < 16 {
			return nil, fmt.Errorf("tenant %q: needs an id and a secret of 16 bytes or more", t.ID)
		}
		if s.tenants[t.ID] != nil {
			return nil, fmt.Errorf("tenant %q: listed twice", t.ID)
		}
		s.tenants[t.ID] = &Tenant{ID: t.ID, Secret: []byte(t.Secret)}
		if err := s.staff.addTenant(t.ID, t.Staff); err != nil {
			return nil, err
		}

		for _, k := range t.Keys {
			key := &Key{ID: k.Kid, Tenant: t.ID, Alg: k.Alg}
			var err error
			switch {
			case k.Secret != "":
				key.Public = []byte(k.Secret)
			case k.JWK != nil:
				key.Public, err = k.JWK.Public()
			default:
				key.Public, err = ParsePEM(k.PublicKey)
			}
			if err == nil {
				key.Boards, err = readBoards(k.Boards)
			}
			if err != nil {
				return nil, fmt.Errorf("key %q: %w", k.Kid, err)
			}
			if err := key.Validate(); err != nil {
				return nil, err
			}
			if s.keys[k.Kid] != nil {
				return nil, fmt.Errorf("key %q: listed twice", k.Kid)
			}
			s.keys[k.Kid] = key
		}
	}
	for _, d := range doc.Boards {
		if d.Render != nil && d.Content != nil {
			return nil, fmt.Errorf("board %q: has both render and content, which is the old name of render: leave out content", d.ID)
		}
		b := &Board{
			ID: d.ID, Tenant: d.Tenant, Preset: d.Preset, Anonymity: d.Anonymity,
			PublicRead: d.PublicRead, UserIDs: d.UserIDs, Write: d.Write, React: d.React, Pin: d.Pin, Origins: d.Origins,
			Retention: Retention(d.Retention), Limits: d.Limits, Moderation: d.Moderation, Files: d.Files,
			Access: d.Access, MemberRooms: d.MemberRooms, Direct: d.Direct,
			Notifications: d.Notifications, Render: *cmp.Or(d.Render, d.Content, &Render{}), Guard: d.Guard, Presence: d.Presence,
		}
		if err := b.Normalize(); err != nil {
			return nil, err
		}
		// A feature nobody mentioned follows the preset.
		b.Features = Features{Typing: b.Preset == PresetChat, Presence: b.Preset == PresetChat, RoomList: d.Features.RoomList, Search: d.Features.Search, Files: d.Features.Files, Notifications: d.Features.Notifications}
		if v := d.Features.Typing; v != nil {
			b.Features.Typing = *v
		}
		if v := d.Features.Presence; v != nil {
			b.Features.Presence = *v
		}
		b.Features.Presence = b.Features.Presence || b.Presence.List.Given()
		if s.tenants[b.Tenant] == nil {
			return nil, fmt.Errorf("board %q: no tenant %q", b.ID, b.Tenant)
		}
		if s.boards[b.ID] != nil {
			return nil, fmt.Errorf("board %q: listed twice", b.ID)
		}
		s.boards[b.ID] = b
	}
	return s, nil
}

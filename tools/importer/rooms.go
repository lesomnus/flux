package importer

import (
	"errors"
	"fmt"
	"net/url"
	"path"
	"regexp"
	"strings"
)

const (
	maxRoom = 200
	// DefaultRooms is the path of a page, without the slashes around it.
	DefaultRooms = "{path}"
)

// Rooms says which room the comments of a page go to.
type Rooms struct {
	// Template has {path}, {slug}, {host}, {url}, {id} and {title}.
	Template string
	// Named are rooms by the URL, the path or the id of a page. They go first.
	Named map[string]string
}

var placeholder = regexp.MustCompile(`\{[a-z]*\}`)

// Check finds what is wrong with the template before anything is read.
func (r Rooms) Check() error {
	for _, p := range placeholder.FindAllString(r.Template, -1) {
		switch p {
		case "{path}", "{slug}", "{host}", "{url}", "{id}", "{title}":
		default:
			return fmt.Errorf("-room has %s; there are {path}, {slug}, {host}, {url}, {id} and {title}", p)
		}
	}
	return nil
}

func (r Rooms) Name(p Page) (string, error) {
	u, err := url.Parse(strings.TrimSpace(p.URL))
	if err != nil {
		u = &url.URL{}
	}
	where := strings.Trim(u.Path, "/")
	for _, k := range []string{p.URL, p.ID, u.Path, where} {
		if name := r.Named[k]; k != "" && name != "" {
			return checkRoom(name)
		}
	}
	var missing string
	name := placeholder.ReplaceAllStringFunc(r.Template, func(k string) string {
		v := ""
		switch k {
		case "{path}":
			v = where
		case "{slug}":
			if where != "" {
				v = path.Base(where)
				v = strings.TrimSuffix(v, path.Ext(v))
			}
		case "{host}":
			v = u.Host
		case "{url}":
			v = p.URL
		case "{id}":
			v = p.ID
		case "{title}":
			v = p.Title
		}
		if v = strings.TrimSpace(v); v == "" && missing == "" {
			missing = "it has no " + k
			if u.Host != "" && (k == "{path}" || k == "{slug}") {
				// Pages told apart by the query must not all end up in one room.
				missing = "its URL has no path"
			}
		}
		return v
	})
	if missing != "" {
		return "", errors.New(missing)
	}
	return checkRoom(name)
}

func checkRoom(name string) (string, error) {
	if name == "" || name == "." || name == ".." || len(name) > maxRoom || clean(name) != name {
		return "", fmt.Errorf("%q is no name of a room, which has 1 to %d bytes", cut(name, 60), maxRoom)
	}
	return name, nil
}

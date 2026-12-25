package importer

import (
	"bufio"
	"bytes"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Fields are the columns that a table has something in, by what it is.
type Fields map[string]string

// fieldNames are what a column can be. The value is of tables that call it something else.
var fieldNames = []string{
	"id", "parent", "page", "page_id", "title", "time", "edited", "author", "author_id", "email", "text", "html", "status",
}

// ParseFields reads "text=message,time=created_at". What is not named is looked for under
// its own name.
func ParseFields(s string) (Fields, error) {
	f := Fields{}
	for _, k := range fieldNames {
		f[k] = k
	}
	for part := range strings.SplitSeq(s, ",") {
		if part = strings.TrimSpace(part); part == "" {
			continue
		}
		k, v, ok := strings.Cut(part, "=")
		if !ok || !slices.Contains(fieldNames, k) {
			return nil, fmt.Errorf("-fields has %q; it takes %s, each with = and a column", part, strings.Join(fieldNames, ", "))
		}
		f[k] = v
	}
	return f, nil
}

// CSV reads a table whose first line names the columns.
func CSV(r io.Reader, f Fields) (*Source, error) {
	c := csv.NewReader(r)
	head, err := c.Read()
	if err != nil {
		return nil, fmt.Errorf("the CSV has no first line with names: %w", err)
	}
	return table("csv", f, slices.Values(head), func() (map[string]string, error) {
		row, err := c.Read()
		if err != nil {
			return nil, err
		}
		m := make(map[string]string, len(head))
		for i, v := range row {
			m[head[i]] = v
		}
		return m, nil
	})
}

// JSON reads an array of objects, or objects one after another. A name of a field may be a
// path, as in author.name.
func JSON(r io.Reader, f Fields) (*Source, error) {
	b := bufio.NewReader(r)
	d := json.NewDecoder(b)
	d.UseNumber()
	array := false
	for {
		c, err := b.Peek(1)
		if err != nil {
			return nil, errors.New("the JSON is empty")
		}
		if len(bytes.TrimSpace(c)) > 0 {
			array = c[0] == '['
			break
		}
		_, _ = b.Discard(1)
	}
	if array {
		_, _ = d.Token()
	}
	return table("json", f, nil, func() (map[string]string, error) {
		if array && !d.More() {
			if _, err := d.Token(); err != nil {
				return nil, fmt.Errorf("the JSON ends too early")
			}
			return nil, io.EOF
		}
		var v map[string]any
		if err := d.Decode(&v); err != nil {
			return nil, err
		}
		m := map[string]string{}
		flatten(m, "", v)
		return m, nil
	})
}

func flatten(out map[string]string, prefix string, v map[string]any) {
	for k, x := range v {
		switch x := x.(type) {
		case map[string]any:
			flatten(out, prefix+k+".", x)
		case string:
			out[prefix+k] = x
		case json.Number:
			out[prefix+k] = x.String()
		case bool:
			out[prefix+k] = strconv.FormatBool(x)
		}
	}
}

func table(name string, f Fields, head func(func(string) bool), next func() (map[string]string, error)) (*Source, error) {
	src := &Source{Name: name}
	has := map[string]bool{}
	if head != nil {
		for k := range head {
			has[k] = true
		}
	}
	for n := 1; ; n++ {
		row, err := next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("row %d: %w", n, err)
		}
		if head == nil {
			for k := range maps.Keys(row) {
				has[k] = true
			}
		}
		get := func(k string) string { return strings.TrimSpace(row[f[k]]) }
		c := Comment{
			Page: Page{ID: get("page_id"), URL: get("page"), Title: get("title")},
			ID:   get("id"), Parent: get("parent"), Text: row[f["text"]],
			Author: Author{Key: get("author_id"), Name: get("author"), Email: get("email")},
		}
		if c.Text == "" {
			c.Text = Text(row[f["html"]])
		}
		if c.ID == "" {
			// It has none, and must be the same the next time.
			c.ID = strings.Join([]string{"row", get("time"), c.Author.Key, c.Author.Name, c.Text}, "\x00")
		}
		if c.Parent == "0" || c.Parent == c.ID {
			c.Parent = ""
		}
		if c.TS, err = parseTime(get("time")); err != nil {
			return nil, fmt.Errorf("row %d: %w", n, err)
		}
		if v := get("edited"); v != "" {
			if c.Edited, err = parseTime(v); err != nil {
				return nil, fmt.Errorf("row %d: %w", n, err)
			}
		}
		switch v := strings.ToLower(get("status")); v {
		case "", "1", "approved", "published", "public", "visible", "ok", "true":
		case "0", "2", "pending", "hold", "unapproved", "false":
			c.Gone = "waiting for approval"
		case "spam":
			c.Gone = "spam"
		case "4", "deleted", "trash", "removed":
			c.Gone = "deleted"
		default:
			return nil, fmt.Errorf("row %d: the status %q is none of approved, pending, spam and deleted", n, v)
		}
		src.Comments = append(src.Comments, c)
	}
	if len(src.Comments) == 0 {
		return src, nil
	}
	for _, need := range [][]string{{"time"}, {"text", "html"}, {"page", "page_id"}} {
		if !slices.ContainsFunc(need, func(k string) bool { return has[f[k]] }) {
			return nil, fmt.Errorf("no column for %s; it has %s. Name one with -fields %s=COLUMN",
				strings.Join(need, " or "), strings.Join(slices.Sorted(maps.Keys(has)), ", "), need[0])
		}
	}
	return src, nil
}

// parseTime reads RFC 3339, the same without a zone, which is taken for UTC, and seconds or
// milliseconds since 1970.
func parseTime(s string) (time.Time, error) {
	for _, layout := range []string{time.RFC3339, "2006-01-02T15:04:05", "2006-01-02 15:04:05Z07:00", time.DateTime, "2006-01-02 15:04", time.DateOnly} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, nil
		}
	}
	if v, err := strconv.ParseFloat(s, 64); err == nil && v > 0 && v < 1e14 {
		if v > 1e11 {
			v /= 1000
		}
		return time.UnixMilli(int64(v * 1000)), nil
	}
	return time.Time{}, fmt.Errorf("%q is no time like 2024-05-01T10:00:00Z", s)
}

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestImportDryRun(t *testing.T) {
	none := func(string) string { return "" }
	dir := t.TempDir()
	write := func(name, s string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	const disqus = "../../tools/importer/testdata/disqus.xml"
	var out bytes.Buffer
	err := importHistory(t.Context(), []string{
		"disqus", "-board", "b", "-file", disqus, "-dry-run",
		"-map", write("map.csv", "https://chairs.example/?p=77, number-77\n"), "-users", write("users.csv", "ada,u1\n"),
	}, none, &out)
	if s := out.String(); err != nil || !strings.Contains(s, "https://chairs.example/?p=77 -> number-77: 1 comments") ||
		!strings.Contains(s, "1 of them users") || !strings.HasSuffix(s, "nothing was sent\n") {
		t.Error(err, s)
	}
	out.Reset()
	file := write("export", `{"kind":"export"}
{"kind":"grant"}
{"kind":"room","board":"b","room":"r"}
{"kind":"event","board":"b","room":"r","event":{"ts":"2020-01-01T00:00:00Z"}}
{"kind":"end","lines":4}
`)
	err = importHistory(t.Context(), []string{"flux", "-board", "b", "-file", file, "-dry-run"}, none, &out)
	if s := out.String(); err != nil || !strings.HasPrefix(s, "r -> r: 1 events\n1 events in 1 rooms") || !strings.Contains(s, "left out: 1 lines, grant") {
		t.Error(err, s)
	}

	for _, args := range [][]string{
		{}, {"-board", "b"}, {"disqus"}, {"disqus", "-board", "b"}, {"nothing", "-board", "b", "-dry-run"}, {"giscus", "-board", "b", "-dry-run"},
		{"disqus", "-board", "b", "-dry-run", "-file", disqus, "-room", "{pth}"}, {"disqus", "-board", "b", "-dry-run", disqus},
	} {
		if err := importHistory(t.Context(), args, none, &out); err == nil {
			t.Error("took", args)
		}
	}
}

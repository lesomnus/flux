package main

import (
	"cmp"
	"context"
	"encoding/csv"
	"errors"
	"flag"
	"fmt"
	"io"
	"maps"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/lesomnus/flux/tools/importer"
)

const importUsage = `usage: flux import SOURCE -board BOARD [flags]

SOURCE is flux, disqus, wordpress, remark42, commento, csv, json, giscus or utterances.
The staff token is in FLUX_TOKEN, the token of GitHub in GITHUB_TOKEN. See docs/import.md.
`

// importHistory is `flux import`. It is a client of the admin API, and needs no database.
func importHistory(ctx context.Context, args []string, getenv func(string) string, out io.Writer) error {
	fs := flag.NewFlagSet("flux import", flag.ContinueOnError)
	fs.Usage = func() {
		fmt.Fprint(fs.Output(), importUsage)
		fs.PrintDefaults()
	}
	var (
		at       = fs.String("url", cmp.Or(getenv("FLUX_URL"), "http://localhost:8080"), "where flux is ($FLUX_URL)")
		board    = fs.String("board", "", "the board that everything goes to")
		file     = fs.String("file", "-", "the export, packed with gzip or not; - is the standard input")
		room     = fs.String("room", "", "the name of a room, of {path}, {slug}, {host}, {url}, {id} and {title} of the page (default {path}, and {id} for flux)")
		named    = fs.String("map", "", "a CSV of pages and rooms: the URL, path or id of a page, and the room for it")
		people   = fs.String("users", "", "a CSV of authors and users: the id, username or e-mail address of an author, and the site's id of the user")
		source   = fs.String("source", "", "tells apart what comes from several sites of the same kind; the same in each run")
		dry      = fs.Bool("dry-run", false, "read and count, and send nothing to flux")
		fields   = fs.String("fields", "", "csv, json: what the columns are called, as text=message,time=created_at")
		from     = fs.String("from-board", "", "flux: the board of the export (default the same as -board)")
		repo     = fs.String("repo", "", "giscus, utterances: owner/name")
		category = fs.String("category", "", "giscus: only discussions of this category")
		label    = fs.String("label", "", "utterances: only issues with this label")
		all      = fs.Bool("all", false, "giscus, utterances: also what people started, not the widget")
		github   = fs.String("github-api", "https://api.github.com/graphql", "giscus, utterances: the GraphQL of another GitHub")
	)
	if len(args) == 0 || strings.HasPrefix(args[0], "-") {
		args = append([]string{""}, args...)
	}
	kind := args[0]
	err := fs.Parse(args[1:])
	if errors.Is(err, flag.ErrHelp) {
		return nil
	}
	if err != nil {
		return err
	}
	widget := kind == "giscus" || kind == "utterances"
	switch {
	case kind == "":
		return errors.New("no source: flux import SOURCE, one of flux, disqus, wordpress, remark42, commento, csv, json, giscus and utterances")
	case fs.NArg() > 0:
		return fmt.Errorf("%q is no flag; the export is -file", fs.Arg(0))
	case *board == "":
		return errors.New("no board: give -board")
	case !*dry && getenv("FLUX_TOKEN") == "":
		return errors.New("no staff token: set FLUX_TOKEN to one with the role admin, or give -dry-run")
	case widget && (*repo == "" || getenv("GITHUB_TOKEN") == ""):
		return errors.New("give -repo owner/name, and set GITHUB_TOKEN to a token that can read it")
	}
	rooms := importer.Rooms{Template: cmp.Or(*room, importer.DefaultRooms)}
	if kind == "flux" {
		rooms.Template = cmp.Or(*room, "{id}")
	}
	if err := rooms.Check(); err != nil {
		return err
	}
	if rooms.Named, err = pairs(*named, false); err != nil {
		return err
	}
	users, err := pairs(*people, true)
	if err != nil {
		return err
	}
	target := &importer.Target{
		URL: *at, Token: getenv("FLUX_TOKEN"), Board: *board, HTTP: &http.Client{Timeout: 2 * time.Minute},
	}

	var in io.Reader
	if !widget {
		f := os.Stdin
		if *file != "-" {
			if f, err = os.Open(*file); err != nil {
				return err
			}
			defer f.Close()
		}
		if in, err = importer.Plain(f); err != nil {
			return err
		}
	}
	if kind == "flux" {
		if *people != "" {
			return errors.New("-users is not for flux: the export says who the users are")
		}
		if *dry {
			target = nil
		}
		return importFlux(ctx, &importer.Flux{Target: target, Board: cmp.Or(*from, *board), Rooms: rooms}, in, out)
	}

	read := map[string]func(io.Reader) (*importer.Source, error){
		"disqus": importer.Disqus, "wordpress": importer.WordPress, "remark42": importer.Remark42, "commento": importer.Commento,
	}[kind]
	var src *importer.Source
	switch {
	case read != nil:
		src, err = read(in)
	case kind == "csv" || kind == "json":
		var f importer.Fields
		if f, err = importer.ParseFields(*fields); err != nil {
			return err
		}
		if kind == "csv" {
			src, err = importer.CSV(in, f)
		} else {
			src, err = importer.JSON(in, f)
		}
	case widget:
		src, err = importer.GitHub{
			API: *github, Token: getenv("GITHUB_TOKEN"), Repo: *repo, Issues: kind == "utterances",
			Category: *category, Label: *label, All: *all, HTTP: &http.Client{Timeout: time.Minute},
		}.Read(ctx)
	default:
		return fmt.Errorf("%q is no source; there are flux, disqus, wordpress, remark42, commento, csv, json, giscus and utterances", kind)
	}
	if err != nil {
		return err
	}
	if *source != "" {
		src.Name += ":" + *source
	}
	plan, report := importer.Plan(src, importer.Options{Rooms: rooms, Users: users})
	fmt.Fprint(out, report)
	if *dry {
		for i, r := range plan {
			if i == 20 {
				fmt.Fprintf(out, "and %d more rooms\n", len(plan)-i)
				break
			}
			fmt.Fprintf(out, "%s -> %s: %d comments\n", r.Pages[0], r.Name, r.Comments)
			for _, p := range r.Pages[1:] {
				fmt.Fprintf(out, "  and %s\n", p)
			}
		}
		fmt.Fprintln(out, "nothing was sent")
		return nil
	}

	failed := 0
	for i, r := range plan {
		got, err := target.Import(ctx, r.Name, r.Lines)
		if err != nil {
			failed++
			fmt.Fprintf(out, "[%d/%d] %s: NOT DONE: %v\n", i+1, len(plan), r.Name, err)
			if ctx.Err() != nil || errors.Is(err, importer.ErrToken) {
				return err
			}
			continue
		}
		fmt.Fprintf(out, "[%d/%d] %s: %s\n", i+1, len(plan), r.Name, got)
	}
	return notDone(failed)
}

func notDone(failed int) error {
	if failed == 0 {
		return nil
	}
	return fmt.Errorf("%d rooms are not done; run it again, and what is there is left alone", failed)
}

func importFlux(ctx context.Context, f *importer.Flux, in io.Reader, out io.Writer) error {
	rooms, events, failed := 0, 0, 0
	f.Done = func(from, room string, lines int, got importer.Result, err error) {
		rooms++
		events += lines
		switch {
		case err != nil:
			failed++
			fmt.Fprintf(out, "%s: NOT DONE: %v\n", from, err)
		case f.Target != nil:
			fmt.Fprintf(out, "%s -> %s: %s\n", from, room, got)
		case rooms <= 20:
			fmt.Fprintf(out, "%s -> %s: %d events\n", from, room, lines)
		}
	}
	left, err := f.Move(ctx, in)
	fmt.Fprintf(out, "%d events in %d rooms of the board %s\n", events, rooms, f.Board)
	for _, kind := range slices.Sorted(maps.Keys(left)) {
		fmt.Fprintf(out, "left out: %d lines, %s\n", left[kind], kind)
	}
	if f.Target == nil {
		fmt.Fprintln(out, "nothing was sent")
	}
	return errors.Join(err, notDone(failed))
}

// pairs reads a CSV of two columns, without a line of names.
func pairs(file string, lower bool) (map[string]string, error) {
	if file == "" {
		return nil, nil
	}
	f, err := os.Open(file)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	r := csv.NewReader(f)
	r.FieldsPerRecord, r.TrimLeadingSpace = 2, true
	rows, err := r.ReadAll()
	if err != nil {
		return nil, fmt.Errorf("%s: %w", file, err)
	}
	m := make(map[string]string, len(rows))
	for _, row := range rows {
		k := strings.TrimSpace(row[0])
		m[k] = strings.TrimSpace(row[1])
		if lower && strings.Contains(k, "@") {
			m[strings.ToLower(k)] = m[k]
		}
	}
	return m, nil
}

package importer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// GitHub reads the discussions that giscus makes, or the issues that utterances makes.
type GitHub struct {
	// API is where its GraphQL answers.
	API   string
	Token string
	Repo  string // owner/name
	// Issues are what to read in place of discussions.
	Issues bool
	// Category is the only one of discussions, and Label of issues, that is read. Any when empty.
	Category string
	Label    string
	// All reads those, too, that no widget made: people start some by themselves.
	All  bool
	HTTP *http.Client
}

// The numbers are small since it is by them that GitHub counts what a query costs.
const (
	githubComment = `id body createdAt lastEditedAt isMinimized author { login ... on User { name } }
		reactions(first: 100) { totalCount nodes { content createdAt user { login name } } }`
	githubReplies  = `replies(first: 10, after: $replies) { pageInfo { hasNextPage endCursor } nodes { ` + githubComment + ` } }`
	githubThreads  = `pageInfo { hasNextPage endCursor } nodes { id number title body author { login } `
	githubDiscuss  = `query($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) { threads: discussions(first: 50, after: $after) { ` + githubThreads + ` category { name slug } } } } }`
	githubIssues   = `query($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) { threads: issues(first: 50, after: $after) { ` + githubThreads + ` labels(first: 50) { nodes { name } } } } } }`
	githubOfTalk   = `query($id: ID!, $after: String, $replies: String) { node(id: $id) { ... on Discussion { comments(first: 30, after: $after) { pageInfo { hasNextPage endCursor } nodes { ` + githubComment + ` ` + githubReplies + ` } } } } }`
	githubOfIssue  = `query($id: ID!, $after: String) { node(id: $id) { ... on Issue { comments(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { ` + githubComment + ` } } } } }`
	githubMoreOnes = `query($id: ID!, $replies: String) { node(id: $id) { ... on DiscussionComment { ` + githubReplies + ` } } }`
)

type (
	githubPage struct {
		HasNextPage bool   `json:"hasNextPage"`
		EndCursor   string `json:"endCursor"`
	}
	githubUser struct {
		Login string `json:"login"`
		Name  string `json:"name"`
	}
	githubThread struct {
		ID       string      `json:"id"`
		Number   int         `json:"number"`
		Title    string      `json:"title"`
		Body     string      `json:"body"`
		Author   *githubUser `json:"author"`
		Category struct {
			Name string `json:"name"`
			Slug string `json:"slug"`
		} `json:"category"`
		Labels struct {
			Nodes []struct {
				Name string `json:"name"`
			} `json:"nodes"`
		} `json:"labels"`
	}
	githubNodes struct {
		PageInfo githubPage      `json:"pageInfo"`
		Nodes    []githubMessage `json:"nodes"`
	}
	githubMessage struct {
		ID        string      `json:"id"`
		Body      string      `json:"body"`
		Created   time.Time   `json:"createdAt"`
		Edited    *time.Time  `json:"lastEditedAt"`
		Minimized bool        `json:"isMinimized"`
		Author    *githubUser `json:"author"`
		Reactions struct {
			Total int `json:"totalCount"`
			Nodes []struct {
				Content string      `json:"content"`
				Created time.Time   `json:"createdAt"`
				User    *githubUser `json:"user"`
			} `json:"nodes"`
		} `json:"reactions"`
		Replies githubNodes `json:"replies"`
	}
)

var (
	githubKeys = map[string]string{
		"THUMBS_UP": "👍", "THUMBS_DOWN": "👎", "LAUGH": "😄", "HOORAY": "🎉",
		"CONFUSED": "😕", "HEART": "❤️", "ROCKET": "🚀", "EYES": "👀",
	}
	githubBots = []string{"giscus", "giscus[bot]", "utterances-bot", "utterances", "utterances[bot]"}
	// Both widgets end what they write with a link whose text is the URL.
	githubLink = regexp.MustCompile(`\[(https?://[^\]\s]+)\]\((https?://[^)\s]+)\)`)
)

func (g GitHub) Read(ctx context.Context) (*Source, error) {
	owner, name, ok := strings.Cut(g.Repo, "/")
	if !ok || owner == "" || name == "" {
		return nil, errors.New("-repo is owner/name")
	}
	src := &Source{Name: "github"}
	list, comments := githubDiscuss, githubOfTalk
	if g.Issues {
		list, comments = githubIssues, githubOfIssue
	}
	for after := (*string)(nil); ; {
		var out struct {
			Repository *struct {
				Threads struct {
					PageInfo githubPage     `json:"pageInfo"`
					Nodes    []githubThread `json:"nodes"`
				} `json:"threads"`
			} `json:"repository"`
		}
		if err := g.query(ctx, list, map[string]any{"owner": owner, "name": name, "after": after}, &out); err != nil {
			return nil, err
		}
		if out.Repository == nil {
			return nil, fmt.Errorf("GitHub knows no %s, or does not tell this token", g.Repo)
		}
		for _, t := range out.Repository.Threads.Nodes {
			if !g.wants(t) {
				src.skip("a discussion or an issue that is not asked for")
				continue
			}
			if err := g.thread(ctx, src, comments, t); err != nil {
				return nil, err
			}
		}
		info := out.Repository.Threads.PageInfo
		if !info.HasNextPage {
			return src, nil
		}
		after = &info.EndCursor
	}
}

func (g GitHub) wants(t githubThread) bool {
	if g.Category != "" && !g.Issues && !strings.EqualFold(t.Category.Name, g.Category) && !strings.EqualFold(t.Category.Slug, g.Category) {
		return false
	}
	if g.Label != "" && g.Issues {
		found := false
		for _, l := range t.Labels.Nodes {
			found = found || strings.EqualFold(l.Name, g.Label)
		}
		if !found {
			return false
		}
	}
	return g.All || t.Author != nil && slices.Contains(githubBots, t.Author.Login)
}

func (g GitHub) thread(ctx context.Context, src *Source, comments string, t githubThread) error {
	page := Page{ID: strconv.Itoa(t.Number), Title: t.Title}
	if links := githubLink.FindAllStringSubmatch(t.Body, -1); len(links) > 0 {
		page.URL = links[len(links)-1][2]
	}
	for after := (*string)(nil); ; {
		var out struct {
			Node struct {
				Comments githubNodes `json:"comments"`
			} `json:"node"`
		}
		if err := g.query(ctx, comments, map[string]any{"id": t.ID, "after": after}, &out); err != nil {
			return err
		}
		for _, m := range out.Node.Comments.Nodes {
			src.Comments = append(src.Comments, githubOne(src, page, "", m))
			for replies := m.Replies; ; {
				for _, r := range replies.Nodes {
					src.Comments = append(src.Comments, githubOne(src, page, m.ID, r))
				}
				if !replies.PageInfo.HasNextPage {
					break
				}
				var more struct {
					Node struct {
						Replies githubNodes `json:"replies"`
					} `json:"node"`
				}
				if err := g.query(ctx, githubMoreOnes, map[string]any{"id": m.ID, "replies": replies.PageInfo.EndCursor}, &more); err != nil {
					return err
				}
				replies = more.Node.Replies
			}
		}
		info := out.Node.Comments.PageInfo
		if !info.HasNextPage {
			return nil
		}
		after = &info.EndCursor
	}
}

func githubOne(src *Source, page Page, parent string, m githubMessage) Comment {
	c := Comment{Page: page, ID: m.ID, Parent: parent, Author: githubAuthor(m.Author), TS: m.Created, Text: m.Body}
	if m.Edited != nil {
		c.Edited = *m.Edited
	}
	if m.Minimized {
		c.Gone = "hidden on GitHub"
	}
	for _, r := range m.Reactions.Nodes {
		c.Reactions = append(c.Reactions, Reaction{Author: githubAuthor(r.User), Key: githubKeys[r.Content], TS: r.Created})
	}
	for range m.Reactions.Total - len(m.Reactions.Nodes) {
		src.skip("a reaction, after 100 on one comment")
	}
	return c
}

// githubAuthor is the one that GitHub shows for those who left, when there is none.
func githubAuthor(u *githubUser) Author {
	if u == nil || u.Login == "" {
		return Author{Key: "ghost", Name: "ghost"}
	}
	if u.Name == "" {
		u.Name = u.Login
	}
	return Author{Key: u.Login, Name: u.Name}
}

func (g GitHub) query(ctx context.Context, query string, vars map[string]any, out any) error {
	body, err := json.Marshal(map[string]any{"query": query, "variables": vars})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", g.API, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+g.Token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "flux-import")
	res, err := g.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 64<<20))
	if err != nil {
		return err
	}
	var answer struct {
		Data    json.RawMessage `json:"data"`
		Message string          `json:"message"`
		Errors  []struct {
			Message string `json:"message"`
		} `json:"errors"`
	}
	err = json.Unmarshal(raw, &answer)
	switch {
	case res.StatusCode != http.StatusOK:
		return fmt.Errorf("GitHub answers %d %s", res.StatusCode, answer.Message)
	case err != nil:
		return fmt.Errorf("the answer of GitHub: %w", err)
	case len(answer.Errors) > 0:
		return fmt.Errorf("GitHub: %s", answer.Errors[0].Message)
	}
	return json.Unmarshal(answer.Data, out)
}

package main

import (
	"bytes"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

func TestExportAndPurge(t *testing.T) {
	url := os.Getenv("FLUX_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("FLUX_TEST_DATABASE_URL is not set; run scripts/test.sh")
	}
	getenv := func(k string) string { return map[string]string{"FLUX_DATABASE_URL": url}[k] }
	st, err := store.Open(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	tenant := "cli-" + uuid.NewString()
	for _, sub := range []string{"u1", "u2"} {
		p := &session.Participant{ID: session.ParticipantID(tenant, session.KindUser, sub), Kind: session.KindUser, Name: sub, Subject: sub}
		body := "by " + sub
		k := store.RoomKey{Tenant: tenant, Board: "b", Room: "r"}
		if _, _, err := st.Append(t.Context(), k, p, store.Draft{ID: uuid.NewString(), Type: store.TypeMessage, Body: &body}); err != nil {
			t.Fatal(err)
		}
	}

	var out bytes.Buffer
	if err := export(t.Context(), []string{"-tenant", tenant}, getenv, &out); err != nil {
		t.Fatal(err)
	}
	if s := out.String(); !strings.Contains(s, "by u1") || !strings.Contains(s, "by u2") || !strings.HasSuffix(s, `{"kind":"end","lines":6}`+"\n") {
		t.Error(s)
	}
	out.Reset()
	if err := export(t.Context(), []string{"-tenant", tenant, "-user", "u1"}, getenv, &out); err != nil {
		t.Fatal(err)
	}
	if s := out.String(); !strings.Contains(s, "by u1") || strings.Contains(s, "by u2") {
		t.Error(s)
	}

	for _, args := range [][]string{{}, {"-tenant", tenant}, {"-tenant", tenant, "-confirm", "x"}} {
		if err := purge(t.Context(), args, getenv, &out); err == nil {
			t.Error("purged without a word", args)
		}
	}
	out.Reset()
	if err := purge(t.Context(), []string{"-tenant", tenant, "-confirm", tenant}, getenv, &out); err != nil {
		t.Fatal(err)
	}
	if s := out.String(); s != "removed 1 rooms and 2 events of "+tenant+"\n" {
		t.Error(s)
	}
	if err := export(t.Context(), []string{}, getenv, &out); err == nil {
		t.Error("exported nobody")
	}
}

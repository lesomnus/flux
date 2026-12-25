package directory

import "testing"

func TestFilesPolicy(t *testing.T) {
	b := Board{ID: "b", Tenant: "t"}
	if err := b.Normalize(); err != nil {
		t.Fatal(err)
	}
	f := b.Files
	if f.MaxBytes != 10<<20 || f.MaxCount != 10 || f.Upload != AccessAnyone {
		t.Errorf("%+v", f)
	}
	for typ, want := range map[string]bool{"image/png": true, "image/svg+xml": true, "application/pdf": true, "application/zip": false, "text/html": false} {
		if f.Takes(typ) != want {
			t.Errorf("%s: %v", typ, !want)
		}
	}
	if b.Files = (Files{Types: []string{"*/*"}}); b.Normalize() != nil || !b.Files.Takes("application/zip") {
		t.Error("*/* does not take everything")
	}
	for _, bad := range []Files{
		{MaxBytes: -1}, {MaxBytes: 6 << 30}, {MaxCount: 21}, {Upload: "nobody"},
		{Types: []string{"png"}}, {Types: []string{"*/png"}}, {Types: []string{"image/p*"}}, {Types: []string{"image/"}},
	} {
		if b.Files = bad; b.Normalize() == nil {
			t.Errorf("%+v is accepted", bad)
		}
	}
}

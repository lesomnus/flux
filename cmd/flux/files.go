package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"time"

	"github.com/lesomnus/flux/msg/files"
	"github.com/lesomnus/flux/msg/session"
)

// filesConfig says where the files of messages are kept.
type filesConfig struct {
	kind string
	url  string
	ttl  time.Duration
	dir  string
	s3   files.S3Config
}

// flags registers the settings. A bad variable is an error of what it returns.
func (c *filesConfig) flags(fs *flag.FlagSet, getenv func(string) string) error {
	var err error
	ttl := files.DefaultTTL
	if v := getenv("FLUX_FILES_TTL"); v != "" {
		if ttl, err = time.ParseDuration(v); err != nil {
			err = fmt.Errorf("FLUX_FILES_TTL: %w", err)
		}
	}
	fs.StringVar(&c.kind, "files", getenv("FLUX_FILES"), "where files of messages are kept: s3, dir, or nowhere when empty ($FLUX_FILES)")
	fs.StringVar(&c.url, "files-url", getenv("FLUX_FILES_URL"), "URL at which browsers reach this server for files ($FLUX_FILES_URL)")
	fs.DurationVar(&c.ttl, "files-ttl", ttl, "life of a link to a file of a board that is not public ($FLUX_FILES_TTL)")
	fs.StringVar(&c.dir, "files-dir", getenv("FLUX_FILES_DIR"), "directory, with dir ($FLUX_FILES_DIR)")
	fs.StringVar(&c.s3.URL, "files-s3-url", getenv("FLUX_FILES_S3_URL"), "URL of the bucket, with s3 ($FLUX_FILES_S3_URL)")
	fs.StringVar(&c.s3.PublicURL, "files-s3-public-url", getenv("FLUX_FILES_S3_PUBLIC_URL"), "the same as browsers reach it, when that is another ($FLUX_FILES_S3_PUBLIC_URL)")
	fs.StringVar(&c.s3.Region, "files-s3-region", getenv("FLUX_FILES_S3_REGION"), "region of the bucket; us-east-1 when empty ($FLUX_FILES_S3_REGION)")
	fs.StringVar(&c.s3.AccessKey, "files-s3-access-key", getenv("FLUX_FILES_S3_ACCESS_KEY"), "access key id ($FLUX_FILES_S3_ACCESS_KEY)")
	// Not a flag: it would show in the process list.
	c.s3.SecretKey = getenv("FLUX_FILES_S3_SECRET_KEY")
	return err
}

func (c *filesConfig) check() error {
	switch {
	case c.kind == "":
		return nil
	case c.kind != "s3" && c.kind != "dir":
		return fmt.Errorf("files are kept in s3 or dir, not %q", c.kind)
	case c.ttl < time.Minute:
		return errors.New("FLUX_FILES_TTL is a minute at least")
	case c.url == "":
		return errors.New("files need FLUX_FILES_URL")
	}
	_, err := c.backend()
	return err
}

func (c *filesConfig) backend() (files.Backend, error) {
	if c.kind == "s3" {
		s, err := files.NewS3(c.s3)
		if err != nil {
			return nil, err // not a nil *S3 in an interface
		}
		return s, nil
	}
	d, err := files.NewDir(c.dir)
	if err != nil {
		return nil, err
	}
	return d, nil
}

// open is nil when no files are kept. An object store that does not work is only logged,
// since it may come back, and everything else works without it.
func (c *filesConfig) open(ctx context.Context, secrets []session.Secret, log *slog.Logger) (*files.Service, error) {
	if c.kind == "" {
		return nil, nil
	}
	b, err := c.backend()
	if err != nil {
		return nil, err
	}
	keys := make([][]byte, len(secrets))
	for i, s := range secrets {
		keys[i] = s.Key
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := b.Check(ctx); err != nil {
		if c.kind == "dir" {
			return nil, err
		}
		log.Error("the object store does not work; files cannot be sent until it does", "error", err)
	}
	return files.New(files.Config{Backend: b, URL: c.url, TTL: c.ttl, Secrets: keys})
}

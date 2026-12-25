package files

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"
)

// Store puts bytes that flux has in its hand where the files are.
func (s *Service) Store(ctx context.Context, key, typ string, raw []byte) error {
	switch b := s.Backend.(type) {
	case Receiver:
		_, _, err := b.Put(ctx, key, bytes.NewReader(raw), int64(len(raw)))
		return err
	case *S3:
		return b.put(ctx, key, typ, raw)
	}
	return errors.New("files: the store takes nothing from flux itself")
}

func (s *S3) put(ctx context.Context, key, typ string, raw []byte) error {
	link := s.presign(http.MethodPut, s.inside, key, s.now(), time.Minute,
		map[string]string{"Content-Type": typ, "Content-Length": strconv.Itoa(len(raw))}, nil)
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, link, bytes.NewReader(raw))
	if err != nil {
		return errors.New("files: the URL of the bucket is not good")
	}
	req.Header.Set("Content-Type", typ)
	res, err := s.client.Do(req)
	if err != nil {
		return errors.New("files: the object store does not answer") // the error has the signed URL in it
	}
	defer res.Body.Close()
	if res.StatusCode/100 != 2 {
		_, err = refusal(res)
		return err
	}
	return nil
}

// EmojiURL links to the image of an emoji, which anybody may have.
func (s *Service) EmojiURL(board, id string) string {
	return s.base + "/v1/boards/" + board + "/emoji/" + id
}

package host

import (
	"context"
	"errors"
	"io"
	"time"

	"github.com/apv022/sol/sdk/go/sol"
)

var noTime time.Time

// blobReader seeks in a Sol blob, so a video can be skipped through without fetching all of it.
type blobReader struct {
	ctx        context.Context
	api        sol.API
	hash, from string
	size, at   int64
	body       io.ReadCloser
}

func (b *blobReader) close() {
	if b.body != nil {
		b.body.Close()
		b.body = nil
	}
}

func (b *blobReader) Read(p []byte) (int, error) {
	if b.at >= b.size {
		return 0, io.EOF
	}
	if b.body == nil {
		rc, err := b.api.GetBlob(b.ctx, b.hash, sol.BlobOptions{From: b.from, Offset: b.at})
		if err != nil {
			return 0, err
		}
		b.body = rc
	}
	n, err := b.body.Read(p)
	b.at += int64(n)
	return n, err
}

func (b *blobReader) Seek(off int64, whence int) (int64, error) {
	switch whence {
	case io.SeekCurrent:
		off += b.at
	case io.SeekEnd:
		off += b.size
	}
	if off < 0 {
		return 0, errors.New("before the start")
	}
	if off != b.at {
		b.close()
		b.at = off
	}
	return off, nil
}

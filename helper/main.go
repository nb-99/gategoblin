package main

import (
	"bufio"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"unicode/utf8"

	"github.com/betterleaks/betterleaks/v2/redact"
	"github.com/betterleaks/betterleaks/v2/regexp/re2"
	"github.com/betterleaks/betterleaks/v2/scan"
)

const (
	maxFrameBytes = 8 << 20
	maxSpans      = 65536
)

var (
	betterleaksVersion string // Set from the source pin at link time.
	engine             = re2.RE2{}
	errInvalidArgs     = errors.New("invalid arguments")
	errInvalidID       = errors.New("invalid request id")
	errFrameTooLarge   = errors.New("frame exceeds limit")
	errInvalidUTF8     = errors.New("invalid utf-8")
	errTooManySpans    = errors.New("span count exceeds limit")
	errInvalidSpan     = errors.New("invalid span")
)

func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stdout); err != nil {
		os.Exit(1)
	}
}

func newRedactor(matchLimit int) (*redact.Redactor, error) {
	return redact.New(
		redact.WithWorkers(2),
		redact.WithRegexEngine(engine),
		redact.WithMaxSpanMatches(matchLimit),
	)
}

func run(args []string, r io.Reader, w io.Writer) error {
	if len(args) != 0 {
		return errInvalidArgs
	}
	redactor, err := newRedactor(maxSpans)
	if err != nil {
		return err
	}
	if _, err := io.WriteString(w, "gategoblin/1 betterleaks/"+betterleaksVersion+" "+engine.Version()+" lazy\n"); err != nil {
		return err
	}
	return serve(redactor, r, w)
}

func serve(redactor *redact.Redactor, r io.Reader, w io.Writer) error {
	in := bufio.NewReader(r)
	out := bufio.NewWriter(w)
	var reqHeader [8]byte

	for {
		if _, err := io.ReadFull(in, reqHeader[:]); err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}

		id := binary.BigEndian.Uint32(reqHeader[0:4])
		if id == 0 {
			return errInvalidID
		}
		length := binary.BigEndian.Uint32(reqHeader[4:8])
		if length > maxFrameBytes {
			return errFrameTooLarge
		}

		var input string
		if length > 0 {
			payload := make([]byte, length)
			if _, err := io.ReadFull(in, payload); err != nil {
				return err
			}
			if !utf8.Valid(payload) {
				return errInvalidUTF8
			}
			input = string(payload)
		}

		spans, err := redactor.Spans(input)
		if err != nil {
			return err
		}
		if err := writeResponse(out, id, length, spans); err != nil {
			return err
		}
		if err := out.Flush(); err != nil {
			return err
		}
	}
}

func writeResponse(w io.Writer, id, origLen uint32, spans []scan.Span) error {
	if len(spans) > maxSpans {
		return errTooManySpans
	}
	limit := int(origLen)
	prevEnd := 0
	for _, span := range spans {
		if span.Start < prevEnd || span.End <= span.Start || span.End > limit {
			return errInvalidSpan
		}
		prevEnd = span.End
	}

	var header [12]byte
	binary.BigEndian.PutUint32(header[0:4], id)
	binary.BigEndian.PutUint32(header[4:8], origLen)
	binary.BigEndian.PutUint32(header[8:12], uint32(len(spans)))
	if _, err := w.Write(header[:]); err != nil {
		return err
	}

	var entry [8]byte
	for _, span := range spans {
		binary.BigEndian.PutUint32(entry[0:4], uint32(span.Start))
		binary.BigEndian.PutUint32(entry[4:8], uint32(span.End))
		if _, err := w.Write(entry[:]); err != nil {
			return err
		}
	}
	return nil
}

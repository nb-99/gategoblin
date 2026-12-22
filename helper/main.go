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
	// A batch carries a table of field lengths before the LF-joined input.
	batchFlag       = 1 << 31
	reuseStandalone = 1 << 31
	maxFields       = 4096
	rejectedBatch   = 1 << 31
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
	errInvalidBatch    = errors.New("invalid batch")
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
	if _, err := io.WriteString(w, "gategoblin/2 betterleaks/"+betterleaksVersion+" "+engine.Version()+" lazy\n"); err != nil {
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
		encoded := binary.BigEndian.Uint32(reqHeader[4:8])
		length := encoded &^ batchFlag
		if length > maxFrameBytes {
			return errFrameTooLarge
		}
		var sizes []uint32
		if encoded&batchFlag != 0 {
			var count uint32
			if err := binary.Read(in, binary.BigEndian, &count); err != nil || count < 2 || count > maxFields {
				return errInvalidBatch
			}
			sizes = make([]uint32, count)
			if err := binary.Read(in, binary.BigEndian, sizes); err != nil {
				return err
			}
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

		spans, prefix, rejected, err := scanFields(redactor, input, sizes)
		if err != nil {
			return err
		}
		if rejected {
			// A refusal confirms only the prefix that the helper checked.
			err = binary.Write(out, binary.BigEndian, [3]uint32{id, encoded, rejectedBatch | uint32(prefix)})
		} else {
			err = writeResponse(out, id, encoded, spans)
		}
		if err != nil {
			return err
		}
		if err := out.Flush(); err != nil {
			return err
		}
	}
}

// Every standalone finding must survive at its exact offset in the combined
// scan. Only then can the caller rely on its literal repeats and apply trust.
// Match-limit and offset-mismatch refusals return rejected=true with the count
// of fields confirmed before the refusal.
func scanFields(r *redact.Redactor, input string, sizes []uint32) (spans []scan.Span, prefix int, rejected bool, err error) {
	if len(sizes) == 0 {
		spans, err := r.Spans(input)
		return spans, 0, false, err
	}
	var individual []scan.Span
	start := 0
	for i, encoded := range sizes {
		size := encoded &^ reuseStandalone
		end := start + int(size)
		if i+1 == len(sizes) {
			if end != len(input) {
				return nil, 0, false, errInvalidBatch
			}
		} else if end >= len(input) || input[end] != '\n' {
			return nil, 0, false, errInvalidBatch
		}
		// The client can prove an unchanged standalone check was empty.
		// The complete joined scan below still checks contextual repeats.
		if size > 0 && encoded&reuseStandalone == 0 {
			spans, err := r.Spans(input[start:end])
			if err != nil {
				if errors.Is(err, scan.ErrSpanMatchLimit) {
					return nil, i, true, nil
				}
				return nil, 0, false, err
			}
			if len(individual)+len(spans) > maxSpans {
				// The frame is already consumed. Do not scan the remaining
				// fields, especially the potentially dense single-line wire.
				return nil, i + 1, true, nil
			}
			for _, span := range spans {
				span.Start += start
				span.End += start
				individual = append(individual, span)
			}
		}
		start = end + 1
	}
	combined, err := r.Spans(input)
	if err != nil {
		if errors.Is(err, scan.ErrSpanMatchLimit) {
			return nil, len(sizes), true, nil
		}
		return nil, 0, false, err
	}
	for _, span := range combined {
		if len(individual) > 0 && individual[0].Start == span.Start && individual[0].End == span.End {
			individual = individual[1:]
		}
	}
	if len(individual) != 0 {
		return nil, len(sizes), true, nil
	}
	return combined, 0, false, nil
}

func writeResponse(w io.Writer, id, origLen uint32, spans []scan.Span) error {
	if len(spans) > maxSpans {
		return errTooManySpans
	}
	limit := int(origLen &^ batchFlag)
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

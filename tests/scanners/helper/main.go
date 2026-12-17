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
)

const maxFrameBytes = 8 << 20

var (
	errInvalidArgs   = errors.New("invalid arguments")
	errFrameTooLarge = errors.New("frame exceeds limit")
	errInvalidUTF8   = errors.New("invalid utf-8")
)

func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stdout); err != nil {
		os.Exit(1)
	}
}

func run(args []string, r io.Reader, w io.Writer) error {
	opts := []redact.Option{redact.WithWorkers(2)}
	switch {
	case len(args) == 1:
	case len(args) == 2 && args[1] == "precompile":
		opts = append(opts, redact.WithPrecompile())
	default:
		return errInvalidArgs
	}
	switch args[0] {
	case "re2":
		opts = append(opts, redact.WithRegexEngine(re2.RE2{}))
	case "stdlib":
	default:
		return errInvalidArgs
	}

	redactor, err := redact.New(opts...)
	if err != nil {
		return err
	}

	in := bufio.NewReader(r)
	out := bufio.NewWriter(w)
	var header [8]byte

	for {
		if _, err := io.ReadFull(in, header[:]); err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}

		id := binary.BigEndian.Uint32(header[0:4])
		length := binary.BigEndian.Uint32(header[4:8])
		if length > maxFrameBytes {
			return errFrameTooLarge
		}

		var payload []byte
		if length > 0 {
			payload = make([]byte, length)
			if _, err := io.ReadFull(in, payload); err != nil {
				return err
			}
			if !utf8.Valid(payload) {
				return errInvalidUTF8
			}
		}

		result, err := redactor.String(string(payload))
		if err != nil {
			return err
		}
		if len(result) > maxFrameBytes {
			return errFrameTooLarge
		}

		binary.BigEndian.PutUint32(header[0:4], id)
		binary.BigEndian.PutUint32(header[4:8], uint32(len(result)))
		if _, err := out.Write(header[:]); err != nil {
			return err
		}
		if _, err := out.WriteString(result); err != nil {
			return err
		}
		if err := out.Flush(); err != nil {
			return err
		}
	}
}

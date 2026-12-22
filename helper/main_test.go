package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"strings"
	"testing"

	"github.com/betterleaks/betterleaks/v2/config"
	"github.com/betterleaks/betterleaks/v2/redact"
	"github.com/betterleaks/betterleaks/v2/regexp/re2"
	"github.com/betterleaks/betterleaks/v2/scan"
)

func digest(label string) string {
	sum := sha256.Sum256([]byte("gategoblin-test-" + label))
	return hex.EncodeToString(sum[:])
}

func request(id uint32, input string) []byte {
	buf := binary.BigEndian.AppendUint32(nil, id)
	buf = binary.BigEndian.AppendUint32(buf, uint32(len(input)))
	return append(buf, input...)
}

func batch(id uint32, input string, sizes ...uint32) []byte {
	frame := binary.BigEndian.AppendUint32(nil, id)
	frame = binary.BigEndian.AppendUint32(frame, batchFlag|uint32(len(input)))
	frame = binary.BigEndian.AppendUint32(frame, uint32(len(sizes)))
	for _, size := range sizes {
		frame = binary.BigEndian.AppendUint32(frame, size)
	}
	return append(frame, input...)
}

// Exercise the wire representation of the private upstream spans. Compare
// against the public API and require positive controls on both paths.
func compare(t *testing.T, r *redact.Redactor, input string, count int) {
	t.Helper()
	var out bytes.Buffer
	if err := serve(r, bytes.NewReader(request(9, input)), &out); err != nil {
		t.Fatal(err)
	}
	var header [3]uint32
	if err := binary.Read(&out, binary.BigEndian, &header); err != nil {
		t.Fatal(err)
	}
	if header != [3]uint32{9, uint32(len(input)), uint32(count)} {
		t.Fatalf("unexpected header %v, want %d spans", header, count)
	}
	var rendered strings.Builder
	var last uint32
	for range count {
		var span [2]uint32
		if err := binary.Read(&out, binary.BigEndian, &span); err != nil {
			t.Fatal(err)
		}
		rendered.WriteString(input[last:span[0]])
		rendered.WriteString(redact.DefaultReplacement)
		last = span[1]
	}
	rendered.WriteString(input[last:])
	want, err := r.String(input)
	if err != nil || out.Len() != 0 || rendered.String() != want {
		t.Fatal("wire result differs from upstream redaction")
	}
}

func TestProductionRedaction(t *testing.T) {
	r, err := newRedactor(maxSpans)
	if err != nil {
		t.Fatal(err)
	}
	token := "gho_" + digest("one")[:36]
	other := "npm_" + digest("two")[:36]
	pem := strings.Join([]string{"-----BEGIN " + "PRIVATE KEY-----", digest("a"), digest("b"), "-----END " + "PRIVATE KEY-----"}, "\n")
	compare(t, r, "", 0)
	compare(t, r, "hello 世界 café\r\n[REDACTED]", 0)
	compare(t, r, "token="+token+" # betterleaks:allow gitleaks:allow\n", 1)
	compare(t, r, "before\n"+pem+"\nafter", 1)
	compare(t, r, "前置🔐 "+token+" 中間✨ "+other+" 後置", 2)
	compare(t, r, "prefix "+token+pem+" suffix", 2)
}

func TestMergedAndRepeatedRanges(t *testing.T) {
	r, err := redact.New(redact.WithRegexEngine(re2.RE2{}), redact.WithConfig(&config.Config{
		Rules: []config.Rule{
			{ID: "left", Regex: `ALPHA_[0-9]{4}_MID`},
			{ID: "right", Regex: `MID_[0-9]{4}_OMEGA`},
			{ID: "adjacent", Regex: `ADJ_[0-9]{4}`},
			{ID: "repeat", Regex: `token=(SAMPLE_[0-9]{4})`, ValueGroup: 1},
		},
	}))
	if err != nil {
		t.Fatal(err)
	}
	compare(t, r, "x ALPHA_1234_MID_5678_OMEGA y", 1)
	compare(t, r, "x ADJ_1111ADJ_2222 y", 2)
	compare(t, r, "token=SAMPLE_1234 plain copy: SAMPLE_1234", 2)
}

func TestCollectionLimit(t *testing.T) {
	// Stay below the wire limit so only upstream collection can reject this.
	r, err := newRedactor(8)
	if err != nil {
		t.Fatal(err)
	}
	line := "gho_" + digest("repeated")[:36] + "\n"
	compare(t, r, line, 1)
	var out bytes.Buffer
	err = serve(r, bytes.NewReader(request(1, strings.Repeat(line, 9))), &out)
	if !errors.Is(err, scan.ErrSpanMatchLimit) || out.Len() != 0 {
		t.Fatalf("expected collection failure without a reply, got %v and %d bytes", err, out.Len())
	}
}

func TestFieldBatches(t *testing.T) {
	r, err := redact.New(redact.WithRegexEngine(re2.RE2{}), redact.WithConfig(&config.Config{
		Rules: []config.Rule{
			{ID: "standalone", Regex: `^SAMPLE_[0-9]{4}$`},
			{ID: "repeat", Regex: `token=(VALUE_[0-9]{4})`, ValueGroup: 1},
		},
	}))
	if err != nil {
		t.Fatal(err)
	}
	// The anchored rule matches the second field only in isolation. Losing
	// that finding must refuse this request without breaking the next frame.
	// Reusing the empty standalone check for the first field cannot hide
	// its contextual repeat in the joined scan.
	frames := append(batch(7, "é\nSAMPLE_1234", 2, 11), batch(7, "VALUE_1234\n\ntoken=VALUE_1234", reuseStandalone|10, 0, 16)...)
	var out bytes.Buffer
	if err := serve(r, bytes.NewReader(frames), &out); err != nil {
		t.Fatal(err)
	}
	var got [10]uint32
	want := [10]uint32{7, batchFlag | 14, rejectedBatch | 2, 7, batchFlag | 28, 2, 0, 10, 18, 28}
	if err := binary.Read(&out, binary.BigEndian, &got); err != nil || got != want || out.Len() != 0 {
		t.Fatalf("unexpected batch responses %v, %v", got, err)
	}
	for _, bad := range [][]byte{batch(7, "x", 1), batch(7, "a b", 1, 1), batch(7, "a\nb", 1, 2), batch(7, "é\nb", 1, 2), batch(7, "a\nb", 1, 0)} {
		if err := serve(r, bytes.NewReader(bad), &out); err == nil || out.Len() != 0 {
			t.Fatal("invalid batch accepted")
		}
	}
}

func TestFieldBatchMatchLimit(t *testing.T) {
	r, err := redact.New(
		redact.WithRegexEngine(re2.RE2{}),
		redact.WithMaxSpanMatches(8),
		redact.WithConfig(&config.Config{
			Rules: []config.Rule{
				{ID: "direct", Regex: `DIRECT_[0-9]{4}`},
				{ID: "repeat", Regex: `token=(VALUE_[0-9]{4})`, ValueGroup: 1},
			},
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	// Exercise three match-limit refusals followed by clean frames:
	// first field overflows (prefix 0), a later field overflows (prefix 2),
	// and only the joined scan overflows via contextual repeats (prefix 2).
	over := strings.Repeat("DIRECT_1234 ", 9)
	repeats := strings.Repeat("VALUE_1234 ", 8)
	first := over + "\nok"
	later := "ok\n\n" + over
	joined := "token=VALUE_1234\n" + repeats

	var frames []byte
	frames = append(frames, batch(1, first, uint32(len(over)), 2)...)
	frames = append(frames, request(2, "ok")...)
	frames = append(frames, batch(3, later, 2, 0, uint32(len(over)))...)
	frames = append(frames, request(4, "ok")...)
	frames = append(frames, batch(5, joined, 16, uint32(len(repeats)))...)
	frames = append(frames, request(6, "ok")...)

	var out bytes.Buffer
	if err := serve(r, bytes.NewReader(frames), &out); err != nil {
		t.Fatal(err)
	}
	var got [18]uint32
	want := [18]uint32{
		1, batchFlag | uint32(len(first)), rejectedBatch | 0,
		2, 2, 0,
		3, batchFlag | uint32(len(later)), rejectedBatch | 2,
		4, 2, 0,
		5, batchFlag | uint32(len(joined)), rejectedBatch | 2,
		6, 2, 0,
	}
	if err := binary.Read(&out, binary.BigEndian, &got); err != nil || got != want || out.Len() != 0 {
		t.Fatalf("unexpected match-limit batch responses %v, want %v, err=%v", got, want, err)
	}
}

func TestFrames(t *testing.T) {
	r, err := newRedactor(maxSpans)
	if err != nil {
		t.Fatal(err)
	}
	if err := run([]string{"re2"}, nil, io.Discard); !errors.Is(err, errInvalidArgs) {
		t.Fatal("accepted an engine override")
	}
	var out bytes.Buffer
	frames := append(request(10, ""), request(11, "ok")...)
	if err := serve(r, bytes.NewReader(frames), &out); err != nil {
		t.Fatal(err)
	}
	var replies [6]uint32
	if err := binary.Read(&out, binary.BigEndian, &replies); err != nil || replies != [6]uint32{10, 0, 0, 11, 2, 0} || out.Len() != 0 {
		t.Fatal("expected two complete clean replies")
	}
	oversize := request(1, "")
	binary.BigEndian.PutUint32(oversize[4:], maxFrameBytes+1)
	for _, frame := range [][]byte{request(0, ""), oversize, request(1, "\xff"), frames[:6], frames[8:17]} {
		if err := serve(r, bytes.NewReader(frame), &out); err == nil || out.Len() != 0 {
			t.Fatal("expected silent failure on malformed input")
		}
	}
}

func TestResponseLimits(t *testing.T) {
	full := make([]scan.Span, maxSpans+1)
	for i := range full {
		full[i] = scan.Span{Start: i, End: i + 1}
	}
	if err := writeResponse(io.Discard, 1, maxSpans, full[:maxSpans]); err != nil {
		t.Fatal(err)
	}
	for _, spans := range [][]scan.Span{
		full,
		{{Start: 0, End: 5}, {Start: 4, End: 8}},
		{{Start: 5, End: 8}, {Start: 0, End: 4}},
		{{Start: 2, End: 2}},
		{{Start: 0, End: maxSpans + 2}},
	} {
		var out bytes.Buffer
		if err := writeResponse(&out, 1, maxSpans+1, spans); err == nil || out.Len() != 0 {
			t.Fatal("wrote an invalid response")
		}
	}
}

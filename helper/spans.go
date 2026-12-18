package redact

import (
	"context"

	"github.com/betterleaks/betterleaks/v2/scan"
	"github.com/betterleaks/betterleaks/v2/sources"
)

// Spans returns the final merged and literal-repeat UTF-8 byte spans that
// String would redact in src.
func (r *Redactor) Spans(src string) ([]scan.Span, error) {
	matches, err := r.detectSpans(context.Background(), sources.Fragment{Raw: src})
	if err != nil {
		return nil, err
	}
	return matches.spans, nil
}

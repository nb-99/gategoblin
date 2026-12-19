import { isUtf8 } from "node:buffer";

// Match OpenCode 2.5.0's data URL decoding for the supported text subset.
// A file or media reference would be read only after admission screening.
const header = /^data:text\/plain(?:;charset=utf-8)?(;base64)?,/i;

// OpenCode 2.5.0 sniffs bytes even for declared text/plain. After rejecting
// invalid UTF-8 and binary controls, these signatures can still select media
// in core/src/mime.ts and ai/src/utils/media-type.ts. Offsets count bytes.
function hasMediaSignature(text: string) {
  const prefix = Buffer.from(text.slice(0, 12)).toString("latin1", 0, 12);
  return (
    /^(?:%PDF-|GIF8[79]a|fLaC)/.test(prefix) ||
    (prefix.length === 12 && prefix.startsWith("ftyp", 4)) ||
    /^RIFF.{4}(?:WEBP|WAVE|AVI )/s.test(prefix) ||
    /^FORM.{4}(?:AIFF|AIFC)/s.test(prefix)
  );
}

// GNU grep appends erase-to-end-of-line (ESC[K) to its style changes.
// Strip that pair for scanning without interpreting other terminal commands.
export function unstyled(text: string) {
  return text.replace(/\x1b\[[\d;]*m(?:\x1b\[K)?/g, "");
}

export function checkedText(text: string) {
  const plain = unstyled(text);
  if (
    /[\x00-\x08\x0e-\x1f]/.test(plain) ||
    hasMediaSignature(text) ||
    (plain !== text && hasMediaSignature(plain))
  )
    throw new Error(
      "Remove media and unsupported terminal controls from inline text.",
    );
  // ESC is the only remaining control counted by OpenCode's isText.
  // Above 30% it can classify even a valid UTF-8 log as binary or PDF.
  if (plain !== text) {
    const limit = Buffer.byteLength(text) * 0.3;
    let count = 0;
    for (
      let i = text.indexOf("\x1b");
      i !== -1;
      i = text.indexOf("\x1b", i + 1)
    )
      if (++count > limit)
        throw new Error("Remove excessive styling from the inline text.");
  }
  return { text, plain };
}

export function inlineText(uri: string, remaining: number) {
  const match = header.exec(uri);
  if (!match || !uri.startsWith("data:"))
    throw new Error(
      "Use an inline data:text/plain URL instead of a file path, stored media or another media type.",
    );

  const start = match[0].length;
  const base64 = Boolean(match[1]);
  const firstEscape = base64 ? -1 : uri.indexOf("%", start);
  const limit = base64
    ? 4 * Math.ceil(remaining / 3)
    : firstEscape < 0
      ? remaining
      : remaining * 3;
  if (uri.length - start > limit)
    throw new Error("Reduce the prompt and its attachments to 8 MiB.");

  const payload = uri.slice(start);
  if (!base64) {
    // Each valid %XX encodes one byte. Bound allocation before decoding
    // mixed raw and escaped Unicode, including mostly unescaped input.
    let bytes = Buffer.byteLength(payload);
    for (
      let i = firstEscape;
      i >= 0 && bytes > remaining;
      i = uri.indexOf("%", i + 3)
    )
      bytes -= 2;
    if (bytes > remaining)
      throw new Error("Reduce the prompt and its attachments to 8 MiB.");
  }
  let text: string;
  try {
    if (base64) {
      const bytes = Buffer.from(payload, "base64");
      if (
        bytes.length > remaining ||
        bytes.toString("base64") !== payload ||
        !isUtf8(bytes)
      )
        throw new Error();
      text = bytes.toString("utf8");
    } else {
      text = firstEscape < 0 ? payload : decodeURIComponent(payload);
      if (!text.isWellFormed()) throw new Error();
    }
  } catch {
    // Never echo an untrusted URI or a decoder error to the host.
    throw new Error("Use percent-encoded or base64 UTF-8 text.");
  }
  return checkedText(text);
}

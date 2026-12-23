import { isUtf8 } from "node:buffer";

// GNU grep appends erase-to-end-of-line (ESC[K) to its style changes.
// Strip that pair for scanning without interpreting other terminal commands.
export function unstyled(text: string) {
  return text.replace(/\x1b\[[\d;]*m(?:\x1b\[K)?/g, "");
}

function hexDigit(code: number) {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

const SCANNABLE_MIME =
  /^(?:text\/|application\/(?:json|xml|yaml|x-yaml|toml|javascript|[a-z0-9.+-]+\+(?:json|xml))$)/;

export type InlineAttachment =
  { kind: "text"; text: string; mime: string } | { kind: "passthrough" };

// Decode inline UTF-8 text data: URLs within the shared text budget.
// Non-text media, binary payloads and non-data URIs pass through untouched.
export function decodeInlineText(
  uri: string,
  maxBytes: number,
  fallbackMime?: string,
): InlineAttachment {
  if (!uri.startsWith("data:")) return { kind: "passthrough" };
  const comma = uri.indexOf(",");
  if (comma === -1) return { kind: "passthrough" };

  const parts = uri.slice(5, comma).split(";");
  const declared = parts[0]!.trim().toLowerCase();
  const fallback = fallbackMime?.split(";")[0]!.trim().toLowerCase();
  const mime = declared || fallback || "text/plain";
  const octetStream = mime === "application/octet-stream";
  if (!octetStream && !SCANNABLE_MIME.test(mime))
    return { kind: "passthrough" };

  const base64 = parts.some((part) => part.trim().toLowerCase() === "base64");
  const payload = uri.slice(comma + 1);
  let text: string;
  if (base64) {
    if (payload.length > 4 * Math.ceil(maxBytes / 3)) {
      if (octetStream) return { kind: "passthrough" };
      throw new Error("Reduce scannable inline text to 8 MiB.");
    }
    const bytes = Buffer.from(payload, "base64");
    if (bytes.length > maxBytes) {
      if (octetStream) return { kind: "passthrough" };
      throw new Error("Reduce scannable inline text to 8 MiB.");
    }
    if (bytes.includes(0) || !isUtf8(bytes)) return { kind: "passthrough" };
    text = bytes.toString("utf8");
  } else {
    const firstEscape = payload.indexOf("%");
    if (firstEscape < 0) {
      if (Buffer.byteLength(payload) > maxBytes) {
        if (octetStream) return { kind: "passthrough" };
        throw new Error("Reduce scannable inline text to 8 MiB.");
      }
      if (!payload.isWellFormed() || payload.includes("\0"))
        return { kind: "passthrough" };
      text = payload;
    } else {
      if (payload.length > maxBytes * 3) {
        if (octetStream) return { kind: "passthrough" };
        throw new Error("Reduce scannable inline text to 8 MiB.");
      }
      let bytes = Buffer.byteLength(payload);
      for (
        let i = firstEscape;
        bytes > maxBytes && i >= 0;
        i = payload.indexOf("%", i + 3)
      )
        bytes -= 2;
      if (bytes > maxBytes) {
        if (octetStream) return { kind: "passthrough" };
        throw new Error("Reduce scannable inline text to 8 MiB.");
      }
      if (!payload.isWellFormed()) return { kind: "passthrough" };
      // WHATWG percent-decoding: decode valid %XX pairs into bytes and leave
      // stray '%' characters literal so readable text like "100%" is screened
      // while non-UTF-8 byte escapes like "%FF" still pass through as binary.
      const raw = Buffer.from(payload, "utf8");
      let out = 0;
      for (let i = 0; i < raw.length; i++) {
        if (raw[i] === 0x25 && i + 2 < raw.length) {
          const hi = hexDigit(raw[i + 1]!);
          const lo = hexDigit(raw[i + 2]!);
          if (hi >= 0 && lo >= 0) {
            raw[out++] = (hi << 4) | lo;
            i += 2;
            continue;
          }
        }
        raw[out++] = raw[i]!;
      }
      const decoded = raw.subarray(0, out);
      if (decoded.length > maxBytes) {
        if (octetStream) return { kind: "passthrough" };
        throw new Error("Reduce scannable inline text to 8 MiB.");
      }
      if (decoded.includes(0) || !isUtf8(decoded))
        return { kind: "passthrough" };
      text = decoded.toString("utf8");
    }
  }

  return { kind: "text", text, mime };
}

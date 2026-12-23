import { isUtf8 } from "node:buffer";

// Match OpenCode 2.6.7's attachment size limit and MIME sniffing in
// packages/core/src/session/prompt.ts, packages/core/src/mime.ts and
// packages/ai/src/utils/media-type.ts.
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const DIB_HEADERS = new Set([12, 16, 40, 52, 56, 64, 108, 124]);
const BASE64_BODY = /^[A-Za-z0-9+/]*$/;

function startsWith(bytes: Uint8Array, prefix: readonly number[]) {
  return (
    bytes.length >= prefix.length &&
    prefix.every((value, index) => bytes[index] === value)
  );
}

function ascii(bytes: Uint8Array, start: number, end: number) {
  let out = "";
  for (let i = start; i < end && i < bytes.length; i++)
    out += String.fromCharCode(bytes[i]!);
  return out;
}

function hasOpenCodeMediaHeader(bytes: Uint8Array) {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return true;
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return true;
  const sig6 = ascii(bytes, 0, 6);
  if (sig6 === "GIF87a" || sig6 === "GIF89a") return true;
  if (bytes.length >= 18 && startsWith(bytes, [0x42, 0x4d])) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const pixels = view.getUint32(10, true);
    const dib = view.getUint32(14, true);
    if (DIB_HEADERS.has(dib) && pixels >= 14 + dib) return true;
  }
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return true;
  if (bytes.length >= 12) {
    const head4 = ascii(bytes, 0, 4);
    const tag = ascii(bytes, 8, 12);
    if (
      head4 === "RIFF" &&
      (tag === "WEBP" || tag === "WAVE" || tag === "AVI ")
    )
      return true;
    if (head4 === "FORM" && (tag === "AIFF" || tag === "AIFC")) return true;
    if (ascii(bytes, 4, 8) === "ftyp") return true;
  }
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return true;
  if (
    bytes.length >= 4 &&
    startsWith(bytes, [0x49, 0x44, 0x33]) &&
    bytes[3]! >= 2 &&
    bytes[3]! <= 4
  )
    return true;
  if (bytes.length >= 3 && bytes[0] === 0xff) {
    const b1 = bytes[1]!;
    const b2 = bytes[2]!;
    if ((b1 & 0xf6) === 0xf0) return true;
    const layer = (b1 >> 1) & 0x03;
    if (
      (b1 & 0xe0) === 0xe0 &&
      ((b1 >> 3) & 0x03) !== 1 &&
      (layer === 1 || layer === 2) &&
      b2 >> 4 !== 0x0f &&
      ((b2 >> 2) & 0x03) !== 0x03
    )
      return true;
  }
  if (startsWith(bytes, [0x4f, 0x67, 0x67, 0x53, 0x00])) return true;
  if (startsWith(bytes, [0x66, 0x4c, 0x61, 0x43])) return true;
  return false;
}

// OpenCode 2.6.7's Mime.isText validates UTF-8 with TextDecoder(..., { stream: true }),
// which accepts a trailing 1-3 byte incomplete multi-byte UTF-8 sequence.
function isStreamingUtf8(bytes: Uint8Array) {
  if (isUtf8(bytes)) return true;
  for (let trim = 1; trim <= 3 && trim <= bytes.length; trim++) {
    const split = bytes.length - trim;
    if (!isUtf8(bytes.subarray(0, split))) continue;
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(split), {
        stream: true,
      });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function isOpenCodeTextBytes(bytes: Uint8Array) {
  if (bytes.length === 0) return true;
  if (bytes.includes(0) || !isStreamingUtf8(bytes)) return false;
  const limit = bytes.length * 0.3;
  let controls = 0;
  for (let i = 0, n = bytes.length; i < n; i++) {
    const byte = bytes[i]!;
    if (
      byte < 32 &&
      (byte < 9 || byte > 13) &&
      ++controls > limit &&
      controls / n > 0.3
    )
      return false;
  }
  return true;
}

function canonicalBase64Bytes(payload: string) {
  if (payload.length === 0) return 0;
  if (payload.length % 4 !== 0) return -1;
  const tail = payload.slice(-4);
  if (
    !BASE64_BODY.test(payload.slice(0, -4)) ||
    Buffer.from(tail, "base64").toString("base64") !== tail
  )
    return -1;
  const padding = tail.endsWith("==") ? 2 : tail.endsWith("=") ? 1 : 0;
  return (payload.length / 4) * 3 - padding;
}

function hasMediaSignature(text: string) {
  return hasOpenCodeMediaHeader(Buffer.from(text.slice(0, 18), "utf8"));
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

export type DataAttachment =
  { kind: "text"; text: string; plain: string } | { kind: "media" };

export function inspectDataAttachment(
  uri: string,
  remaining: number,
): DataAttachment {
  if (!uri.startsWith("data:"))
    throw new Error("Use a file:, data: or media: attachment URI.");
  const comma = uri.indexOf(",");
  if (comma === -1) throw new Error("Use a valid data: URL.");

  const metadata = uri.slice(5, comma);
  const parts = metadata.split(";");
  const declared = parts[0]!.trim().toLowerCase();
  const base64 = parts.some((part) => part.toLowerCase() === "base64");
  const start = comma + 1;
  const maxBytes = declared === "text/plain" ? remaining : MAX_ATTACHMENT_BYTES;
  const oversizeMessage =
    declared === "text/plain"
      ? "Reduce the prompt and its attachments to 8 MiB."
      : "Reduce each attachment to at most 20 MiB.";

  const firstEscape = base64 ? -1 : uri.indexOf("%", start);
  const limit = base64
    ? 4 * Math.ceil(maxBytes / 3)
    : firstEscape < 0
      ? maxBytes
      : maxBytes * 3;
  if (uri.length - start > limit) throw new Error(oversizeMessage);

  const payload = uri.slice(start);
  let bytes: Buffer;
  let decodedText: string | undefined;
  if (base64) {
    const decodedBytes = canonicalBase64Bytes(payload);
    if (decodedBytes < 0)
      throw new Error("Use valid percent-encoded or canonical base64 data.");
    if (decodedBytes > maxBytes) throw new Error(oversizeMessage);
    // All OpenCode media headers fit in the first 18 bytes (24 base64 chars).
    // Short-circuit before allocating a multi-MiB buffer for genuine media.
    if (
      declared !== "text/plain" &&
      hasOpenCodeMediaHeader(Buffer.from(payload.slice(0, 24), "base64"))
    )
      return { kind: "media" };
    bytes = Buffer.from(payload, "base64");
  } else {
    // Each valid %XX encodes one byte. Bound allocation before decoding
    // mixed raw and escaped Unicode, including mostly unescaped input.
    let estimated = Buffer.byteLength(payload);
    for (
      let i = firstEscape;
      i >= 0 && estimated > maxBytes;
      i = uri.indexOf("%", i + 3)
    )
      estimated -= 2;
    if (estimated > maxBytes) throw new Error(oversizeMessage);
    try {
      decodedText = firstEscape < 0 ? payload : decodeURIComponent(payload);
      if (!decodedText.isWellFormed()) throw new Error();
    } catch {
      // Never echo an untrusted URI or a decoder error to the host.
      throw new Error("Use valid percent-encoded or canonical base64 data.");
    }
    bytes = Buffer.from(decodedText, "utf8");
    if (bytes.length > maxBytes) throw new Error(oversizeMessage);
  }

  const isText = !hasOpenCodeMediaHeader(bytes) && isOpenCodeTextBytes(bytes);
  if (!isText) {
    if (declared === "text/plain") {
      if (!isStreamingUtf8(bytes))
        throw new Error("Use percent-encoded or base64 UTF-8 text.");
      // Delegate first so excessive-styling logs keep their specific error.
      checkedText(decodedText ?? bytes.toString("utf8"));
      throw new Error(
        "Remove media and unsupported terminal controls from inline text.",
      );
    }
    return { kind: "media" };
  }

  if (bytes.length > remaining)
    throw new Error("Reduce the prompt and its attachments to 8 MiB.");
  return {
    kind: "text",
    ...checkedText(decodedText ?? bytes.toString("utf8")),
  };
}

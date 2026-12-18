import { MAX_FIELDS } from "../scanner/service.ts";
import { MAX_INPUT_BYTES } from "../scanner/transport.ts";

// Repeated keys and numeric arrays can fit millions of values in 8 MiB.
export const MAX_JSON_VALUES = 65_536;

// Bound the copy before serialization. Check the decoded keys and strings as
// well as their context, and release only the snapshot we actually checked.
export function jsonSnapshot<T>(input: T, budget = MAX_INPUT_BYTES) {
  const fields = new Set<string>();
  let remaining = budget;
  let values = MAX_JSON_VALUES;

  function field(text: string) {
    if (!text) return;
    if (text.length > remaining) throw new Error("Oversized JSON string");
    const bytes = Buffer.byteLength(text);
    remaining -= bytes;
    if (!fields.has(text)) {
      fields.add(text);
      remaining -= bytes + 1;
    }
    if (remaining < 0 || fields.size >= MAX_FIELDS)
      throw new Error("Oversized JSON");
  }

  function copy(value: unknown, depth: number): unknown {
    if (--values < 0) throw new Error("Too many JSON values");
    // Each nested value starts on an indented line. Bound that expansion
    // before asking JSON.stringify to allocate the formatted view.
    remaining -= depth;
    if (remaining < 0) throw new Error("Oversized JSON");
    if (typeof value === "string") field(value);
    else if (Array.isArray(value)) {
      if (value.length > values) throw new Error("Oversized array");
      const items: unknown[] = [];
      for (const item of value) items.push(copy(item, depth + 1));
      return items;
    } else if (value !== null && typeof value === "object") {
      if (Object.getPrototypeOf(value) !== Object.prototype)
        throw new Error("Expected plain JSON");
      const entries: [string, unknown][] = [];
      for (const key of Object.keys(value)) {
        field(key);
        entries.push([
          key,
          copy((value as Record<string, unknown>)[key], depth + 1),
        ]);
      }
      return Object.fromEntries(entries);
    } else if (
      value !== null &&
      typeof value !== "boolean" &&
      !Number.isFinite(value)
    )
      throw new Error("Expected a JSON value");
    return value;
  }

  try {
    const value = copy(input, 0) as T;
    // Dense arrays of configuration records also need real line breaks.
    const json = JSON.stringify(value, null, 1);
    let bytes = Buffer.byteLength(json);
    for (const text of fields) bytes += Buffer.byteLength(text) + 1;
    if (bytes > budget) return undefined;
    // Escaping every newline puts a whole config file on one line and can
    // exhaust both scan attempts. Restore line breaks in the scan view only.
    // Match escaped backslashes first so a literal backslash-n stays literal.
    const context = json.replace(/\\\\|\\r\\n|\\[rn]/g, (escape) =>
      escape === "\\\\" ? escape : "\n",
    );
    return { value, fields: [context, ...fields] };
  } catch {
    return undefined;
  }
}

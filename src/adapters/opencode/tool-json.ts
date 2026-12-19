import { isProxy } from "node:util/types";
import { MAX_FIELDS } from "../../protection/screen.ts";
import { MAX_INPUT_BYTES } from "../scanner/transport.ts";

// Repeated keys and numeric arrays can fit millions of values in 8 MiB.
export const MAX_JSON_VALUES = 65_536;

// A getter can return different text to the scanner and to the host decoder.
function dataValue(container: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(container, key);
  if (!property?.enumerable || !Object.hasOwn(property, "value"))
    throw new Error("Expected a JSON data property");
  return property.value;
}

// Bound the copy before serialization. Check the decoded keys and strings as
// well as their context. Terminal metadata uses the checked copy directly.
export function jsonSnapshot<T>(
  input: T,
  budget = MAX_INPUT_BYTES,
  maxFields = MAX_FIELDS,
  onFieldLimit?: () => void,
  mode: "inspect" | "terminal" = "inspect",
) {
  // Reserve one field for the serialized context, even for empty objects.
  if (maxFields < 1) {
    onFieldLimit?.();
    return undefined;
  }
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
    if (fields.size >= maxFields) {
      onFieldLimit?.();
      throw new Error("Too many JSON fields");
    }
    if (remaining < 0) throw new Error("Oversized JSON");
  }

  function copy(value: unknown, depth: number): unknown {
    if (--values < 0) throw new Error("Too many JSON values");
    // Each nested value starts on an indented line. Bound that expansion
    // before asking JSON.stringify to allocate the formatted view.
    remaining -= depth;
    if (remaining < 0) throw new Error("Oversized JSON");
    if (typeof value === "string") field(value);
    else if (isProxy(value)) throw new Error("Expected plain JSON");
    else if (Array.isArray(value)) {
      if (value.length > values) throw new Error("Oversized array");
      // Only the indices and length belong to a plain array. Never follow
      // a custom iterator, which can omit elements the host reads by index.
      if (
        Object.getPrototypeOf(value) !== Array.prototype ||
        Reflect.ownKeys(value).length !== value.length + 1
      )
        throw new Error("Expected a plain array");
      const items: unknown[] = [];
      for (let i = 0; i < value.length; i++)
        items.push(copy(dataValue(value, i), depth + 1));
      return items;
    } else if (value !== null && typeof value === "object") {
      const prototype: unknown = Object.getPrototypeOf(value);
      if (
        prototype !== Object.prototype &&
        !(mode === "terminal" && prototype === null)
      )
        throw new Error("Expected plain JSON");
      // Only the checked copy leaves the terminal hook. Omit private JS
      // properties there. The input hook hands the original object back.
      const keys =
        mode === "terminal" ? Object.keys(value) : Reflect.ownKeys(value);
      const entries: [string, unknown][] = [];
      for (const key of keys) {
        if (typeof key !== "string") throw new Error("Expected a JSON key");
        field(key);
        entries.push([key, copy(dataValue(value, key), depth + 1)]);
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

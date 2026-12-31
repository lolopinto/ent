import { readFileSync } from "node:fs";

// The native compiler strips a leading BOM from the tree's text, but some
// node offsets still include it. Parse and edit the same BOM-free string.
export function readSource(file: string) {
  const text = readFileSync(file, "utf8");
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  return { bom, contents: text.slice(bom.length) };
}

export type CsvDelimiter = "," | ";" | "|" | "\t" | "^";
export interface CsvMapping { index: number; type: string; edit_type: string }

/** Count fields in the first logical record without splitting or copying the data rows. */
export function csvMapping(content: string, delimiter: CsvDelimiter, supplied?: CsvMapping[]): CsvMapping[] {
  let width = 1;
  let quoted = false;
  let fieldStart = true;
  let closed = false;
  let hasText = false;
  for (let i = content.startsWith("\uFEFF") ? 1 : 0; i < content.length; i++) {
    const char = content[i];
    if (quoted) {
      if (char !== '"') {
        if (char.trim()) hasText = true;
      } else if (content[i + 1] === '"') {
        i++;
        hasText = true;
      } else {
        quoted = false;
        closed = true;
      }
      continue;
    }
    if (char === "\n" || char === "\r") break;
    if (char === delimiter) {
      if (++width > 16_384) throw new Error("The CSV header exceeds the 16,384-column server limit.");
      fieldStart = true;
      closed = false;
    } else if (char === '"' && fieldStart) {
      quoted = true;
      fieldStart = false;
    } else if (char.trim()) {
      if (closed || char === '"') throw new Error("Invalid quoted field in the CSV header.");
      fieldStart = false;
      hasText = true;
    }
  }
  if (quoted) throw new Error("Unclosed quote in the CSV header.");
  if (!hasText) throw new Error("CSV input must start with a nonblank header row.");
  if (supplied) {
    const used = new Set<number>();
    for (const { index } of supplied) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= width || used.has(index)) {
        throw new Error("CSV column mappings must specify unique zero-based indexes within the header.");
      }
      used.add(index);
    }
    if (!used.size) throw new Error("Specify at least one CSV column mapping or omit mapping for automatic text columns.");
    return supplied;
  }
  return Array.from({ length: width }, (_, index) => ({ index, type: "string", edit_type: "string-single-line" }));
}

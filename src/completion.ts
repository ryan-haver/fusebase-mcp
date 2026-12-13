/** The SDK caps responses at 100 entries and reports the total and hasMore. */
export function suggestions<T extends string>(values: readonly T[], prefix = ""): T[] {
  if (prefix.length > 255) return [];
  const match = prefix.trim().toLowerCase();
  const unique = new Set(values.filter(value => value.toLowerCase().startsWith(match)));
  return [...unique].sort((a, b) =>
    Number(b.toLowerCase() === match) - Number(a.toLowerCase() === match) || a.localeCompare(b, "en"),
  );
}

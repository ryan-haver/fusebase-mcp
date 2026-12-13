/** Guide filenames preserve the help center's percent escapes, including Unicode letters. */
export function isGuideSegment(value: unknown): value is string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9%-]{0,254}$/i.test(value)) return false;
  if (!value.includes("%")) return true;
  // Only validate the decoded characters. Use the original spelling for resource and file lookups.
  try { return /^[\p{L}\p{M}\p{N} -]+$/u.test(decodeURIComponent(value)); }
  catch { return false; }
}

/** Map official nested and flat help-center URLs to safe cache paths. */
export function parseGuideUrl(value: string): { section: string; slug: string; url: string } | null {
  let url: URL;
  try { url = new URL(value, "https://thefusebase.com"); } catch { return null; }
  if (url.origin !== "https://thefusebase.com" || url.username || url.password) return null;
  const match = /^\/guides\/([^/]+)(?:\/([^/]+))?\/?$/i.exec(url.pathname);
  if (!match || !isGuideSegment(match[1]) || (match[2] && !isGuideSegment(match[2]))) return null;
  return {
    section: match[2] ? match[1] : "general",
    slug: match[2] || match[1],
    url: `https://thefusebase.com${url.pathname.replace(/\/$/, "")}/`,
  };
}

/** What was typed in a browser tab's address bar, as a URL: an address, or else a search. */
export function addressToUrl(input: string): string {
  const v = input.trim();
  if (/^(https?:\/\/|about:)/i.test(v)) return v;
  const looksLikeHost =
    !/\s/.test(v) &&
    (/^localhost\b/i.test(v) || /^\[[0-9a-f:]+\]/i.test(v) || /^[^/?#]+[.:]/.test(v));
  if (looksLikeHost) return `https://${v}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(v)}`;
}

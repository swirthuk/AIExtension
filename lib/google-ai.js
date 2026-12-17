/* Build a Google AI Mode search URL for the selected text. */

export const GOOGLE_AI_MAX_QUERY_LENGTH = 1800;

/**
 * Google AI Mode is a normal search result mode (`udm=50`). Opening this URL
 * is ordinary browser navigation: no Google session, cookies or private API
 * are touched by the extension.
 */
export function googleAiUrl(text) {
  const value = String(text == null ? '' : text)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, GOOGLE_AI_MAX_QUERY_LENGTH);
  if (!value) return '';
  return `https://www.google.com/search?q=${encodeURIComponent(value)}&udm=50`;
}

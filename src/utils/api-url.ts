/**
 * API URL Utilities
 * Validates and normalizes API URLs for HTTP and WebSocket protocols.
 */

export function validateApiUrl(urlStr: string): string {
  const trimmed = urlStr.trim();
  if (!trimmed) {
    throw new Error("[app.api_url] is required");
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(
      '[app.api_url] must be a valid URL. Example: "https://api.volve-capital.com"',
    );
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(
      `[app.api_url] protocol must be http:// or https://, but got "${url.protocol}//"`,
    );
  }

  if (!url.pathname.endsWith("/")) {
    url.pathname = `${url.pathname}/`;
  }

  return url.href;
}

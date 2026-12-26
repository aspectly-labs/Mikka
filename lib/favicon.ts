export function getFaviconUrl(value: string) {
  return URL.parse("/favicon.ico", value)?.href ?? null;
}

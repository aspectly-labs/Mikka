/** PostgreSQL text/JSONB cannot store NUL or a lone UTF-16 surrogate. */
export function postgresText(value: string): string {
  return value
    .replace(/\0/g, '�')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, '�')
}

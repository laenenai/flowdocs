/** Image formats the asset pipeline can store. */
const IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif',
]);

/**
 * Reduces a header MIME value to its media type: trims whitespace, drops
 * any `;`-separated parameters, and lowercases. `application/pdf;
 * charset=binary` and `Application/PDF` are the same type as
 * `application/pdf`.
 */
function normalizeMimeType(mimeType: string): string {
  const [essence] = mimeType.split(';');
  return (essence ?? '').trim().toLowerCase();
}

/**
 * Response headers for an asset download, keyed by the asset's stored
 * MIME type.
 *
 * PDFs are never rendered inline and never cached: `Content-Disposition:
 * attachment` stops a browser from treating the bytes as a document,
 * `Cache-Control: no-store` keeps a copy out of shared and disk caches,
 * and `X-Content-Type-Options: nosniff` prevents MIME sniffing from
 * overriding the declared type.
 *
 * Images keep their existing immutable private cache: they are
 * content-addressed by SHA-256 (the route also sends an `ETag`), so a
 * one-hour immutable cache is safe and the extra hardening headers would
 * not add anything.
 *
 * Anything else is unknown, so it fails closed: no inline disposition and
 * no long-lived cache.
 */
export function pdfResponseHeaders(
  mimeType: string,
): Record<string, string> {
  const normalized = normalizeMimeType(mimeType);

  if (normalized === 'application/pdf') {
    return {
      'Content-Disposition': 'attachment',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
  }
  if (IMAGE_MIME_TYPES.has(normalized)) {
    return {
      'Cache-Control': 'private, max-age=3600, immutable',
      'X-Content-Type-Options': 'nosniff',
    };
  }
  return {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
}

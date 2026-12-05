/**
 * Pure FlowDoc helpers shared by the API client and the import/export panels:
 * safe Content-Disposition filename parsing, per-profile error guidance, the
 * imported-list merge, and the client-side import pre-checks. No imports from
 * `api.ts` — these helpers stay side-effect free.
 */

/** The two export/import profiles; re-exported by `api.ts` for callers. */
export type FlowdocProfile = 'content' | 'archive';

/** Mirrors the server's default FLOWDOC_MAX_BYTES import limit (100 MiB). */
export const FLOWDOC_IMPORT_MAX_BYTES = 100 * 1024 * 1024;

/** `accept` value for the import file input. */
export const FLOWDOC_IMPORT_ACCEPT = '.flowdoc,application/zip';

/** Fallback download name when the server header has no usable filename. */
export const FLOWDOC_FALLBACK_FILENAME = 'document.flowdoc';

const FILENAME_STAR_PATTERN = /filename\*\s*=\s*(?:([^']*)'[^']*')?([^";]+)/i;
const FILENAME_PATTERN = /filename\s*=\s*(?:"([^"]*)"|([^";]+))/i;

/**
 * Extracts a safe archive filename from a Content-Disposition header,
 * preferring the RFC 5987 `filename*` value over the plain `filename`.
 * Path components and control characters are stripped so the value can
 * never escape the download directory. Returns null when the header has
 * no usable filename; callers fall back to `FLOWDOC_FALLBACK_FILENAME`.
 */
export function parseFlowdocFilename(header: string | null): string | null {
  if (header === null || header === '') {
    return null;
  }

  const star = header.match(FILENAME_STAR_PATTERN)?.[2];
  if (star !== undefined) {
    try {
      const sanitized = sanitizeFlowdocFilename(decodeURIComponent(star));
      if (sanitized !== null) {
        return sanitized;
      }
    } catch {
      // An undecodable filename* falls through to the plain filename.
    }
  }

  const plain = header.match(FILENAME_PATTERN);
  const candidate = plain?.[1] ?? plain?.[2];
  return candidate === undefined ? null : sanitizeFlowdocFilename(candidate);
}

function sanitizeFlowdocFilename(value: string): string | null {
  const withoutControls = value.replace(/[\x00-\x1f\x7f]/g, '');
  const base = withoutControls.split(/[\\/]/).pop() ?? '';
  const trimmed = base.trim();
  if (trimmed === '' || trimmed === '.' || trimmed === '..') {
    return null;
  }
  return trimmed;
}

/**
 * Guidance for a denied (403) export, per profile: `archive` needs the
 * document owner, so the copy explains that; a `content` denial is a plain
 * permissions problem and must not claim the archive/owner rule.
 */
export function flowdocExportDeniedMessage(profile: FlowdocProfile): string {
  if (profile === 'archive') {
    return 'FlowDoc export failed. The archive profile is owner-only. Ask the document owner to export it, or export the content profile instead.';
  }
  return 'FlowDoc export failed. You do not have permission to export this document. Ask the document owner for access.';
}

/**
 * Merges a freshly imported document into the visible list so it is
 * discoverable immediately — even when navigation to it is delayed by
 * warnings or cancelled by leaving the page. The document is prepended when
 * its key belongs to the active prefix filter; otherwise the list is
 * returned unchanged. An entry with the same id is replaced, not duplicated.
 */
export function mergeImportedDocument<T extends { id: string; key: string }>(
  documents: T[] | null,
  document: T,
  prefix: string,
): T[] | null {
  if (!document.key.startsWith(prefix)) {
    return documents;
  }

  const withoutDuplicate = (documents ?? []).filter(
    (entry) => entry.id !== document.id,
  );
  return [document, ...withoutDuplicate];
}

/**
 * Client-side pre-check for the 100 MiB import limit, so a too-large file is
 * rejected before the upload starts. The server re-checks and remains
 * authoritative. Returns a human-readable error message, or null when the
 * size is acceptable.
 */
export function validateFlowdocImportFile(file: {size: number}): string | null {
  if (file.size <= FLOWDOC_IMPORT_MAX_BYTES) {
    return null;
  }

  const mebibytes = Math.round(file.size / (1024 * 1024));
  return `The FlowDoc file is too large (${mebibytes} MiB). Imports are limited to 100 MiB.`;
}

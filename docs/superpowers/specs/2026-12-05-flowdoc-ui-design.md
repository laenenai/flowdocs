# FlowDoc web UI: export and import controls

**Status:** approved (approach A); implemented
**Date:** 2026-12-05
**Depends on:** `2026-12-05-flowdoc-format-design.md` (implemented: HTTP
`/export` and `/documents/import`, ADR 0017)
**Related:** `docs/API.md#flowdoc-export-and-import`,
`docs/runbooks/flowdoc-import-export.md`

## Intent

`.flowdoc` export and import exist only as HTTP endpoints and MCP tools. The
sandbox web app — the surface a person actually uses — could only move
documents as lossy Markdown. This slice adds the two browser controls:

1. **Export** the currently open document as a `.flowdoc` archive.
2. **Import** a `.flowdoc` archive as a **new** document in the current
   bucket.

The UI must communicate the two profiles honestly (content is the portable
interchange form; archive is the owner-only backup form), keep the plaintext
DLP risk in mind without nagging, and never touch the existing Markdown
controls.

## Goals

- Document page: an `Export .flowdoc` button beside the Markdown buttons,
  opening a small inline panel — not a modal — with:
  - a `Profile` radio: `Content` (default) and `Archive`;
  - an `Include history` checkbox, default off, disabled while `content`
    is selected (the server rejects content + history with a 400);
  - a `Download` button that downloads via `Blob`, using the server's
    `Content-Disposition` filename (`document.flowdoc` fallback);
  - busy state (`Exporting…`), a success notice, and errors rendered in the
    page's existing action-error banner.
- `Archive` is labelled **owner-only** in the panel; a 403 gets a message
  that explains ownership instead of a terse denial.
- Documents page: an `Import .flowdoc` button beside `New document`, opening
  an inline panel with a file input (`.flowdoc,application/zip`), optional
  destination key, optional title, `Include history` (default on, matching
  the server default), and `Import`.
- Client-side 100 MiB pre-check (mirrors the server's `FLOWDOC_MAX_BYTES`
  default) so oversized files never start an upload; the server re-checks and
  stays authoritative.
- Buttons and submits are disabled while busy (no double submits).
- Escape closes a panel and returns focus to its toggle button; opening a
  panel focuses the first field.
- 409 / 413 / 422 / 403 import failures and 403 export failures render
  human-readable guidance; other errors pass the server message through.
- Import success shows the returned warnings briefly, then navigates to the
  new document.
- Reuse the existing auth token plumbing and `ApiError` parsing; no new
  dependencies, no modal library.

## Non-goals

- **No server changes.** The endpoints, limits, and error codes are fixed by
  the format slice.
- **No `replace` mode.** The server only supports `mode=new`; the UI does
  not offer in-place replacement.
- **No idempotency-key input.** One-shot browser imports do not need
  `Idempotency-Key`; retries create a new document, which is the safe
  default for a person clicking a button.
- **No drag-and-drop, progress bars, or zip inspection.** v1 is a form with
  a file input; imports are atomic server-side and capped at 100 MiB.
- **No encrypted-archive handling.** Same plaintext DLP posture as the HTTP
  and MCP surfaces; the runbook owns that warning.
- **No changes to the Markdown import/export controls.**

## Approach (A: inline panels, thin client)

`api.ts` grows two functions beside the existing asset endpoints, which
already bypass the JSON `request()` helper for binary bodies:

- `exportFlowdoc(id, {profile, includeHistory})` — GET
  `/api/documents/:id/export` with `Accept: application/zip` and the page's
  bearer token; returns `{blob, filename, profile, revision}` with the
  profile/revision taken from the `X-FlowDoc-*` response headers and the
  filename parsed from `Content-Disposition`.
- `importFlowdoc(bucket, file, {key?, title?, includeHistory?})` — POST
  multipart `FormData` to `/api/buckets/:bucket/documents/import`. The
  `Content-Type` header is **not** set manually: the browser must add the
  multipart boundary.

Pure helpers live in `flowdoc.ts` so they can be tested without a DOM:
`parseFlowdocFilename` (RFC 5987 `filename*` preferred over `filename`, path
components and control characters stripped, null when unusable),
`validateFlowdocImportFile` (100 MiB pre-check with a readable message),
`FLOWDOC_IMPORT_MAX_BYTES`, and `FLOWDOC_IMPORT_ACCEPT`.

The panels are plain conditional JSX inside each page's `<header>`, styled
by a new `.flowdoc-panel` section in `styles.css`. No portal, no focus trap
beyond autofocus-on-open, focus-return-on-close, and Escape-to-close.

## Decisions

| # | Decision | Rationale |
| --- | --- | --- |
| D1 | Inline panel, not a modal | Two labelled fields (export) or four (import) do not justify a dialog; the codebase has no modal library and the brief forbids adding one. |
| D2 | `content` is the UI default, not the server default (`archive`) | The person clicking a button wants the portable, non-sensitive form; `archive` pulls comments and bulk asset egress and needs owner rights. The request always sends an explicit `profile`, so the server default never leaks into the UI. |
| D3 | History checkbox disabled (not hidden) for `content` | Keeps the layout stable and explains why archive exports are bigger; the client never sends content+history, so the 400 is unreachable. |
| D4 | Filename from `Content-Disposition`, `document.flowdoc` fallback | The server already sanitizes and ASCII-folds; the client re-sanitizes anyway (path components, control characters) so a hostile header cannot escape the download directory. |
| D5 | 100 MiB checked client-side before upload | The server limit matches its `FLOWDOC_MAX_BYTES` default; failing fast in the panel avoids a pointless multi-megabyte upload, while the server re-check keeps authority. |
| D6 | Status-specific import error copy (403/409/413/422) | `AccessDenied`/`KeyAlreadyExists`/`PayloadTooLarge`/validation failures each have an obvious next step (permissions, new key, smaller export, broken archive); 422 appends the server's integrity message. |
| D7 | Warnings shown for ~5 s, then auto-navigate | "Show returned warnings briefly and navigate": navigating immediately would erase the warnings before they can be read. The timer is cleared on unmount; further imports are blocked while it is pending (D11), so it cannot hijack a second import's navigation. |
| D8 | Optional key/title sent only when non-empty | The server treats an explicit empty string as a key validation error; trimmed empties are omitted so the server allocates from the title. |
| D9 | Tests mock `fetch` at the node level | The client is a thin `fetch` wrapper; mocking `fetch` proves the query string, headers (auth present/absent, no manual content type), multipart fields, error parsing, and that tokens and archive bytes never reach the console. |
| D10 | Import success merges the new document into the list immediately | The list must never be stale while navigation is delayed by warnings or cancelled by leaving the page; `mergeImportedDocument` prepends the returned document when its key matches the active prefix filter (replacing any same-id entry) and leaves the list alone otherwise. |
| D11 | `pendingNavigation` blocks a second import until the first navigates | The 5 s warning timer belongs to import A; submissions are ignored (and the submit button disabled) while it is pending, so import B can never cancel A's navigation. The timer survives panel closes and is cleared only on unmount. |
| D12 | Header toggles are disabled while their panel is busy | Otherwise a second click on `Export .flowdoc` / `Import .flowdoc` could close a busy panel and hide its in-flight state; Close and Escape already refuse to close while busy. |
| D13 | A denied export explains itself per profile | A 403 on `archive` is the owner-only rule; the same 403 on `content` is a generic permission problem and must not claim archive ownership. `flowdocExportDeniedMessage` keeps the two messages honest and testable. |

## Known limitation: cross-origin header exposure

When `VITE_API_URL` points the web app at a different origin (a split
deployment without the Vite dev proxy), the browser only exposes the
CORS-safelisted response headers to JavaScript. `Content-Disposition` and the
`X-FlowDoc-*` headers are **not** safelisted, and the server's CORS policy
does not add `Access-Control-Expose-Headers` for them, so in that deployment:

- the export falls back to the safe `document.flowdoc` filename, and
- the export panel reports the requested profile instead of the echoed one
  (the revision is not used by the UI).

The download itself still works — the ZIP bytes and status codes are
unaffected. Same-origin deployments (the sandbox default, dev proxy, or a
server that adds the expose header) read the real filename. A server-side
CORS change is deliberately **out of scope for this branch** and will be
decided separately; the client keeps the safe fallback either way.

## Surface summary

| Surface | Behaviour |
| --- | --- |
| Document page header | `Export .flowdoc` beside `Export Markdown` (toggle disabled while an export runs); panel with profile radios (owner-only label on archive), include-history checkbox, `Download` / `Close`; `Exporting…` while busy; success notice names the downloaded file; a 403 explains itself per profile. |
| Documents page header | `Import .flowdoc` beside `New document` (toggle disabled while an import runs); panel with file input, optional key, optional title, include-history checkbox (default on), `Import` / `Close`; `Importing…` while busy; Import disabled until a file is chosen and while a previous import's navigation is pending. |
| Both pages | Escape closes the panel and refocuses the toggle; panels reset when the document (or import) context changes; errors land in the existing `actionError` banner. |
| Import success | The new document appears in the list immediately (prefix-filter aware); warnings show for ~5 s, then the page navigates — reliably, because further submissions are blocked until it does. |

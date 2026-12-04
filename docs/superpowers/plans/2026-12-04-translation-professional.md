# Translation Platform Implementation Plan (Phase 1 + 2 + 4)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the reusable translation extension: server-side provider/cache, React adapter and side-by-side pane, incremental live translation, and MCP tools. Phase 3 (editable target documents) stays gated on a conflict policy.

**Architecture:** Translation is a block-level projection of the source document, stored outside Yjs. The server reads `{blockId, markdown}` segments, translates only changed blocks, and caches a snapshot. The React package exposes an adapter, hook, read-only pane, and `SideBySideTranslation`. MCP is a thin HTTP client.

**Tech Stack:** TypeScript, Lexical 0.54.0 (`@lexical/mdast`, `@lexical/html`, `@lexical/extension`), Express 5, Postgres, React 19, MCP SDK, Playwright.

**Spec:** `docs/PLATFORM.md` and `docs/TRANSLATION.md`.

## Global Constraints

- Keep every Lexical package at `0.54.0`.
- Translation text never enters the source Yjs document.
- Provider API keys stay on the server.
- Translation segments are keyed by stable `blockId`.
- Arabic target panes use `dir="rtl"` and a font stack that supports Arabic.
- Public classes stay `lce-` prefixed.
- No git repository: no commits; use command verification.
- Build the React package before E2E.
- Phase 3 is explicitly out of scope until a conflict policy is chosen.

## Review Focus

- Same source hash must not trigger a provider call; only changed blocks should be re-translated.
- A deleted source block must not remain in the translated snapshot.
- A failed provider call must not overwrite the previous good translation.
- Arabic/RTL target pane must be readable and aligned correctly.
- The React package must not import server code or a provider SDK.
- Adapter failures must surface as UI status, not crash the editor.

---

### Task 1: Server translation domain

**Files:**
- Create: `packages/server/src/translation-types.ts`
- Create: `packages/server/src/translation-provider.ts`
- Create: `packages/server/src/translation-db.ts`
- Create: `packages/server/src/translation.ts`
- Modify: `packages/server/src/markdown.ts` (add `readDocumentSegments`)
- Modify: `packages/server/src/db.ts` (add table)
- Modify: `packages/server/src/api.ts` (routes)
- Modify: `packages/server/src/env.ts`
- Test: `scripts/translation-smoke.mjs`, root `package.json`

**Interfaces:**
- `TranslationSegment = {blockId: string; markdown: string}`
- `TranslationSnapshot = {documentId: string; language: string; sourceHash: string; segments: TranslationSegment[]; updatedAt: string; provider: string}`
- `TranslationProvider = {name: string; translate(input: {segments: TranslationSegment[]; sourceLanguage: string; targetLanguage: string}): Promise<TranslationSegment[]>}`
- `readDocumentSegments(hocuspocus, documentId): Promise<TranslationSegment[]>`
- `translateDocument(hocuspocus, documentId, language, sourceLanguage): Promise<TranslationSnapshot>`
- Routes: `GET/POST/DELETE /api/documents/:id/translations/:language`

- [ ] **Step 1: Add the failing smoke**
Create `scripts/translation-smoke.mjs` that creates a document, writes `# Hello\n\nFirst paragraph.`, `POST`s `/translations/ar`, asserts segments contain `[ar]`, `GET`s the same snapshot, edits one block, re-`POST`s and asserts the snapshot still has every current block, then `DELETE`s and verifies `404`.
- [ ] **Step 2: Run the smoke and verify it fails** (`npm run smoke:translation`), expecting a 404 route.
- [ ] **Step 3: Implement provider + DB + orchestrator**
  - Mock provider prefixes each markdown with `[<language>] `.
  - HTTP provider POSTs to `TRANSLATION_API_URL` with bearer auth, expects `{segments}`.
  - Cache table `document_translations(document_id, language, source_hash, segments jsonb, provider, updated_at)`.
  - Translate only blocks whose markdown changed; reuse previous translations for unchanged `blockId`s; drop removed blocks; if hash unchanged, return cached.
- [ ] **Step 4: Add routes and validation**
  - Language regex `^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$`.
  - `POST` body `{sourceLanguage?: string}` default `en`.
  - `GET` returns `{translation}` or `404`.
  - `DELETE` returns `204`.
- [ ] **Step 5: Run smoke + server tests** and confirm pass.

---

### Task 2: React translation package

**Files:**
- Create: `packages/react/src/translation/types.ts`
- Create: `packages/react/src/translation/httpAdapter.ts`
- Create: `packages/react/src/translation/useTranslation.ts`
- Create: `packages/react/src/translation/markdownHtml.ts`
- Create: `packages/react/src/translation/TranslationPane.tsx`
- Create: `packages/react/src/translation/SideBySideTranslation.tsx`
- Create: `packages/react/src/translation/translation.css`
- Create: `packages/react/src/translation/httpAdapter.test.ts`
- Modify: `packages/react/src/index.ts`
- Modify: `packages/react/package.json` (`@lexical/html`, `@lexical/mdast`)
- Modify: `packages/react/src/types.ts` and `CollaborativeEditor.tsx` (`onDocumentChange`)
- Test: adapter test + E2E later

**Interfaces:**
- `TranslationAdapter = {get(documentId, language, signal?): Promise<TranslationSnapshot | null>; translate(documentId, language, options?): Promise<TranslationSnapshot>; remove(documentId, language): Promise<void>}`
- `createHttpTranslationAdapter({baseUrl?, headers?, timeoutMs?}): TranslationAdapter`
- `useTranslation(adapter, documentId, language): {snapshot, loading, error, translate, refresh, remove}`
- `TranslationPane({snapshot, dir, className}): JSX.Element`
- `SideBySideTranslation(props: CollaborativeEditorProps & {translation: TranslationConfig; showLiveToggle?: boolean}): JSX.Element`
- `CollaborativeEditorProps.onDocumentChange?: () => void` (debounced 800ms, ignores selection-only updates)

- [ ] **Step 1: Write failing adapter test**
  Similar to `comments/httpAdapter.test.ts`: GET, POST, DELETE URLs; assert headers and parsed bodies.
- [ ] **Step 2: Run test and verify failure.**
- [ ] **Step 3: Implement adapter/hook.**
- [ ] **Step 4: Implement `markdownHtml` + `TranslationPane`**
  Use `buildEditorFromExtensions` with rich-text/list/link/table/mdast extensions, import Markdown, generate HTML, render each segment with `data-block-id`, `unicode-bidi: plaintext`. Use `dir="rtl"` for Arabic.
- [ ] **Step 5: Implement `SideBySideTranslation`**
  Language selects, Translate button, live toggle, status/error, source editor left, translated pane right. Pass `onDocumentChange` to the editor and translate when live.
- [ ] **Step 6: Add `onDocumentChange` to `CollaborativeEditor`** (debounced, dirty-content only).
- [ ] **Step 7: Export and test** (`npm run typecheck -w @lexical-collab/react`, adapter test).

---

### Task 3: Sandbox integration + E2E + docs

**Files:**
- Modify: `apps/web/src/pages/DocumentPage.tsx`
- Modify: `scripts/e2e.mjs`
- Modify: `docs/API.md`
- Modify: `README.md`
- Modify: `docs/DECISION_LOG.md`
- Test: E2E

- [ ] **Step 1: Add the failing E2E**
  In the sandbox, click `Side by side`, wait for `.lce-side-by-side`, click `Translate`, wait for `.lce-translation-pane`, assert translated text contains `[ar]`, assert the pane has `dir="rtl"`, screenshot `docs/screenshots/side-by-side-translation.png`, then return to the editor.
- [ ] **Step 2: Run E2E and verify failure.**
- [ ] **Step 3: Wire the sandbox**
  Add a `Side by side` button to `DocumentPage`; render `SideBySideTranslation` with `createHttpTranslationAdapter()` and `{sourceLanguage:'en', targetLanguage:'ar'}`. Preserve comments and user props.
- [ ] **Step 4: Document**
  Add translation routes to `docs/API.md`; add integration usage and live-toggle behavior to README; add D19 to `DECISION_LOG.md`; link `docs/PLATFORM.md` and `docs/TRANSLATION.md`.
- [ ] **Step 5: Run E2E and confirm `side-by-side translation: ok`.**

---

### Task 4: MCP translation tools (Phase 4)

**Files:**
- Modify: `packages/mcp/src/api.ts`
- Modify: `packages/mcp/src/index.ts`
- Modify: `scripts/mcp-smoke.mjs`
- Modify: `README.md`, `docs/API.md`

**Tools:**
- `list_translations(documentId)` → cached language snapshots
- `get_translation(documentId, language)` → snapshot or missing
- `translate_document(documentId, language, sourceLanguage?)` → refreshed snapshot

- [ ] **Step 1: Add failing smoke checks** for the three tools.
- [ ] **Step 2: Run smoke and verify failure.**
- [ ] **Step 3: Implement API client methods + MCP tool registration.**
- [ ] **Step 4: Run `npm run smoke:mcp` and confirm pass.**

---

### Final verification

- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm run build`
- [ ] `npm run smoke:collab`
- [ ] `npm run smoke:history`
- [ ] `npm run smoke:translation`
- [ ] `npm run smoke:mcp`
- [ ] `npm run e2e`

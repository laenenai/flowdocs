# Live translation and side-by-side language view

This note describes the shipped translation architecture and the next phases.
Phase 1 (manual translation and a read-only side-by-side view) is implemented in
the React and server packages and wired into the sandbox under **Side by side**.
It explains how translation works without putting target-language state into
the collaborative document.

## Does Lexical work with Arabic?

Yes. Lexical stores text as JavaScript strings, so Arabic characters, Arabic
Indic shaping, and mixed LTR/RTL runs are handled by the browser. Yjs also
stores the same UTF-16 strings, so collaboration is unaffected.

The editor now applies `dir="auto"` to the content editable and
`unicode-bidi: plaintext` to paragraphs, headings, quotes, and list items.
Table cells and comment quotes use logical `start` alignment. That gives each
block its own base direction based on its first strong character.

What is still LTR-specific: the gutter is on the left, some overlay chrome is
visually LTR, and the comment panel is laid out left-to-right. Arabic text
itself works; full UI mirroring is a separate polish task.

## Recommended architecture

Use a **translation adapter** on the client and a provider seam on the server.
The editor component stays generic and the browser never holds the provider
key.

```ts
export type TranslationSegment = {
  blockId: string;
  markdown: string;
};

export type TranslationSnapshot = {
  documentId: string;
  language: string;
  sourceHash: string;
  segments: TranslationSegment[];
  updatedAt: string;
  provider: string;
};

export type TranslationAdapter = {
  get(documentId: string, language: string, signal?: AbortSignal): Promise<TranslationSnapshot | null>;
  translate(
    documentId: string,
    language: string,
    options?: {sourceLanguage?: string},
  ): Promise<TranslationSnapshot>;
  remove(documentId: string, language: string): Promise<void>;
};
```

`createHttpTranslationAdapter()` implements this contract against the routes
below. The server `TranslationProvider` (`mock` or `http`) does the actual
translation; configure it with `TRANSLATION_PROVIDER`,
`TRANSLATION_API_URL`, and `TRANSLATION_API_KEY`. A host can swap the adapter
for DeepL, Google Cloud Translation, Azure Translator, or an LLM while keeping
the same UI.

The server endpoints are:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/documents/:id/translations` | List cached snapshots |
| `GET` | `/api/documents/:id/translations/:language` | Read the cached translation (`404` if none) |
| `POST` | `/api/documents/:id/translations/:language` | Translate changed blocks |
| `DELETE` | `/api/documents/:id/translations/:language` | Drop a cached translation |

## Data model

Store a read-only translated snapshot next to the source document:

```sql
CREATE TABLE document_translations (
  document_id      text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  language         text NOT NULL,
  source_hash      text NOT NULL,
  source_language  text NOT NULL DEFAULT 'en',
  segments         jsonb NOT NULL,
  provider         text NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, language)
);
```

Each `segments` value stores `[{blockId, markdown, sourceMarkdown}]`: the
translated Markdown plus the source block it came from. The source copy is
internal cache metadata; the public API returns only `{blockId, markdown}`.
Keying by stable block IDs keeps the translation aligned with the source even
when blocks move or are edited. Do **not** store translated text in the same
Yjs document: two languages have different text, so they need separate state.

If translations must be editable, promote each language to its own linked
document (`source_document_id`, `language`, own Yjs room). That is a larger
feature and needs a conflict policy; it is gated in D19.

## Live translation

Translation should be change-driven, not keystroke-driven:

1. On source changes, wait for 800–1500 ms of quiet.
2. Read top-level blocks and hash each block's Markdown.
3. Send only blocks whose hash changed to the translation adapter.
4. Merge returned blocks by `blockId` into the target snapshot.
5. Show a subtle `Translating…` / `Translation may be stale` indicator.
6. Cache by `(blockId, hash, sourceLanguage, targetLanguage)` so repeated
   edits and repeated viewers do not pay twice.

A manual **Translate now** button is still useful for demos and for providers
with slow or expensive calls. `SideBySideTranslation` shows **Live** as a
checkbox that defaults on; turn it off to translate only on demand. The first
collaborative sync after mount only loads the cache, so opening a document does
not trigger a provider call.

## Side-by-side view

Add a `SideBySideTranslation` wrapper around the editor:

```tsx
import {useMemo} from 'react';
import {
  SideBySideTranslation,
  createHttpTranslationAdapter,
} from '@lexical-collab/react';

const translation = useMemo(
  () => ({
    adapter: createHttpTranslationAdapter({baseUrl: ''}),
    sourceLanguage: 'en',
    targetLanguage: 'ar',
    languages: [
      {code: 'en', label: 'English'},
      {code: 'ar', label: 'Arabic'},
    ],
  }),
  [],
);

<SideBySideTranslation
  documentId={documentId}
  collabUrl={collabUrl}
  comments={comments}
  user={user}
  translation={translation}
/>;
```

Hoist the adapter: a new adapter identity re-runs the cached GET. The sandbox
keeps the **Side by side** state on the document page and renders this
component instead of the single editor while the toggle is on.

Shipped layout:

- Desktop: two panes, source editor on the left, translated document on the
  right. The source pane remains the editable `<CollaborativeEditor>`; the
  target pane is a read-only renderer of the translated blocks.
- Header: source language, target language, Translate button, live toggle, and
  status.
- Current narrow/mobile behavior stacks the panes vertically.

Planned, not shipped yet:

- A mobile language-tab switcher instead of a stacked split.
- Scroll sync by block ID rather than pixel offset.
- Clicking a translated block to scroll the source block into view.

The Arabic target pane uses `dir="rtl"` and `text-align: start`, with a font
stack that falls back to system Arabic fonts. Numbers and Latin product names
are handled by plaintext bidi; explicit `unicode-bidi: isolate` wrappers are a
future polish item.

## Arabic-specific checklist

- Use a font stack with Arabic coverage, e.g. `"Noto Naskh Arabic", "Geeza
  Pro", "Segoe UI", sans-serif`.
- Set `dir="rtl"` on the Arabic pane and `dir="auto"` per block for mixed text.
- Use logical CSS properties (`margin-inline`, `padding-inline`,
  `border-inline-start`) for direction-sensitive chrome.
- Test: pure Arabic paragraph, Arabic with English product names, Arabic with
  numbers/dates, and a list/table with RTL content.
- Check cursor movement and selection across bidi boundaries in Chrome,
  Safari, and Firefox; the browser owns this, but it is worth a manual pass.

## Phased plan

1. **MVP (shipped):** translation adapter interface, Postgres translation cache,
   `POST/GET/DELETE` endpoints, a manual Translate button, read-only
   side-by-side pane, Arabic RTL rendering.
2. **Live (shipped on the same contract):** debounce + block hashes +
   incremental translation + status indicator + Live toggle.
3. **Editable target (gated):** separate linked documents per language, two-way
   translation, conflict policy and history.
4. **Agent support:** MCP tools `translate_document`, `get_translation`, and
   `list_translations` so agents can read or refresh a translation.

## Implementation status

The Phase 1/2 slice is built:

- `TranslationAdapter` + `createHttpTranslationAdapter` in the React package.
- `document_translations` table and list/read/refresh/delete REST routes.
- A `TranslationPane` that renders translated Markdown read-only.
- A `SideBySideTranslation` layout with language selectors, a Live toggle, and
  block-id-keyed output.
- An Arabic target pane with `dir="rtl"` and an E2E screenshot at
  `docs/screenshots/side-by-side-translation.png`.
- The sandbox document page has a **Side by side** toggle and an accessible
  **Exit side-by-side** button.

Phase 3 (editable target) still requires the conflict-policy decision in D19.

# Commands and mentions — design

**Date:** 2026-12-07
**Status:** Approved by the user ("you pick go ahead")
**Branch:** `feat/commands-mentions` (stacked on `feat/block-gutter`)

## Intent

A writer should never leave the keyboard to insert structure or name a
person. Typing `/` opens a command menu (blocks, table, image, anchor, and
host commands) and typing `@` opens a people picker. Both are FlowDoc UI;
the host supplies the people directory and any host-specific commands.

## Decision

Mentions live in the **document body**, not only in comments. A body mention
is a real inline node so it survives collaboration, history, and export. A
mention stores only an opaque `id` and a display `label`; it never carries a
profile, email, or permission. FlowDoc never calls the host backend.

## Goals

- `/` inserts every block kind the block menu offers, plus image and inline
  anchor when the host enabled them, plus host-defined commands.
- `@` searches a host directory and inserts an inline mention.
- Both are keyboard-complete: arrows, Enter, Escape, and focus return.
- Read-only documents and sections the caller cannot write refuse both.
- The document format, export, history, and MCP contract stay coherent.

## Non-goals

- Notifications, assignment side effects, or people management. The host
  owns who is mentionable and what a mention means.
- Mentions inside comment bodies. Comments stay plain text; a host can
  notify from its own comment UI.
- Rich mention metadata (avatars, emails) in the document. The host renderer
  can look those up by `id`.

## Responsibility split

| Concern | FlowDoc | Host |
| --- | --- | --- |
| Trigger detection, menu UI, keyboard, ARIA | yes | — |
| Built-in slash commands | yes | — |
| Host-specific slash commands | runs them | defines label + `run` |
| People search | calls `mentions.search` (debounced, abortable) | implements it |
| Mention identity, profile, notifications | stores `{id,label}` only | owns |
| Mention click behavior | optional `onOpen` callback | decides what it does |
| Mention rendering | safe label fallback | optional `render` component |
| Authorization | preflights `$canMutateSelection` | authoritative server rules |

The contract mirrors the existing `anchors` and `assets` props: a config
object with an adapter and optional renderer, absent by default.

## API

```ts
type MentionCandidate = {id: string; label: string; detail?: string};

type MentionsViewsConfig = {
  search: (
    query: string,
    signal?: AbortSignal,
  ) => Promise<MentionCandidate[]> | MentionCandidate[];
  render?: ComponentType<{mention: {id: string; label: string}}>;
  onOpen?: (mention: {id: string; label: string}) => void;
  maxResults?: number; // default 8
};

type HostCommand = {
  id: string;
  label: string;
  hint?: string;
  keywords?: string[];
  run: (context: {
    insertText: (text: string) => void;
  }) => void;
};

type CommandsConfig = {
  items: HostCommand[];
  includeBuiltins?: boolean; // default true
};
```

`CollaborativeEditorProps` gains `mentions?: MentionsViewsConfig` and
`commands?: CommandsConfig`. Typing `@` with no `mentions` prop is plain
text; stored mentions still render their label. `/` works with built-ins
even when no `commands` prop is supplied.

## Document format

New inline decorator node `mention`, version 1:

```json
{"type": "mention", "version": 1, "id": "u-17", "label": "Finance Reviewer"}
```

- Allowed wherever inline content is allowed (paragraph, heading, quote,
  code, list item, link, table cell).
- `id`: non-empty, no control characters or line breaks, ≤ 256 chars on the
  client.
- `label`: plain text, ≤ 300 chars on the client.
- Invalid imported mentions degrade to plain text (`@label` or `label`), the
  same safety posture as host anchors.
- Markdown export renders `@label`; import yields plain text (an opaque id
  must not be reconstructed).
- Server adds the type to the validation allowlist and a headless node twin
  so Yjs, history, and Markdown keep working.

## Interaction details

- Typeahead uses the existing `@lexical/react` `LexicalTypeaheadMenuPlugin`;
  no new dependency.
- `/` trigger: start of line or after whitespace, query up to 24 chars.
- `@` trigger: start of line or after whitespace, query up to 40 chars.
- Selecting an option removes the typed trigger text and inserts the result;
  mentions are followed by a space.
- Requesting a command in a block the caller cannot write closes the menu and
  does nothing. Built-in block changes already have section command guards;
  the menu preflights as well.
- Block conversion and table insertion are extracted from `Toolbar` so the
  menu and the toolbar cannot drift.

## Risks and mitigations

- **Schema drift:** client node, server node, validator, and Markdown handler
  are added in the same change, with round-trip tests.
- **Async races:** mention search aborts stale requests and ignores results
  for a closed menu.
- **Menu collision:** both triggers exclude punctuation in their query, so
  `/` cannot open inside an `@` query or the reverse.
- **Narrow layout:** the menu is a floating overlay with a viewport clamp;
  it never sits inside the text column.

## Verification

Unit tests for the node, normalization, filters, and the presentational menu;
server validation and Markdown tests; Playwright coverage for `/table` and
`@Finance Reviewer`; the full gate and the live section walkthrough.

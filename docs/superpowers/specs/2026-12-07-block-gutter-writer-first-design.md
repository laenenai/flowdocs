# Block gutter: writer-first redesign

Date: 2026-12-07
Status: proposed
Scope: `packages/react` (gutter, block status, editor CSS), docs

## Intent

The gutter exists for people writing a document. It should make two things
easy — add a block, move a block — and keep two things visible while they
write: whether a block has instructions, and where its open notes are. It
should not read as a row of four equal controls.

Today every block row can show `+`, `⠿`, `(i)`, and a note count in a 72px
strip. Rows with instructions or open comments are forced visible, so template
documents show three icons beside almost every block. Section rows add a
second layer: label, progress, lock, and an “Add block” text button.

## Goals

- Two verbs in the left gutter: `+` and `⠿`, only on hover or focus.
- One status affordance per block for instructions and open notes.
- Note counts scannable at rest; instructions readable while writing.
- Section label, progress, and lock live in the section header, not the gutter.
- No “Add block” row.
- Keyboard reachable; no information available only on hover.
- Work on narrow screens without overlapping text.

## Non-goals

- Changing comment threading, note data, or the requirements panel.
- Changing server authorization, section policy, or lock semantics.
- A separate review mode.
- Gutter support for nested sections.

## Approaches

- **A — left is verbs, right is status (chosen).** Two hover controls on the
  left; one status chip in a right lane; inline instruction hint on the
  focused block. Separates *do* from *know*.
- **B — one rail, one overflow.** `(i)` and notes collapse into a `⋯` pill.
  Simpler, but note counts stop being scannable and instructions cost a click.
- **C — one handle, one menu.** Only `⠿`; everything in its menu. Calmest, but
  hides exactly what writers need while writing.

A was chosen because writers need note visibility and instructions during
writing, not behind a menu.

## Design

### Left rail: verbs only

- Two buttons, `+` then `⠿`, 21–22px targets, 2px gap.
- Visible on `:hover`, `:focus-within`, and while the insert menu is open.
- Row width drops from 72–80px to ~50px. Content keeps its 84px left padding,
  so the rail never touches the text.
- Locked blocks keep `+` (insert after is a document write, not a block write)
  but drop `⠿`.
- Read-only sections show neither.

### Status chip: one per block, in a right lane

- A single button in a narrow right lane outside the text column — not
  overlaid on content, so tables and images cannot collide with it.
- Contents: `i` when the block has instructions, a count bubble when it has
  open notes, both (`i · 2`) when both. Nothing when neither.
- Always visible when present. Clicking opens one popover containing the
  block's instructions and its open notes, with “Open in comments”.
- The chip is tabbable and returns focus on close.
- Adds ~28px to the content's right padding when the lane is active; at
  <720px the chip renders under the block instead, left-aligned.

### Instructions while writing

- When a block with instructions is focused or empty, render one muted line
  under it: the instruction, truncated with the full text in the popover.
- The line is inert text, not a control; it disappears when the block loses
  focus and has content.

### Section chrome

- Label, `N/M` progress, and lock state render in the section header only.
- Remove the gutter section rows and the “Add block” rows.
- Inserting at the end of a section uses the last block's `+`; Enter at the
  end already creates a sibling inside the section.

### Keyboard

- The toolbar already inserts block types; the status popover adds **Move up**
  and **Move down** so reordering does not require dragging.
- Status chip and section info are in the tab order; the verb rail remains a
  pointer affordance, with the popover and toolbar as the keyboard paths.

## What is left to the builder

Exact spacing, chip/popover styling, CSS breakpoints, and test structure.
The interaction model above is fixed.

## Verification

- Unit: chip state for instructions-only, notes-only, both, neither; section
  progress formatting; `canEditSection` still gates the verbs.
- Component: no verbs at rest; verbs on hover/focus; chip opens with both
  instructions and notes; Escape/focus return.
- E2E: a sectioned document shows chips and no gutter section rows; insert and
  drag still work; narrow viewport does not overlap text.
- Docs: update `README.md` (feature story, API summary, table list, seed
  behaviour, verification numbers, limitations) as part of this change.

## Risks

- A template where every block has instructions can still look busy; the chip
  is deliberately quieter than three buttons.
- The right lane costs horizontal room; the <720px fallback is part of the
  work, not a follow-up.

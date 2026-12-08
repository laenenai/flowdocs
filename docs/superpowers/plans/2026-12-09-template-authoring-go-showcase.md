# Template Authoring Go Showcase Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the published template authoring component to the Go showcase SPA and prove validate → publish → instantiate through the BFF.

**Architecture:** The Go BFF already proxies `/api/*` with a bucket-wide owner token, so no Go code changes. This plan adds one React route, one Documents-page entry, the package dependency and stylesheet, and a Playwright proof that authors a template and then creates a document from it.

**Tech Stack:** React 19, React Router 7, Vite, Vitest, Playwright, the Go BFF, the published `flowdoc-template-authoring` package.

**Spec:** `docs/superpowers/specs/2026-12-09-template-authoring-design.md`

**Prerequisite:** Execute this plan in the same v3-based worktree after the core plan, so `packages/template-authoring` exists and the server has the two routes. The v3 branch already contains the Go showcase (`apps/flowdoc-app`) via its `66d79ed` merge with `github/main`; no main-based worktree or npm publication is required.

## Global Constraints

- **No Go code change.** The BFF proxy and its bucket-wide owner token are already in place.
- **No new external dependency** in the Go app; only the workspace package.
- **Same component, no copy.** Import `TemplateAuthoring` and `createHttpTemplateAuthoringClient` from `flowdoc-template-authoring`.
- **Browser auth is the session cookie.** The client uses `credentials: 'same-origin'` and sets no `Authorization` header.
- **Publishing is bucket-scoped.** The showcase token is bucket-wide owner, so it cannot publish deployment templates. The UI may still show the scope selector; a deployment attempt is a 403.
- **No service token in the browser.**
- **No e2e credential or URL changes** beyond the new authoring step.

## Review Focus

1. **The browser must never send an Authorization header.** Test the adapter options and keep the BFF as the only token holder.
2. **The authoring page must sit inside the authenticated shell**, so an anonymous visit renders the login page rather than the editor.
3. **Publishing must work through the BFF's bucket-wide owner token, not a service token.** The e2e proves the real path.
4. **A below-owner demo role must fail cleanly** with 403 guidance rather than an unhandled error. The component already handles this; the app test pins the no-header adapter.
5. **The published package's CSS must load in the showcase build**, including the embedded Go assets build.

---

### Task 1: Showcase route, page, and entry

**Files:**
- Modify: `apps/flowdoc-app/web/package.json` (add `flowdoc-template-authoring`)
- Modify: `apps/flowdoc-app/web/src/main.tsx` (import package styles)
- Modify: `apps/flowdoc-app/web/src/App.tsx` (route)
- Modify: `apps/flowdoc-app/web/src/pages/DocumentsPage.tsx` (entry)
- Create: `apps/flowdoc-app/web/src/pages/TemplateAuthoringPage.tsx`
- Create: `apps/flowdoc-app/web/src/pages/TemplateAuthoringPage.test.tsx`
- Modify: `apps/flowdoc-app/web/src/pages/DocumentsPage.test.tsx` (entry assertion)
- Modify: `scripts/app-build.mjs` (build the authoring package before the SPA)
- Modify: `package-lock.json` (run `npm install`)

**Interfaces:**
- Consumes: `TemplateAuthoring`, `createHttpTemplateAuthoringClient` from `flowdoc-template-authoring`.
- Produces route `/templates/new` inside the authenticated `Shell` and a `New template` link on `/`.

- [ ] **Step 1: Write the failing page test**

`TemplateAuthoringPage.test.tsx`:

```tsx
// @vitest-environment jsdom
import {render, screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  createClient: vi.fn((_options?: unknown) => ({marker: true})),
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}));

vi.mock('flowdoc-template-authoring', () => ({
  TemplateAuthoring: () => <div data-testid="authoring" />,
  createHttpTemplateAuthoringClient: (...args: unknown[]) => mocks.createClient(...args),
}));

import {TemplateAuthoringPage} from './TemplateAuthoringPage';

afterEach(() => {
  vi.clearAllMocks();
});

describe('TemplateAuthoringPage', () => {
  it('uses the same-origin BFF client', () => {
    render(<MemoryRouter><TemplateAuthoringPage /></MemoryRouter>);
    expect(mocks.createClient).toHaveBeenCalledWith({credentials: 'same-origin'});
    expect(screen.getByTestId('authoring')).toBeTruthy();
  });
});
```

- [ ] **Step 2: Run and verify failure**

Run: `npm test -w @flowdoc/app-web -- src/pages/TemplateAuthoringPage.test.tsx`
Expected: FAIL because the page does not exist.

- [ ] **Step 3: Implement the page and wiring**

- Add `"flowdoc-template-authoring": "0.1.0"` to the `apps/flowdoc-app/web/package.json` dependencies, then run `npm install` from the repository root.
- `main.tsx`: add `import 'flowdoc-template-authoring/styles.css';` after `flowdoc/styles.css` and before `./styles.css`.
- `App.tsx`: inside the authenticated `Shell` routes, add
  `<Route path="/templates/new" element={<TemplateAuthoringPage />} />`.
- `TemplateAuthoringPage.tsx`:

```tsx
import {useCallback} from 'react';
import {useNavigate} from 'react-router-dom';
import {
  TemplateAuthoring,
  createHttpTemplateAuthoringClient,
} from 'flowdoc-template-authoring';

const client = createHttpTemplateAuthoringClient({credentials: 'same-origin'});

export function TemplateAuthoringPage() {
  const navigate = useNavigate();
  const back = useCallback(() => navigate('/'), [navigate]);
  return <TemplateAuthoring client={client} onBack={back} onPublished={back} />;
}
```

- `DocumentsPage.tsx`: add a link next to “New from template”:
  `<Link className="button" to="/templates/new">New template</Link>`.
  Ensure `Link` is already imported (it is, for document rows).
- `scripts/app-build.mjs`: add `await run('npm', ['run', 'build', '-w', 'flowdoc-template-authoring']);` immediately after the existing `flowdoc` build and before `@flowdoc/app-web`.
- `DocumentsPage.test.tsx`: add a test that renders the page and asserts
  `screen.getByRole('link', {name: 'New template'}).getAttribute('href') === '/templates/new'`. Use the existing `renderDocumentsPage` helper and a resolved `listDocumentsMock`.

- [ ] **Step 4: Build the package, then run the app tests and typecheck**

Run: `npm run build -w flowdoc-template-authoring && npm test -w @flowdoc/app-web -- src/pages/TemplateAuthoringPage.test.tsx src/pages/DocumentsPage.test.tsx`
Expected: PASS.

Run: `npm run typecheck -w @flowdoc/app-web`
Expected: PASS.

- [ ] **Step 5: Build the embedded showcase**

Run: `npm run app:build`
Expected: PASS; the built SPA includes the authoring page and the package CSS.

- [ ] **Step 6: Commit**

```bash
git add apps/flowdoc-app/web/package.json apps/flowdoc-app/web/src/main.tsx \
  apps/flowdoc-app/web/src/App.tsx apps/flowdoc-app/web/src/pages/DocumentsPage.tsx \
  apps/flowdoc-app/web/src/pages/TemplateAuthoringPage.tsx \
  apps/flowdoc-app/web/src/pages/TemplateAuthoringPage.test.tsx \
  apps/flowdoc-app/web/src/pages/DocumentsPage.test.tsx scripts/app-build.mjs package-lock.json
git commit -m "feat(app-web): add template authoring page"
```

---

### Task 2: Showcase authoring e2e

**Files:**
- Modify: `scripts/app-showcase-e2e.mjs`
- Modify: `scripts/app-e2e.mjs` only if the proof needs a new log line

**Interfaces:**
- Consumes: the `/templates/new` route and the two server endpoints.
- Produces: a Playwright proof that signs in, validates, publishes, and instantiates from the new template.

- [ ] **Step 1: Add the failing proof step**

In `runShowcaseProof`, after the Dex login step and before the existing gallery step, add a helper flow:

```js
const templateId = `showcase-${unique}`;
const templateSource = JSON.stringify({
  schema: 1,
  id: templateId,
  version: '1.0.0',
  defaultLocale: 'en',
  label: {en: `Showcase ${unique}`},
  approval: {mode: 'single', role: 'reviewer'},
  blocks: [
    {key: 'summary', type: 'paragraph', label: {en: 'Summary'}, required: true, instructions: {en: 'Write a summary.'}},
  ],
  checks: [],
}, null, 2);

await step('opening the template authoring page', () =>
  page1.getByRole('link', {name: 'New template'}).click(),
);
await step('waiting for the authoring source field', () =>
  page1.getByLabel('Manifest source').waitFor({state: 'visible', timeout: 30_000}),
);
await step('selecting JSON format', () =>
  page1.getByLabel('Format').selectOption('json'),
);
await step('entering the template source', () =>
  page1.getByLabel('Manifest source').fill(templateSource),
);
await step('validating the template', () =>
  page1.getByRole('button', {name: 'Validate'}).click(),
);
await step('waiting for the valid preview', () =>
  page1.getByText(templateId).first().waitFor({state: 'visible', timeout: 30_000}),
);
await step('opening publish confirmation', () =>
  page1.getByRole('button', {name: 'Publish'}).click(),
);
await step('confirming publish', () =>
  page1.getByRole('dialog', {name: 'Publish template'})
    .getByRole('button', {name: 'Confirm publish'})
    .click(),
);
await step('waiting for the publish success', () =>
  page1.getByText(/Published/i).waitFor({state: 'visible', timeout: 30_000}),
);
await step('returning to the documents page', () =>
  page1.getByRole('button', {name: 'Continue'}).click(),
);
```

Then extend the existing gallery step: after returning to `/`, open the gallery and select the new card by its label (`Showcase ${unique}`), create a document titled `authored-${unique}`, and assert the new document renders the `Summary` block. After that, the existing Vendor policy gallery flow runs unchanged (open the gallery again, select Vendor policy, use `documentTitle`/`marker`).

- [ ] **Step 2: Run the proof and verify it fails**

Run: `npm run app:e2e`
Expected: FAIL at the new authoring step (route or selectors not present) before the package and app wiring are complete.

- [ ] **Step 3: Make the selectors match the package's accessible names**

The package uses: link/button text `New template` on the Documents page; labels `Format` and `Manifest source`; buttons `Validate`, `Publish`; dialog accessible name `Publish template`; confirm button `Confirm publish`. If the package's dialog name differs, update only the proof to the package's actual accessible name; do not add app-specific test IDs.

- [ ] **Step 4: Run the proof and verify it passes**

Run: `npm run app:e2e`
Expected: PASS, including the new template publish and the document created from it.

- [ ] **Step 5: Commit**

```bash
git add scripts/app-showcase-e2e.mjs
git commit -m "test(app-e2e): prove template authoring through the BFF"
```

---

## Self-Review

- **Spec coverage:** the showcase route, entry, cookie-based adapter, CSS import, embedded build, and e2e are covered. No Go code is changed.
- **Type consistency:** the component import names match the core package exports; the client options match `HttpTemplateAuthoringOptions`.
- **Review Focus tests:** no Authorization header is asserted in Task 1; the authenticated-shell requirement is covered by mounting the route inside `Shell`; the real BFF token path is the e2e in Task 2.
- **No package copy:** the app imports the published workspace package.

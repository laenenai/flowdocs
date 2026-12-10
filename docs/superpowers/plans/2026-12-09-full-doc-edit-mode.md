# Full-Document Edit Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Render every writable section near the viewport as a live collaborative editor, keep the page to one WebSocket and one tree-scoped token, and enforce per-block locks without regressing previews, comments, history, or review.

**Architecture:** `TreePage` owns one `useCollaborationSocket` and one `useCollabToken(treeId, 'tree')`. A tree-scoped BFF token is narrowed to `.flowdoc-tree/<treeId>/`. Editors mount only for sections within a one-viewport margin (plus the focused section). The server tracks admissions per `(socket, document)` so several document providers can share one raw WebSocket safely. Locked blocks stay read-only through the editor's existing `BlockPolicyMap`.

**Tech Stack:** React 19, Lexical, Yjs, Hocuspocus, TypeScript, Go BFF, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-09-full-doc-edit-mode-design.md`

**Branch:** create `feat/full-doc-edit-mode` from `github/main` before Task 1. Do not implement on `design/full-doc-edit-mode`.

## Global Constraints

- No new runtime dependency.
- Exactly one Hocuspocus WebSocket per page.
- Exactly one collaboration-token request per page in tree mode; every section provider shares it.
- Editors mount only near the viewport or when focused; far sections render previews.
- A section with edit capability stays editable when some blocks are locked; locked blocks refuse mutation.
- Preserve read-only and comment-only behavior independently.
- Keep “FlowDoc” / “FlowDoc Templates” user-facing copy; internal `tree` names stay.
- The server remains authoritative for writes; block locks are the editor’s UX guard.
- A FlowDoc with more than 50 sections must not overflow the content-event request.
- Preserve existing authoring, review, history, members, mentions, and commands behavior.

## Review Focus

1. **Many sections, edit rights:** a 100-section FlowDoc must mount a few editors near the viewport and one socket, not one editor and one socket per section.
2. **Partially locked section:** an unlocked block accepts edits while a locked block refuses them, and the section does not become wholly read-only.
3. **Read-only vs comment-only:** a viewer with comment but no edit rights gets a read-only live editor near the viewport; a viewer with neither gets an inert preview.
4. **Multiplexed token expiry:** when one document’s admission expires, only that user’s connection/documents close; another collaborator in the same room stays connected, and another document on the same socket is released independently.
5. **Large-document preview stream:** scrolling a 100-section FlowDoc does not exceed the 50-document content-event cap, does not reconnect the SSE per section crossing, and does not trigger preview 429s.

## File Structure

- `apps/flowdoc-app/internal/httpserver/collab.go` — tree-scope branch for minting the token.
- `apps/flowdoc-app/internal/httpserver/collab_test.go` — BFF token tests.
- `packages/server/src/tree/connection-invalidator.ts` — per-`(connectionId, documentId)` admissions and closers.
- `packages/server/src/collab.ts` — pass document ids to the invalidator; key closers by socket+document.
- `packages/server/src/tree/connection-invalidator.test.ts` — admission independence tests.
- `packages/server/src/tree/connection-invalidator.integration.test.ts` — update signature call.
- `apps/flowdoc-app/web/src/api/collab.ts` — `scope` query parameter.
- `apps/flowdoc-app/web/src/hooks/useCollabToken.ts` — token scope.
- `apps/flowdoc-app/web/src/hooks/useAppConfig.ts` — fetch `/bff/config` once per page.
- `packages/react/src/collaborationSocket.ts` — empty URL returns no socket.
- `apps/flowdoc-app/web/src/components/SectionEditor.tsx` — shared-session props.
- `apps/flowdoc-app/web/src/pages/TreePage.tsx` — page socket/token, lazy live slots, focus, block policies, preview revisions.
- `apps/flowdoc-app/web/src/hooks/useNearViewport.ts` — viewport-margin membership.
- `apps/flowdoc-app/web/src/components/SectionPreview.tsx` — lazy preview, re-entry refetch.
- `apps/flowdoc-app/web/src/hooks/useContentEvents.ts` — debounce document-list changes.
- `scripts/app-tree-e2e.mjs` — one-socket and full-edit browser proof.

---

### Task 1: BFF tree-scoped collaboration token

**Files:**
- Modify: `apps/flowdoc-app/internal/httpserver/collab.go`
- Test: `apps/flowdoc-app/internal/httpserver/collab_test.go`
- Test: `packages/server/src/auth-jwt-mode.test.ts`

**Interfaces:**
- Consumes: `token.Scope`, `token.TreeGrant`, `flowdoc.TreeMetadata.ID`.
- Produces: `GET /bff/collab-token?documentId=<treeId>&scope=tree` returns `{token, expiresAt}`. The token has no `doc` claim, `prefix = ".flowdoc-tree/<treeId>/"`, `bucket = grant.Bucket`, `role = grant.Role`, and one tree grant. Unknown `scope` values answer 400 with no token.
- Produces: the collaboration server admits that no-`doc` token only for locations whose key starts with the tree prefix.

- [ ] **Step 1: Write the failing BFF tests**

Add to `collab_test.go`:

```go
func TestCollabTokenTreeScopeMintsAPrefixedTokenWithoutADocumentBinding(t *testing.T) {
	f := newCollabFixture(t, &fakeMetadataChecker{metadata: treeMetadata()})

	w := f.do(collabRequest(http.MethodGet, documentQuery()+"&scope=tree", f.sessionCookie()))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d; body = %q", w.Code, http.StatusOK, w.Body.String())
	}
	var response struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode response error = %v", err)
	}
	claims := f.parseToken(t, response.Token)
	if claims.Doc != "" {
		t.Errorf("doc = %q, want no document binding", claims.Doc)
	}
	if want := ".flowdoc-tree/" + testDocumentID + "/"; claims.Prefix != want {
		t.Errorf("prefix = %q, want %q", claims.Prefix, want)
	}
	if claims.Bucket != "default" || claims.Role != token.RoleOwner {
		t.Errorf("bucket/role = %q/%q, want default/owner", claims.Bucket, claims.Role)
	}
	if len(claims.TreeGrants) != 1 || claims.TreeGrants[0].TreeID != testDocumentID {
		t.Errorf("treeGrants = %+v, want the requested tree", claims.TreeGrants)
	}
}

func TestCollabTokenTreeScopeUsesTheResolvedTreeForAContentDocument(t *testing.T) {
	metadata := treeMetadata()
	metadata.ContentDocumentID = testContentDocumentID
	f := newCollabFixture(t, &fakeMetadataChecker{metadata: metadata})

	w := f.do(collabRequest(
		http.MethodGet,
		"documentId="+url.QueryEscape(testContentDocumentID)+"&scope=tree",
		f.sessionCookie(),
	))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d; body = %q", w.Code, http.StatusOK, w.Body.String())
	}
	var response struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode response error = %v", err)
	}
	claims := f.parseToken(t, response.Token)
	if claims.Doc != "" {
		t.Errorf("doc = %q, want no document binding", claims.Doc)
	}
	if want := ".flowdoc-tree/" + testDocumentID + "/"; claims.Prefix != want {
		t.Errorf("prefix = %q, want the resolved tree prefix %q", claims.Prefix, want)
	}
}

func TestCollabTokenRejectsAnUnknownScope(t *testing.T) {
	f := newCollabFixture(t, &fakeMetadataChecker{metadata: treeMetadata()})

	w := f.do(collabRequest(http.MethodGet, documentQuery()+"&scope=branch", f.sessionCookie()))
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want %d", w.Code, http.StatusBadRequest)
	}
	if f.checker.calls != 0 {
		t.Errorf("checker called %d times, want 0", f.checker.calls)
	}
	assertNoToken(t, w)
}
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd apps/flowdoc-app && go test ./internal/httpserver -run 'TestCollabToken' -count=1`

Expected: the tree-scope tests fail because the token still carries `doc == testDocumentID` and the grant prefix; the unknown-scope test gets 200.

- [ ] **Step 3: Implement the scope branch**

In `collab.go`, import `fmt`. After the `documentID` validation and before the session lookup, add:

```go
scope := r.URL.Query().Get("scope")
if scope != "" && scope != "tree" {
	http.Error(w, "invalid scope", http.StatusBadRequest)
	return
}
```

Replace the final `h.issuer.Sign(...)` scope with:

```go
documentBinding := documentID
topLevelPrefix := grant.Prefix
if scope == "tree" {
	documentBinding = ""
	topLevelPrefix = fmt.Sprintf(".flowdoc-tree/%s/", metadata.ID)
}
minted, expiresAt, err := h.issuer.Sign(sess.Identity, token.Scope{
	Bucket:     grant.Bucket,
	Prefix:     topLevelPrefix,
	Role:       grant.Role,
	DocumentID: documentBinding,
	TreeGrants: []token.TreeGrant{grant},
})
```

Do not copy `grant.Prefix` into a tree-scoped token: it is bucket-wide (often `""`) and would let the no-`doc` token open unrelated rooms.

- [ ] **Step 4: Add the server-side prefix admission test**

In `packages/server/src/auth-jwt-mode.test.ts`, add two cases to the JWT-mode REST boundaries. This uses `authenticateConnection` and `assertClaimsAccess` directly so it does not need a database-backed tree classification:

```ts
it('admits a no-doc token only inside its tree content prefix', async () => {
  const treeId = '33333333-3333-4333-8333-333333333333';
  const contentId = '44444444-4444-4444-8444-444444444444';
  const token = await signToken({
    documentId: null,
    prefix: `.flowdoc-tree/${treeId}/`,
  });
  const claims = await auth.authenticateConnection(contentId, token);

  expect(() => auth.assertClaimsAccess(
    claims,
    {bucket: 'acme', id: contentId, key: `.flowdoc-tree/${treeId}/${contentId}`},
    'read',
  )).not.toThrow();
  expect(() => auth.assertClaimsAccess(
    claims,
    {bucket: 'acme', id: DOCUMENT_ID, key: 'contracts/msa'},
    'read',
  )).toThrow('Document not found');
});
```

Run: `npm test -w @lexical-collab/server -- src/auth-jwt-mode.test.ts -t 'tree content prefix'`

Expected: PASS. The real tree-grant authorization over content documents is already covered by the tree integration tests and by the Task 9 browser proof, which mints this exact token against the live server.

- [ ] **Step 5: Run the Go tests to verify the BFF change passes**

Run: `cd apps/flowdoc-app && go test ./internal/httpserver -run 'TestCollabToken' -count=1`

Expected: PASS, including the existing default per-document tests.

- [ ] **Step 6: Commit**

```bash
git add apps/flowdoc-app/internal/httpserver/collab.go \
  apps/flowdoc-app/internal/httpserver/collab_test.go \
  packages/server/src/auth-jwt-mode.test.ts
git commit -m "feat(bff): mint tree-scoped collaboration tokens"
```

---

### Task 2: Per-document server admissions on a shared socket

**Files:**
- Modify: `packages/server/src/tree/connection-invalidator.ts`
- Modify: `packages/server/src/collab.ts`
- Test: `packages/server/src/tree/connection-invalidator.test.ts`
- Test: `packages/server/src/tree/connection-invalidator.integration.test.ts`

**Interfaces:**
- Produces: `assertUpdateAllowed(connectionId: string, documentId: string, now?: number): void`
- Produces: `releaseConnection(connectionId: string, documentId?: string): void`
- Produces: `createTreeRoomInvalidator` dependency `closeConnection?(connectionId: string, documentId: string): void`
- Internal: admissions keyed by `admissionKey(connectionId, documentId) = connectionId + "\u0000" + documentId`.

- [ ] **Step 1: Write the failing admission-independence tests**

In `connection-invalidator.test.ts`, update the harness so closers record the document:

```ts
const closedConnections: string[] = [];
// ...
closeConnection: (connectionId, documentId) => {
  closedConnections.push(`${connectionId}:${documentId}`);
},
```

Update existing `assertUpdateAllowed` calls to pass the document id used by `admit` (which defaults the document id to the connection id), and update the `harnessesClose` helper to expect the composite `connectionId:documentId`:

```ts
harness.invalidator.assertUpdateAllowed('later', 'later', harness.now())

function harnessesClose(harness: Harness, connectionIds: string[]): void {
  expect(harness.closedConnections).toEqual(connectionIds.map((id) => `${id}:${id}`));
  expect(harness.closedDocuments).toEqual([]);
}
```

Add:

```ts
it('keeps two documents on one socket independent', async () => {
  const harness = makeHarness();
  admit(harness, {connectionId: 'socket-1', documentId: 'content-a', expiresAt: harness.now() + 2 * SECOND});
  admit(harness, {connectionId: 'socket-1', documentId: 'content-b', expiresAt: harness.now() + 5 * SECOND});

  expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-a', harness.now())).not.toThrow();
  expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-b', harness.now())).not.toThrow();

  await harness.advance(2 * SECOND);
  expect(harness.closedConnections).toEqual(['socket-1:content-a']);
  expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-b', harness.now())).not.toThrow();
  expect(harness.closedDocuments).toEqual([]);

  await harness.advance(3 * SECOND);
  expect(harness.closedConnections).toEqual(['socket-1:content-a', 'socket-1:content-b']);
});

it('releases one document without dropping another document on the same socket', () => {
  const harness = makeHarness();
  admit(harness, {connectionId: 'socket-1', documentId: 'content-a'});
  admit(harness, {connectionId: 'socket-1', documentId: 'content-b'});

  harness.invalidator.releaseConnection('socket-1', 'content-a');
  expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-a', harness.now())).toThrow(/expired|closed/i);
  expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-b', harness.now())).not.toThrow();

  harness.invalidator.releaseConnection('socket-1');
  expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-b', harness.now())).toThrow(/expired|closed/i);
});

it('re-admitting one document refreshes only that document deadline', async () => {
  const harness = makeHarness();
  admit(harness, {connectionId: 'socket-1', documentId: 'content-a', expiresAt: harness.now() + 10 * SECOND});
  admit(harness, {connectionId: 'socket-1', documentId: 'content-b', expiresAt: harness.now() + 2 * SECOND});
  admit(harness, {connectionId: 'socket-1', documentId: 'content-a', expiresAt: harness.now() + 20 * SECOND});

  await harness.advance(2 * SECOND);
  expect(harness.closedConnections).toEqual(['socket-1:content-b']);
  expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-a', harness.now())).not.toThrow();
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/tree/connection-invalidator.test.ts`

Expected: FAIL because `assertUpdateAllowed` takes only a connection id and `releaseConnection` releases the entire socket.

- [ ] **Step 3: Implement composite admissions**

In `connection-invalidator.ts`:

```ts
function admissionKey(connectionId: string, documentId: string): string {
  return `${connectionId}\u0000${documentId}`;
}
```

Extend `Admission` with `connectionId: string`. In `trackAdmission`:

```ts
const key = admissionKey(input.connectionId, input.documentId);
const previous = admissions.get(key);
if (previous !== undefined) clearTimeout(previous.timer);
// ...
const admission = {
  treeId: input.treeId,
  documentId: input.documentId,
  connectionId: input.connectionId,
  // ...
  timer: setTimeout(() => {
    const current = admissions.get(key);
    if (current === undefined || !current.open) return;
    current.open = false;
    closeAdmissionConnection(input.connectionId, input.documentId);
    if (deps.closeConnection === undefined) deps.closeConnections(input.documentId);
  }, Math.max(0, deadline - now)),
};
admissions.set(key, admission);
```

Remove the old `invalidator.releaseConnection(input.connectionId)` call. In `assertUpdateAllowed`:

```ts
assertUpdateAllowed(connectionId, documentId, now = deps.now()) {
  const admission = admissions.get(admissionKey(connectionId, documentId));
  // ...unchanged checks using `admission`
}
```

In `releaseConnection`:

```ts
releaseConnection(connectionId, documentId) {
  if (documentId !== undefined) {
    const key = admissionKey(connectionId, documentId);
    const admission = admissions.get(key);
    if (admission === undefined) return;
    clearTimeout(admission.timer);
    admissions.delete(key);
    return;
  }
  for (const [key, admission] of admissions) {
    if (admission.connectionId !== connectionId) continue;
    clearTimeout(admission.timer);
    admissions.delete(key);
  }
}
```

Change `closeAdmissionConnection`:

```ts
function closeAdmissionConnection(connectionId: string, documentId: string): void {
  if (deps.closeConnection !== undefined) deps.closeConnection(connectionId, documentId);
}
```

Update the `TreeRoomInvalidator` type signatures and the `closeConnection?` dependency type. Keep `closeConnections(documentId)` for structural room invalidation only.

- [ ] **Step 4: Update the collaboration call sites**

In `collab.ts`, add a module-level key helper:

```ts
function connectionKey(connectionId: string, documentId: string): string {
  return `${connectionId}\u0000${documentId}`;
}
```

Update:

```ts
// revalidateCollaborationContext
treeRooms.assertUpdateAllowed(details.connectionId, documentName);

// connected
options.treeRooms?.assertUpdateAllowed(connectionId, payload.documentName);
const key = connectionKey(connectionId, payload.documentName);
connectionClosers.set(key, () => {
  payload.connection.close({code: 1013, reason: 'Collaboration admission expired'});
  payload.connection.webSocket.close(1013, 'Collaboration admission expired');
  connectionClosers.delete(key);
});

// onTokenSync
if (previous.connectionId !== undefined) {
  options.treeRooms?.releaseConnection(previous.connectionId, documentName);
}

// beforeHandleMessage
options.treeRooms?.assertUpdateAllowed(details.connectionId, payload.documentName);

// onDisconnect finally
connectionClosers.delete(connectionKey(details.connectionId, documentName));
options.treeRooms?.releaseConnection(details.connectionId, documentName);

// startCollaborationServer
closeConnection: (connectionId, documentId) =>
  connectionClosers.get(connectionKey(connectionId, documentId))?.(),
```

- [ ] **Step 5: Update the integration test signature**

In `connection-invalidator.integration.test.ts`, change:

```ts
invalidator.assertUpdateAllowed('root-writer', rootContentId)
```

- [ ] **Step 6: Run the server tests**

Run:

```bash
npm test -w @lexical-collab/server -- src/tree/connection-invalidator.test.ts src/tree/connection-invalidator.integration.test.ts
npm run typecheck -w @lexical-collab/server
```

Expected: PASS. No `server.closeConnections(documentId)` call was added to expiry.

- [ ] **Step 7: Commit**

```bash
git add packages/server/src/tree/connection-invalidator.ts \
  packages/server/src/tree/connection-invalidator.test.ts \
  packages/server/src/tree/connection-invalidator.integration.test.ts \
  packages/server/src/collab.ts
git commit -m "feat(server): fence collaboration admissions per socket and document"
```

---

### Task 3: Client token scope, app config, and empty-socket guard

**Files:**
- Modify: `apps/flowdoc-app/web/src/api/collab.ts`
- Test: `apps/flowdoc-app/web/src/api/collab.test.ts`
- Modify: `apps/flowdoc-app/web/src/hooks/useCollabToken.ts`
- Test: `apps/flowdoc-app/web/src/hooks/useCollabToken.test.ts`
- Create: `apps/flowdoc-app/web/src/hooks/useAppConfig.ts`
- Test: `apps/flowdoc-app/web/src/hooks/useAppConfig.test.tsx`
- Modify: `packages/react/src/collaborationSocket.ts`
- Test: `packages/react/src/collaborationSocket.test.tsx`

**Interfaces:**
- Produces: `fetchCollabToken(documentId: string, scope: 'document' | 'tree' = 'document'): Promise<CollabToken>`
- Produces: `useCollabToken(documentId: string, scope: 'document' | 'tree' = 'document')`
- Produces: `useAppConfig(): { config: AppConfig | null; error: Error | null }`
- Produces: `useCollaborationSocket('')` returns `null` and creates no `HocuspocusProviderWebsocket`.

- [ ] **Step 1: Write the failing client tests**

In `collab.test.ts`, assert the query shape:

```ts
it('asks for a tree-scoped token only when requested', async () => {
  const fetchMock = vi.mocked(fetch).mockResolvedValue(
    new Response(JSON.stringify({ token: 't', expiresAt: '2026-12-09T12:05:00Z' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );

  await fetchCollabToken('doc-1');
  expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/bff/collab-token?documentId=doc-1');

  await fetchCollabToken('doc-1', 'tree');
  expect(String(fetchMock.mock.calls[1]?.[0])).toBe('/bff/collab-token?documentId=doc-1&scope=tree');
});
```

In `useCollabToken.test.ts`, add:

```ts
it('passes the tree scope through to the token client', async () => {
  fetchCollabTokenMock.mockResolvedValueOnce(token('tree-token'));
  const { result } = renderHook(() => useCollabToken('tree-1', 'tree'));
  await flush();

  expect(fetchCollabTokenMock).toHaveBeenCalledWith('tree-1', 'tree');
  expect(result.current.token).toBe('tree-token');
});
```

Keep the existing default test asserting `fetchCollabToken` is called with one argument.

In `useAppConfig.test.tsx`:

```tsx
// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppConfig } from './useAppConfig';
import { getAppConfig } from '../api/client';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return { ...actual, getAppConfig: vi.fn() };
});

const getAppConfigMock = vi.mocked(getAppConfig);

beforeEach(() => getAppConfigMock.mockReset());
afterEach(cleanup);

describe('useAppConfig', () => {
  it('loads the page configuration once', async () => {
    getAppConfigMock.mockResolvedValue({ collabUrl: 'ws://collab.test', bucket: 'demo' });
    const { result } = renderHook(() => useAppConfig());
    await waitFor(() => expect(result.current.config).toEqual({ collabUrl: 'ws://collab.test', bucket: 'demo' }));
    expect(getAppConfigMock).toHaveBeenCalledTimes(1);
  });

  it('exposes a configuration error', async () => {
    getAppConfigMock.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useAppConfig());
    await waitFor(() => expect(result.current.error?.message).toBe('offline'));
    expect(result.current.config).toBeNull();
  });
});
```

In `collaborationSocket.test.tsx`, add:

```tsx
it('does not create or connect a socket for an empty url', async () => {
  const { result } = renderHook(() => useCollaborationSocket(''));
  expect(result.current).toBeNull();
  expect(providerMock.instances).toHaveLength(0);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(providerMock.instances).toHaveLength(0);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run:

```bash
npm test -w @flowdoc/app-web -- src/api/collab.test.ts src/hooks/useCollabToken.test.ts src/hooks/useAppConfig.test.tsx
npm test -w flowdoc -- src/collaborationSocket.test.tsx
```

Expected: the tree-scope tests fail on the missing `scope` parameter, `useAppConfig` does not exist, and the empty URL still creates a socket.

- [ ] **Step 3: Implement**

`api/collab.ts`:

```ts
export type CollabScope = 'document' | 'tree';

export async function fetchCollabToken(
  documentId: string,
  scope: CollabScope = 'document',
): Promise<CollabToken> {
  const query = new URLSearchParams({ documentId });
  if (scope === 'tree') query.set('scope', 'tree');
  const body = requireBody(
    await apiRequest<unknown>(`/bff/collab-token?${query.toString()}`),
  );
  // ...unchanged validation
}
```

`useCollabToken.ts`: add `scope: CollabScope = 'document'`; make the in-flight key include scope; call `fetchCollabToken(documentId)` for the default scope and `fetchCollabToken(documentId, scope)` for tree scope so existing one-argument tests stay true.

`useAppConfig.ts`:

```ts
import { useEffect, useState } from 'react';
import { getAppConfig, type AppConfig } from '../api/client';

export function useAppConfig(): { config: AppConfig | null; error: Error | null } {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    let active = true;
    getAppConfig()
      .then((loaded) => { if (active) { setConfig(loaded); setError(null); } })
      .catch((failure: unknown) => {
        if (active) setError(failure instanceof Error ? failure : new Error(String(failure)));
      });
    return () => { active = false; };
  }, []);

  return { config, error };
}
```

`collaborationSocket.ts`: inside the effect, before constructing the socket:

```ts
if (url === '') {
  setSocket(null);
  return undefined;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run:

```bash
npm test -w @flowdoc/app-web -- src/api/collab.test.ts src/hooks/useCollabToken.test.ts src/hooks/useAppConfig.test.tsx
npm test -w flowdoc -- src/collaborationSocket.test.tsx
npm run typecheck -w @flowdoc/app-web
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/flowdoc-app/web/src/api/collab.ts \
  apps/flowdoc-app/web/src/api/collab.test.ts \
  apps/flowdoc-app/web/src/hooks/useCollabToken.ts \
  apps/flowdoc-app/web/src/hooks/useCollabToken.test.ts \
  apps/flowdoc-app/web/src/hooks/useAppConfig.ts \
  apps/flowdoc-app/web/src/hooks/useAppConfig.test.tsx \
  packages/react/src/collaborationSocket.ts \
  packages/react/src/collaborationSocket.test.tsx
git commit -m "feat(app): support tree-scoped collaboration tokens"
```

---

### Task 4: SectionEditor shared session and TreePage page-level socket/token

**Files:**
- Modify: `apps/flowdoc-app/web/src/components/SectionEditor.tsx`
- Test: `apps/flowdoc-app/web/src/components/SectionEditor.test.tsx`
- Modify: `apps/flowdoc-app/web/src/pages/TreePage.tsx`
- Test: `apps/flowdoc-app/web/src/pages/TreePage.test.tsx`

**Interfaces:**
- Produces: `SectionEditorProps` gains:
  - `collabUrl?: string`
  - `collaborationSocket?: CollaborationSocket`
  - `accessToken?: string`
  - `refreshAccessToken?: () => Promise<string | null | undefined>`
  - `blocks?: BlockPolicyMap`
  - `sections?: SectionPolicyMap`
- Shared mode is `collabUrl !== undefined`. In shared mode, `SectionEditor` never calls `getAppConfig` or `fetchCollabToken`, and it renders its loading state until both `collaborationSocket` and `accessToken` are present. This prevents a private socket from opening while the page socket/token is loading.
- `TreePage` calls `useAppConfig()`, `useCollaborationSocket(config?.collabUrl ?? '')`, and `useCollabToken(snapshot?.documentId ?? '', 'tree')` and passes them to the active `SectionEditor`.

- [ ] **Step 1: Write the failing SectionEditor tests**

In `SectionEditor.test.tsx`, add:

```tsx
it('uses the host token, socket, and config without minting', async () => {
  const socket = { id: 'shared-socket' } as never;
  const refresh = vi.fn(async () => 'next');
  const blocks = { b1: { blockId: 'b1', label: 'Summary', instructions: null, locked: true } };
  const sections = {
    s1: { key: 's1', label: 'Intro', instructions: null, capabilities: { read: true, comment: true, write: true, review: true }, canUnlock: false, requiredTotal: 1, requiredMet: 0 },
  };
  render(
    <SectionEditor
      documentId={TREE_ID}
      contentDocumentId={CONTENT_ID}
      readOnly={false}
      canComment
      collabUrl="ws://shared.test"
      collaborationSocket={socket}
      accessToken="tree-token"
      refreshAccessToken={refresh}
      blocks={blocks}
      sections={sections}
    />,
  );

  await waitFor(() => expect(editorCapture.props).not.toBeNull());
  expect(fetchCollabTokenMock).not.toHaveBeenCalled();
  expect(getAppConfigMock).not.toHaveBeenCalled();
  expect(editorCapture.props).toMatchObject({
    documentId: CONTENT_ID,
    collabUrl: 'ws://shared.test',
    collaborationSocket: socket,
    accessToken: 'tree-token',
    blocks,
    sections,
  });
});

it('waits for a shared token and socket instead of opening a private socket', () => {
  render(
    <SectionEditor
      documentId={TREE_ID}
      contentDocumentId={CONTENT_ID}
      readOnly={false}
      canComment
      collabUrl="ws://shared.test"
      collaborationSocket={undefined}
      accessToken={undefined}
    />,
  );

  expect(screen.queryByTestId('collaborative-editor')).toBeNull();
  expect(screen.getByText('Preparing the section editor…')).toBeTruthy();
  expect(fetchCollabTokenMock).not.toHaveBeenCalled();
  expect(getAppConfigMock).not.toHaveBeenCalled();
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/components/SectionEditor.test.tsx`

Expected: FAIL because the new props are ignored and the editor mints a per-section token/fetches config.

- [ ] **Step 3: Implement SectionEditor shared mode**

```tsx
import type {
  AssetsConfig,
  BlockPolicyMap,
  CollaborationSocket,
  CommandsConfig,
  CommentsConfig,
  MentionsConfig,
  SectionPolicyMap,
} from 'flowdoc';

export type SectionEditorProps = {
  documentId: string;
  contentDocumentId: string;
  readOnly: boolean;
  canComment: boolean;
  mentions?: MentionsConfig;
  commands?: CommandsConfig;
  collabUrl?: string;
  collaborationSocket?: CollaborationSocket;
  accessToken?: string;
  refreshAccessToken?: () => Promise<string | null | undefined>;
  blocks?: BlockPolicyMap;
  sections?: SectionPolicyMap;
};
```

Inside:

```tsx
const shared = collabUrl !== undefined;
const { user } = useAuth();
const { token: mintedToken, error: tokenError, refresh: mintRefresh } =
  useCollabToken(shared ? '' : contentDocumentId);
const editorToken = shared ? accessToken : (mintedToken ?? undefined);
const editorRefresh = shared ? refreshAccessToken : mintRefresh;
const [config, setConfig] = useState<AppConfig | null>(
  shared ? { collabUrl, bucket: '' } : null,
);
// effect only runs when !shared
```

Then gate:

```tsx
if (shared && (collaborationSocket === undefined || editorToken === undefined)) {
  return <div className="loading-panel" aria-busy="true">Preparing the section editor…</div>;
}
```

Pass `collaborationSocket`, `blocks`, `sections`, `accessToken={editorToken}`, and `refreshAccessToken={editorRefresh}` to `CollaborativeEditor`. Do not call `useCollabToken(contentDocumentId)` in shared mode; calling it with `''` is what prevents the request.

- [ ] **Step 4: Write the failing TreePage page-session test**

In `TreePage.test.tsx`, extend the `editorCapture.props` element type with `collabUrl?: string`, `collaborationSocket?: unknown`, and `accessToken?: string`, then mock the new hooks and `flowdoc`’s socket hook:

```tsx
const appConfigCapture = vi.hoisted(() => ({
  config: { collabUrl: 'ws://collab.test', bucket: 'demo' },
}));
const treeTokenCapture = vi.hoisted(() => ({
  documentId: '',
  scope: '',
  token: 'tree-token',
  refresh: vi.fn(async () => 'tree-token'),
}));
const sharedSocket = vi.hoisted(() => ({ id: 'shared-socket' }));

vi.mock('../hooks/useAppConfig', () => ({
  useAppConfig: () => ({ config: appConfigCapture.config, error: null }),
}));

vi.mock('../hooks/useCollabToken', () => ({
  useCollabToken: (documentId: string, scope = 'document') => {
    treeTokenCapture.documentId = documentId;
    treeTokenCapture.scope = scope;
    return { token: treeTokenCapture.token, error: null, refresh: treeTokenCapture.refresh };
  },
}));

vi.mock('flowdoc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('flowdoc')>();
  return {...actual, useCollaborationSocket: () => sharedSocket};
});
```

Add:

```tsx
it('gives the section editor the page socket and tree token', async () => {
  renderTree();
  await screen.findByRole('button', { name: 'Select Intro' });
  fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));

  await waitFor(() => expect(editorCapture.props.at(-1)).toMatchObject({
    documentId: TREE_ID,
    contentDocumentId: CONTENT_A,
    collabUrl: 'ws://collab.test',
    collaborationSocket: sharedSocket,
    accessToken: 'tree-token',
  }));
  expect(treeTokenCapture.documentId).toBe(TREE_ID);
  expect(treeTokenCapture.scope).toBe('tree');
});
```

- [ ] **Step 5: Run the TreePage test to verify it fails**

Run: `npm test -w @flowdoc/app-web -- src/pages/TreePage.test.tsx`

Expected: FAIL because `TreePage` does not call the new hooks or pass the props.

- [ ] **Step 6: Implement TreePage page session**

At the top of `TreePage`, add imports:

```ts
import { useCollaborationSocket } from 'flowdoc';
import { useAppConfig } from '../hooks/useAppConfig';
import { useCollabToken } from '../hooks/useCollabToken';
```

Inside the component, before early returns:

```ts
const { config } = useAppConfig();
const socket = useCollaborationSocket(config?.collabUrl ?? '');
const {
  token: treeToken,
  error: treeTokenError,
  refresh: refreshTreeToken,
} = useCollabToken(snapshot?.documentId ?? '', 'tree');
```

In the active editor branch, require the config:

```tsx
) : isActive && activatable && config !== null ? (
  <SectionEditor
    ...
    collabUrl={config.collabUrl}
    collaborationSocket={socket ?? undefined}
    accessToken={treeToken ?? undefined}
    refreshAccessToken={refreshTreeToken}
  />
) : isActive && activatable ? (
  <div className="loading-panel" aria-busy="true">Preparing the section editor…</div>
) : (
  <SectionPreview ... />
)
```

If `treeTokenError` is non-null, render the same banner `SectionEditor` used to render: “Could not authenticate this section editor. …”. Keep the existing self-contained SectionEditor fallback for other hosts by leaving its default props behavior unchanged.

- [ ] **Step 7: Run the tests to verify they pass**

Run:

```bash
npm test -w @flowdoc/app-web -- src/components/SectionEditor.test.tsx src/pages/TreePage.test.tsx
npm run typecheck -w @flowdoc/app-web
```

Expected: PASS, with the page still mounting one active editor at a time in this task.

- [ ] **Step 8: Commit**

```bash
git add apps/flowdoc-app/web/src/components/SectionEditor.tsx \
  apps/flowdoc-app/web/src/components/SectionEditor.test.tsx \
  apps/flowdoc-app/web/src/pages/TreePage.tsx \
  apps/flowdoc-app/web/src/pages/TreePage.test.tsx
git commit -m "feat(app): share one page socket and tree token across editors"
```

---

### Task 5: Near-viewport membership hook

**Files:**
- Create: `apps/flowdoc-app/web/src/hooks/useNearViewport.ts`
- Test: `apps/flowdoc-app/web/src/hooks/useNearViewport.test.tsx`

**Interfaces:**
- Produces: `useNearViewport(nodeIds: string[], options?: {rootMargin?: string}): {nearIds: ReadonlySet<string>; register(nodeId: string): (element: HTMLElement | null) => void}`
- Default `rootMargin` is `'100% 0px'`.
- Without `IntersectionObserver`, `nearIds` is every id (useful for SSR/tests).

- [ ] **Step 1: Write the failing hook test**

```tsx
// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNearViewport } from './useNearViewport';

class FakeObserver {
  static instances: FakeObserver[] = [];
  readonly rootMargin: string;
  readonly elements = new Set<Element>();
  constructor(private readonly callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.rootMargin = options?.rootMargin ?? '';
    FakeObserver.instances.push(this);
  }
  observe(element: Element): void { this.elements.add(element); }
  unobserve(element: Element): void { this.elements.delete(element); }
  disconnect(): void { this.elements.clear(); }
  takeRecords(): IntersectionObserverEntry[] { return []; }
  emit(entries: Array<{target: Element; intersecting: boolean}>): void {
    this.callback(
      entries.map((entry) => ({
        target: entry.target,
        isIntersecting: entry.intersecting,
        boundingClientRect: {} as DOMRectReadOnly,
      })) as IntersectionObserverEntry[],
      this as unknown as IntersectionObserver,
    );
  }
}

beforeEach(() => { FakeObserver.instances = []; vi.stubGlobal('IntersectionObserver', FakeObserver); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('useNearViewport', () => {
  it('tracks only sections inside the margin', () => {
    const { result } = renderHook(() => useNearViewport(['a', 'b']));
    const observer = FakeObserver.instances[0]!;
    expect(observer.rootMargin).toBe('100% 0px');

    const a = document.createElement('section');
    a.dataset.nodeId = 'a';
    const b = document.createElement('section');
    b.dataset.nodeId = 'b';
    act(() => {
      result.current.register('a')(a);
      result.current.register('b')(b);
      observer.emit([{ target: a, intersecting: true }, { target: b, intersecting: false }]);
    });

    expect([...result.current.nearIds]).toEqual(['a']);
  });

  it('treats every id as near without IntersectionObserver', () => {
    vi.unstubAllGlobals();
    const { result } = renderHook(() => useNearViewport(['a', 'b']));
    expect([...result.current.nearIds].sort()).toEqual(['a', 'b']);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @flowdoc/app-web -- src/hooks/useNearViewport.test.tsx`

Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the hook**

```ts
import { useCallback, useEffect, useRef, useState } from 'react';

export function useNearViewport(
  nodeIds: string[],
  options: {rootMargin?: string} = {},
): {nearIds: ReadonlySet<string>; register(nodeId: string): (element: HTMLElement | null) => void} {
  const rootMargin = options.rootMargin ?? '100% 0px';
  const [nearIds, setNearIds] = useState<ReadonlySet<string>>(
    () => (typeof IntersectionObserver === 'undefined' ? new Set(nodeIds) : new Set()),
  );
  const elementsRef = useRef(new Map<string, HTMLElement>());
  const observerRef = useRef<IntersectionObserver | null>(null);
  const idsKey = nodeIds.join('|');

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') {
      setNearIds(new Set(nodeIds));
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      setNearIds((current) => {
        const next = new Set(current);
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.nodeId;
          if (id === undefined) continue;
          if (entry.isIntersecting) next.add(id);
          else next.delete(id);
        }
        return next;
      });
    }, {rootMargin, threshold: 0});
    observerRef.current = observer;
    for (const element of elementsRef.current.values()) observer.observe(element);
    return () => {
      observer.disconnect();
      observerRef.current = null;
    };
  }, [idsKey, rootMargin]);

  useEffect(() => {
    const allowed = new Set(nodeIds);
    setNearIds((current) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of current) {
        if (allowed.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : current;
    });
  }, [idsKey]);

  const register = useCallback((nodeId: string) => (element: HTMLElement | null): void => {
    const previous = elementsRef.current.get(nodeId);
    if (previous !== undefined && previous !== element) {
      observerRef.current?.unobserve(previous);
    }
    if (element === null) {
      elementsRef.current.delete(nodeId);
      return;
    }
    elementsRef.current.set(nodeId, element);
    observerRef.current?.observe(element);
  }, []);

  return {nearIds, register};
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npm test -w @flowdoc/app-web -- src/hooks/useNearViewport.test.tsx`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/flowdoc-app/web/src/hooks/useNearViewport.ts \
  apps/flowdoc-app/web/src/hooks/useNearViewport.test.tsx
git commit -m "feat(app): track sections near the viewport"
```

---

### Task 6: Lazy live editors and the focus model

**Files:**
- Modify: `apps/flowdoc-app/web/src/pages/TreePage.tsx`
- Test: `apps/flowdoc-app/web/src/pages/TreePage.test.tsx`
- Modify: `apps/flowdoc-app/web/src/components/SectionPreview.tsx`
- Test: `apps/flowdoc-app/web/src/components/SectionPreview.test.tsx`

**Interfaces:**
- `TreePage` state `focusedId` replaces `activeId`’s editor-switching role. It still drives `.is-active`, the outline selection, and `HistoryPanel`.
- `liveIds = nearIds ∪ {focusedId}` filtered to `node.contentDocumentId !== null && (node.capabilities.edit || node.capabilities.comment)`.
- `SectionPreview` props reduce to `{contentDocumentId: string; revision?: number}`. It no longer takes `active`, `canActivate`, or `onActivate`.
- The `Edit` and `Done` buttons are removed. A `Read-only` indicator appears when `!canEdit`; a `Locked` indicator appears when the section has any locked block.

- [ ] **Step 1: Update the TreePage test fake observer**

The page now creates two observers: the scroll-spy (`rootMargin: '-96px 0px -55% 0px'`) and the near-viewport hook (`rootMargin: '100% 0px'`). Update `FakeIntersectionObserver`:

```ts
class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly rootMargin: string;
  readonly elements = new Set<Element>();
  private readonly callback: (entries: IntersectionObserverEntry[], observer: IntersectionObserver) => void;

  constructor(callback: ..., options?: IntersectionObserverInit) {
    this.callback = callback;
    this.rootMargin = options?.rootMargin ?? '';
    FakeIntersectionObserver.instances.push(this);
  }

  observe(element: Element): void {
    this.elements.add(element);
    if (this.rootMargin === '100% 0px') {
      queueMicrotask(() => {
        this.emit([{target: element, top: 0, intersecting: true}]);
      });
    }
  }
  // ...existing emit
}

function observerFor(rootMargin: string): FakeIntersectionObserver {
  const observer = FakeIntersectionObserver.instances.find((entry) => entry.rootMargin === rootMargin);
  if (observer === undefined) throw new Error(`missing observer ${rootMargin}`);
  return observer;
}
```

Replace existing `FakeIntersectionObserver.instances.at(-1)` spy uses with `observerFor('-96px 0px -55% 0px')`.

- [ ] **Step 2: Update/add TreePage tests for lazy live editors**

Replace the old “exactly one editor” expectations with:

```tsx
it('mounts a live editor for every editable section near the viewport', async () => {
  renderTree();
  await screen.findByRole('button', { name: 'Select Intro' });

  await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));
  expect(screen.queryByTestId('section-preview')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
});

it('releases a far section to a preview and remounts it when it returns', async () => {
  renderTree();
  await screen.findByRole('button', { name: 'Select Intro' });
  await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));

  const near = observerFor('100% 0px');
  const details = sectionElement(NODE_B);
  await act(async () => {
    near.emit([{target: details, top: 900, intersecting: false}]);
  });
  expect(screen.getAllByTestId('section-editor')).toHaveLength(1);
  expect(screen.getByTestId('section-preview').getAttribute('data-content')).toBe(CONTENT_B);

  await act(async () => {
    near.emit([{target: details, top: 10, intersecting: true}]);
  });
  await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));
});

it('keeps the focused section mounted when it leaves the viewport', async () => {
  renderTree();
  await screen.findByRole('button', { name: 'Select Intro' });
  fireEvent.click(screen.getByRole('button', { name: 'Select Details' }));
  await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));

  const near = observerFor('100% 0px');
  await act(async () => {
    near.emit([{target: sectionElement(NODE_B), top: 900, intersecting: false}]);
  });

  expect(screen.getByTestId('section-editor').getAttribute('data-content')).toBe(CONTENT_B);
  expect(screen.getByRole('button', { name: 'Select Details' }).getAttribute('aria-current')).toBe('true');
});
```

Update these existing tests:

- “renders every visible section continuously in tree order”: with the automatic near intersection, both sections are editors. Assert headings, 2 editors, 0 previews.
- “refetches only the preview for a changed content document”: move to Task 8 after preview ids change.
- “forwards mention and command configs”: the editor is already mounted; click focus and assert the captured props.
- “swaps only the activated section into the editor”: replace with “focus does not unmount other live editors”. Click `Select Intro`, assert A and B editors; click `Select Details`, assert both editors remain; assert only `.is-active` and outline selection move.
- “scrolls a clicked outline row into view and activates it”: assert `scrollIntoView`, `.is-active`, and `aria-current`; no need to wait for an editor to appear.
- “scroll-spy highlights the visible section without switching the editor”: keep both editors; emit spy entries; assert no unmount.
- “passes comment and edit capabilities independently”: both near sections mount editors; A has `readOnly: true`, B has `readOnly: false`.
- “keeps a section with neither edit nor comment as a static preview”: still passes; assert no `Edit` button and the preview is inert.
- “does not mount an editor for the FlowDoc container row”: still passes.
- “remounts the section editor when a structural mutation bumps the tree version”: both live editors remount; assert A’s mount count increments.

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/pages/TreePage.test.tsx`

Expected: FAIL because the page still mounts exactly one active editor and still renders `Edit`/`Done`.

- [ ] **Step 4: Implement the near-viewport live set**

In `TreePage`:

```tsx
const [focusedId, setFocusedId] = useState<string | null>(null);
const near = useNearViewport(sectionIds);
```

Each section ref must register with both the scroll-spy and the near-viewport observer:

```tsx
const registrars = useRef(new Map<string, (element: HTMLElement | null) => void>());
function sectionRef(nodeId: string): (element: HTMLElement | null) => void {
  let registrar = registrars.current.get(nodeId);
  if (registrar === undefined) {
    const spyRegistrar = spy.register(nodeId);
    const nearRegistrar = near.register(nodeId);
    registrar = (element) => {
      spyRegistrar(element);
      nearRegistrar(element);
    };
    registrars.current.set(nodeId, registrar);
  }
  return registrar;
}
```

Rename `activeId`/`setActiveId` uses to `focusedId`/`setFocusedId`. Rename `activeNode` to `focusedNode`. Replace `activationAllowed` with:

```ts
function liveEligible(node: TreeNode): boolean {
  if (node.contentDocumentId === null) return false;
  return node.capabilities?.edit === true || node.capabilities?.comment === true;
}
```

Build the live set:

```tsx
const liveNodeIds = useMemo(() => {
  const live = new Set(near.nearIds);
  if (focusedId !== null) live.add(focusedId);
  return live;
}, [focusedId, near.nearIds]);
```

In the section map:

```tsx
const isLive =
  liveNodeIds.has(node.id) && liveEligible(node);
```

Render:

```tsx
{node.contentDocumentId === null ? (
  <p className="muted flowdoc-hosted">This section's content is hosted outside the document editor.</p>
) : isLive && config !== null ? (
  <SectionEditor
    key={`${node.contentDocumentId}:${snapshot.treeVersion}:${contentRevisions[node.contentDocumentId] ?? 0}`}
    documentId={snapshot.documentId}
    contentDocumentId={node.contentDocumentId}
    readOnly={!canEdit}
    canComment={canComment}
    mentions={mentions.config}
    commands={commands.config}
    collabUrl={config.collabUrl}
    collaborationSocket={socket ?? undefined}
    accessToken={treeToken ?? undefined}
    refreshAccessToken={refreshTreeToken}
  />
) : isLive ? (
  <div className="loading-panel" aria-busy="true">Preparing the section editor…</div>
) : (
  <SectionPreview
    key={`${node.contentDocumentId}:${snapshot.treeVersion}`}
    contentDocumentId={node.contentDocumentId}
    revision={contentRevisions[node.contentDocumentId] ?? 0}
  />
)}
```

The `isLive && config === null` branch is required: passing `collabUrl={undefined}` would put `SectionEditor` into its self-contained mode and mint a private per-section token/socket. When the config is not ready, show the loading panel instead.

The section wrapper keeps `className={... isActive ? ' is-active' ...}` driven by `focusedId`, and adds an `onClick` only when `isLive`:

```tsx
onClick={isLive ? () => setFocusedId(node.id) : undefined}
```

The header loses the `Edit`/`Done` buttons and instead shows:

```tsx
{!canEdit ? <span className="flowdoc-section-readonly">Read-only</span> : null}
{hasLockedBlocks ? <span className="flowdoc-section-readonly">Locked</span> : null}
```

`hasLockedBlocks` comes from the same review projection used in Task 7; in this task, use `review?.blocks.some((block) => block.locked) === true`.

`activateNode` becomes:

```ts
const focusNode = useCallback((nodeId: string, scroll: boolean): void => {
  const node = snapshot?.nodes.find((entry) => entry.id === nodeId);
  if (node === undefined) return;
  setVisibleId(nodeId);
  setFocusedId(nodeId);
  setSectionsOpen(false);
  if (scroll) {
    suppressSpyUntil.current = Date.now() + 800;
    scrollToSection(nodeId);
  }
}, [snapshot]);
```

Update the outline callback to `focusNode`.

- [ ] **Step 5: Simplify SectionPreview props**

Remove `active`, `canActivate`, and `onActivate` from `SectionPreviewProps` and the click handler. Keep the lazy fetch effect keyed on `contentDocumentId`, `retry`, and `revision`; in this task it still fetches once and keeps its current visibility behavior. Task 8 adds re-entry refetching.

Update `SectionPreview.test.tsx` to remove those props and delete the “activates on click only when allowed” test.

- [ ] **Step 6: Run the tests to verify they pass**

Run:

```bash
npm test -w @flowdoc/app-web -- src/pages/TreePage.test.tsx src/components/SectionPreview.test.tsx
npm run typecheck -w @flowdoc/app-web
```

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add apps/flowdoc-app/web/src/pages/TreePage.tsx \
  apps/flowdoc-app/web/src/pages/TreePage.test.tsx \
  apps/flowdoc-app/web/src/components/SectionPreview.tsx \
  apps/flowdoc-app/web/src/components/SectionPreview.test.tsx
git commit -m "feat(app): mount live editors near the viewport"
```

---

### Task 7: Per-block lock policies

**Files:**
- Modify: `apps/flowdoc-app/web/src/pages/TreePage.tsx`
- Test: `apps/flowdoc-app/web/src/pages/TreePage.test.tsx`
- Modify: `apps/flowdoc-app/web/src/components/SectionEditor.tsx` (forward `blocks`/`sections`)
- Test: `apps/flowdoc-app/web/src/components/SectionEditor.test.tsx`
- Modify: `packages/react/src/types.ts` (comment only)

**Interfaces:**
- `TreePage` builds `blockPoliciesByNode: Map<string, BlockPolicyMap>` from `requirements.sections[].blocks[]`.
- Each `BlockPolicy` is `{blockId, label, instructions: null, locked}`. `label` uses the localized projection label with `blockKey` as fallback.
- The live editor receives `blocks={blockPoliciesByNode.get(node.id)}` while `readOnly` remains `!capabilities.edit`.

- [ ] **Step 1: Write the failing block-policy test**

In `TreePage.test.tsx`, extend `sectionRequirement` or add a test:

```tsx
it('passes per-block lock state to a writable live editor', async () => {
  getTreeRequirementsMock.mockResolvedValue({
    ...emptyRequirements,
    sections: [
      sectionRequirement(NODE_A, {
        blocks: [
          {
            blockId: 'block-locked',
            blockKey: 'summary',
            label: {en: 'Summary'},
            blockType: 'paragraph',
            required: true,
            present: true,
            readonly: false,
            locked: true,
            canUnlock: false,
            digest: 'd1',
            checks: [],
          },
          {
            blockId: 'block-open',
            blockKey: 'details',
            label: {en: 'Details'},
            blockType: 'paragraph',
            required: false,
            present: true,
            readonly: false,
            locked: false,
            canUnlock: false,
            digest: 'd2',
            checks: [],
          },
        ],
      }),
    ],
  });
  renderTree();
  await screen.findByRole('button', { name: 'Select Intro' });
  await waitFor(() => expect(editorCapture.props.at(-1)?.contentDocumentId).toBe(CONTENT_A));

  expect(editorCapture.props.at(-1)).toMatchObject({
    readOnly: false,
    blocks: {
      'block-locked': {blockId: 'block-locked', label: 'Summary', instructions: null, locked: true},
      'block-open': {blockId: 'block-open', label: 'Details', instructions: null, locked: false},
    },
  });
  expect(within(sectionElement(NODE_A)).getByText('Locked')).toBeTruthy();
});
```

The current `editorCapture.props` type in `TreePage.test.tsx` does not include `blocks`; add `blocks?: unknown` to the captured prop type. Also add `collaborationSocket?: unknown`, `accessToken?: string`, `collabUrl?: string`.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @flowdoc/app-web -- src/pages/TreePage.test.tsx -t 'per-block lock'`

Expected: FAIL because `TreePage` does not pass `blocks`.

- [ ] **Step 3: Implement the block map**

In `TreePage`:

```tsx
const blockPoliciesByNode = useMemo(() => {
  const byNode = new Map<string, BlockPolicyMap>();
  for (const section of requirements?.sections ?? []) {
    const blocks: BlockPolicyMap = {};
    for (const block of section.blocks) {
      blocks[block.blockId] = {
        blockId: block.blockId,
        label: optionLabel(block.label, block.blockKey),
        instructions: null,
        locked: block.locked,
      };
    }
    byNode.set(section.nodeId, blocks);
  }
  return byNode;
}, [requirements]);
```

Import `type BlockPolicyMap` from `flowdoc`. Use `blockPoliciesByNode.get(node.id)` in the `SectionEditor` props. Compute `hasLockedBlocks = (blockPoliciesByNode.get(node.id) ?? {})` and `Object.values(...).some((block) => block.locked)` for the header indicator.

Update the `packages/react/src/types.ts` comment for `blocks` from “Only meaningful with `sections`” to “Applies to sectioned documents and flat section-content documents; the plugin refuses mutation in any locked block.”

- [ ] **Step 4: Run the tests to verify they pass**

Run:

```bash
npm test -w @flowdoc/app-web -- src/pages/TreePage.test.tsx src/components/SectionEditor.test.tsx
npm run typecheck -w @flowdoc/app-web
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/flowdoc-app/web/src/pages/TreePage.tsx \
  apps/flowdoc-app/web/src/pages/TreePage.test.tsx \
  apps/flowdoc-app/web/src/components/SectionEditor.tsx \
  apps/flowdoc-app/web/src/components/SectionEditor.test.tsx \
  packages/react/src/types.ts
git commit -m "feat(app): allow editing unlocked blocks in a locked section"
```

---

### Task 8: Bounded preview events, per-section revisions, and preview re-entry

**Files:**
- Modify: `apps/flowdoc-app/web/src/pages/TreePage.tsx`
- Test: `apps/flowdoc-app/web/src/pages/TreePage.test.tsx`
- Modify: `apps/flowdoc-app/web/src/components/SectionPreview.tsx`
- Test: `apps/flowdoc-app/web/src/components/SectionPreview.test.tsx`
- Modify: `apps/flowdoc-app/web/src/hooks/useContentEvents.ts`
- Test: `apps/flowdoc-app/web/src/hooks/useContentEvents.test.tsx`

**Interfaces:**
- `previewDocumentIds` is the deduped content ids of sections that are **not** live and are in `nearIds`.
- `useContentEvents(previewDocumentIds, bumpContentRevision, resyncPreviewRevisions)`.
- `resyncPreviewRevisions` bumps only the ids in `previewDocumentIds`.
- Editor keys use `contentRevisions[contentDocumentId] ?? 0`; the page-level `contentRevision` counter is removed.
- History restore calls `bumpContentRevision(focusedNode.contentDocumentId)`.
- `SectionPreview` keeps observing intersection and refetches when it re-enters the viewport, keeping the last good content visible during the refetch.
- `useContentEvents` debounces document-list changes by 400 ms before reconnecting.

- [ ] **Step 1: Write the failing preview-event and re-entry tests**

In `TreePage.test.tsx`, add a test where one near section is a preview because it has neither edit nor comment:

```tsx
it('subscribes only to near previews and bumps only the changed preview', async () => {
  getTreeMock.mockResolvedValue({
    ...snapshot,
    nodes: snapshot.nodes.map((entry) =>
      entry.id === NODE_B
        ? {...entry, capabilities: {...entry.capabilities!, edit: false, comment: false}}
        : entry,
    ),
  });
  renderTree();
  await screen.findByRole('button', { name: 'Select Intro' });

  await waitFor(() => expect(contentEventsCapture.ids).toEqual([CONTENT_B]));
  const preview = () => screen.getByTestId('section-preview');
  expect(preview().getAttribute('data-revision')).toBe('0');

  await act(async () => {
    contentEventsCapture.onChanged?.(CONTENT_B);
  });
  expect(preview().getAttribute('data-revision')).toBe('1');

  // A is live, so it never receives a preview event and never remounts.
  expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(1);
});
```

Add a test that a section leaving the near set leaves the subscription:

```tsx
it('drops a far preview from the content-event subscription', async () => {
  renderTree();
  await screen.findByRole('button', { name: 'Select Intro' });
  await waitFor(() => expect(contentEventsCapture.ids).toEqual([])); // both are live

  // Make B a preview, then move it far away.
  getTreeMock.mockResolvedValue({
    ...snapshot,
    nodes: snapshot.nodes.map((entry) =>
      entry.id === NODE_B
        ? {...entry, capabilities: {...entry.capabilities!, edit: false, comment: false}}
        : entry,
    ),
  });
  await act(async () => {
    eventsCapture.onEvent?.({type: 'tree.changed'});
  });
  await waitFor(() => expect(contentEventsCapture.ids).toEqual([CONTENT_B]));

  await act(async () => {
    observerFor('100% 0px').emit([{target: sectionElement(NODE_B), top: 900, intersecting: false}]);
  });
  await waitFor(() => expect(contentEventsCapture.ids).toEqual([]));
});
```

In `SectionPreview.test.tsx`, add a re-entry test:

```tsx
it('refetches when the section re-enters the viewport', async () => {
  // Move the existing FakeIntersectionObserver helper to module scope first.
  loadMock.mockResolvedValueOnce('First').mockResolvedValueOnce('Second');
  render(<SectionPreview contentDocumentId="content-1" />);
  const observer = FakeIntersectionObserver.instances[0]!;

  await act(async () => observer.emit(true));
  expect(await screen.findByText('First')).toBeTruthy();

  await act(async () => observer.emit(false));
  await act(async () => observer.emit(true));
  expect(await screen.findByText('Second')).toBeTruthy();
  expect(loadMock).toHaveBeenCalledTimes(2);
});
```

In `useContentEvents.test.tsx`, add:

```tsx
it('debounces document-list changes instead of reconnecting per id', () => {
  vi.useFakeTimers();
  try {
    const { rerender } = render(<Harness ids={['a']} onChanged={vi.fn()} />);
    expect(FakeEventSource.instances).toHaveLength(1);

    rerender(<Harness ids={['a', 'b']} onChanged={vi.fn()} />);
    act(() => vi.advanceTimersByTime(399));
    expect(FakeEventSource.instances).toHaveLength(1);

    act(() => vi.advanceTimersByTime(1));
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1]!.url).toContain('documents=a%2Cb');
  } finally {
    vi.useRealTimers();
  }
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run:

```bash
npm test -w @flowdoc/app-web -- src/pages/TreePage.test.tsx src/components/SectionPreview.test.tsx src/hooks/useContentEvents.test.tsx
```

Expected: FAIL because the page subscribes to every content document, previews do not refetch on re-entry, and the hook reconnects immediately on id changes.

- [ ] **Step 3: Implement bounded preview ids and per-section revisions**

In `TreePage`, delete the `contentRevision` state. Keep `contentRevisions`.

Compute the preview ids:

```tsx
const previewDocumentIds = useMemo(() => {
  const ids = new Set<string>();
  for (const {node} of sectionOrdered) {
    if (node.contentDocumentId === null) continue;
    if (liveNodeIds.has(node.id) && liveEligible(node)) continue;
    if (!near.nearIds.has(node.id)) continue;
    ids.add(node.contentDocumentId);
  }
  return [...ids];
}, [liveNodeIds, near.nearIds, sectionOrdered]);
```

Use:

```tsx
const bumpContentRevision = useCallback((documentId: string): void => {
  setContentRevisions((current) => ({
    ...current,
    [documentId]: (current[documentId] ?? 0) + 1,
  }));
}, []);

const resyncPreviewRevisions = useCallback((): void => {
  setContentRevisions((current) => {
    const next = {...current};
    for (const documentId of previewDocumentIds) {
      next[documentId] = (next[documentId] ?? 0) + 1;
    }
    return next;
  });
}, [previewDocumentIds]);

useContentEvents(previewDocumentIds, bumpContentRevision, resyncPreviewRevisions);
```

For history restore:

```tsx
onContentRestored={async () => {
  if (focusedNode?.contentDocumentId !== null && focusedNode?.contentDocumentId !== undefined) {
    bumpContentRevision(focusedNode.contentDocumentId);
  }
  await refreshAll();
}}
```

Remove the old `setContentRevision` call and the global counter from the editor key.

- [ ] **Step 4: Implement preview re-entry and the SSE debounce**

`SectionPreview.tsx`: the observer must watch a root element that is always rendered, not the one-off loading placeholder. Add `const rootRef = useRef<HTMLDivElement | null>(null);` and put `ref={rootRef}` on the outer `.section-preview` element in every return branch (loading, error, empty, ready). Keep the observer connected instead of disconnecting after the first intersection:

```tsx
const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
const hasRendered = useRef(false);

useEffect(() => {
  if (typeof IntersectionObserver === 'undefined') return undefined;
  const element = rootRef.current;
  if (element === null) return undefined;
  const observer = new IntersectionObserver((entries) => {
    const entry = entries[0];
    if (entry !== undefined) setNear(entry.isIntersecting);
  }, {rootMargin: '600px 0px'});
  observer.observe(element);
  return () => observer.disconnect();
}, []);

useEffect(() => {
  if (!near) return undefined;
  const keepContent = renderedDocumentId.current === contentDocumentId && hasRendered.current;
  // ...existing fetch, keepContent, revision behavior
}, [contentDocumentId, near, retry, revision]);
```

When `!near && !hasRendered.current`, return the loading placeholder (still with `ref={rootRef}`). When `!near && hasRendered.current`, render the last good HTML/error. Because every branch returns the same root `<div>` position, React keeps the same DOM node and the observer target stays valid across the swap. This makes an off-screen preview cheap while preserving content on re-entry.

`useContentEvents.ts`: add a `stableIdsKey` state and a 400 ms timer:

```ts
const [stableIdsKey, setStableIdsKey] = useState(idsKey);
useEffect(() => {
  if (idsKey === stableIdsKey) return undefined;
  const timer = window.setTimeout(() => setStableIdsKey(idsKey), 400);
  return () => window.clearTimeout(timer);
}, [idsKey, stableIdsKey]);
```

Use `stableIdsKey` in the EventSource effect and its `documents` array. Keep the initial connection immediate (the initial state equals the first key).

- [ ] **Step 5: Run the tests to verify they pass**

Run:

```bash
npm test -w @flowdoc/app-web -- src/pages/TreePage.test.tsx src/components/SectionPreview.test.tsx src/hooks/useContentEvents.test.tsx
npm run typecheck -w @flowdoc/app-web
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/flowdoc-app/web/src/pages/TreePage.tsx \
  apps/flowdoc-app/web/src/pages/TreePage.test.tsx \
  apps/flowdoc-app/web/src/components/SectionPreview.tsx \
  apps/flowdoc-app/web/src/components/SectionPreview.test.tsx \
  apps/flowdoc-app/web/src/hooks/useContentEvents.ts \
  apps/flowdoc-app/web/src/hooks/useContentEvents.test.tsx
git commit -m "feat(app): bound preview events and refresh previews on re-entry"
```

---

### Task 9: Browser proof for one socket and full edit mode

**Files:**
- Modify: `scripts/app-tree-e2e.mjs`

**Interfaces:**
- Consumes the app at `http://localhost:5173` and the collab URL from `/bff/config`.
- Produces one Playwright proof that:
  - counts collaboration WebSockets (excluding Vite HMR) and asserts exactly one per tab;
  - asserts at least two near sections hold live editors;
  - asserts a far section is a preview and becomes an editor when scrolled into view;
  - asserts a second user sees a visible live edit (not only a preview refresh);
  - keeps the existing authoring, comments, history, review, restore, members, mention, and command checks passing.

- [ ] **Step 1: Add socket tracking and scoped editor helpers**

At the top of `runTreeProof`, fetch the collab URL:

```js
const configResponse = await fetch(`${appUrl}/bff/config`);
const {collabUrl} = await configResponse.json();
```

When creating `page1`/`viewerPage`, track sockets per tab and count only the open ones (a navigation closes the previous tab’s socket):

```js
const collabSockets = [];
const viewerCollabSockets = [];
const trackCollabSockets = (page, sockets) => {
  page.on('websocket', (socket) => {
    if (socket.url().startsWith(collabUrl)) sockets.push(socket);
  });
};
const openSockets = (sockets) => sockets.filter((socket) => !socket.isClosed());
trackCollabSockets(page1, collabSockets);
// after creating viewerPage:
trackCollabSockets(viewerPage, viewerCollabSockets);
```

Add helpers:

```js
function sectionFor(page, label) {
  return page.locator('.flowdoc-section').filter({hasText: new RegExp(label)}).first();
}

async function typeIntoSection(page, section, text) {
  const editor = section.locator('.section-editor [contenteditable="true"]').first();
  await editor.waitFor({state: 'visible', timeout: 30_000});
  await page.waitForTimeout(1_000);
  await editor.click();
  await page.keyboard.type(text);
  await section.locator('.section-editor', {hasText: text}).first().waitFor({state: 'visible', timeout: 10_000});
  await page.waitForTimeout(1_700);
}

async function selectAllInSection(page, section) {
  const editor = section.locator('.section-editor [contenteditable="true"]').first();
  await editor.waitFor({state: 'visible', timeout: 30_000});
  await editor.click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
}
```

Replace the old `typeIntoSelectedSection`/`selectAllInEditor` call sites with the scoped helpers so a page with several live editors types into the intended section.

- [ ] **Step 2: Update the blank-tree edit and second-viewer proof**

After the nested section is focused/loaded, assert:

```js
assert.equal(await page1.locator('.section-editor').count(), 2,
  'Both near editable sections should be live');
assert.equal(openSockets(collabSockets).length, 1,
  'The page should open exactly one collaboration WebSocket');
assert.equal(openSockets(viewerCollabSockets).length, 1,
  'The second viewer should also open exactly one collaboration WebSocket');
```

Replace the second-viewer preview assertion with a live-editor assertion:

```js
await step('waiting for the second viewer live editor', () =>
  sectionFor(viewerPage, 'Nested section')
    .locator('.section-editor')
    .waitFor({state: 'visible', timeout: 30_000}),
);
await step('editing the section while the second viewer has it live', () =>
  typeIntoSection(page1, sectionFor(page1, 'Nested section'), previewMarker),
);
await step('waiting for the second viewer live edit', () =>
  sectionFor(viewerPage, 'Nested section')
    .locator('.section-editor', {hasText: previewMarker})
    .waitFor({state: 'visible', timeout: 30_000}),
);
```

Keep the existing preview-refresh mechanism covered by the unit tests (Task 8); the browser proof now asserts the live editor path for a writable second user.

- [ ] **Step 3: Update the structured-tree full-edit assertions**

Replace the “exactly one section may hold the live editor” assertion with:

```js
assert.ok(
  (await page1.locator('.flowdoc-section .section-editor').count()) >= 2,
  'Every editable section near the viewport should be live',
);
assert.equal(openSockets(collabSockets).length, 1, 'The page should still have exactly one collaboration WebSocket');
```

Replace “Inactive sections must stay previews” with a release assertion. Make the document taller than the one-viewport margin first (use a `900×600` browser viewport and type a long paragraph into the first section if the template sections fit on one screen):

```js
await page1.locator('.flowdoc-section').last().scrollIntoViewIfNeeded();
await page1.waitForTimeout(800);
assert.ok(
  (await page1.locator('.flowdoc-section .section-preview').count()) >= 1,
  'Far sections should release to previews',
);
assert.ok(
  (await page1.locator('.flowdoc-section .section-editor').count())
    < (await page1.locator('.flowdoc-section').count()),
  'The page must not keep every section live',
);
```

Then scroll the first section back into view and assert it becomes an editor again:

```js
await page1.locator('.flowdoc-section').first().scrollIntoViewIfNeeded();
await page1.locator('.flowdoc-section').first().locator('.section-editor')
  .waitFor({state: 'visible', timeout: 30_000});
```

Remove the old “scroll-spy must not change the active section” assertion; replace it with “scroll-spy must not unmount the focused editor”:

```js
const focused = page1.locator('.flowdoc-section.is-active');
const before = (await focused.locator('.flowdoc-section-heading').innerText()).trim();
await page1.locator('.flowdoc-section').last().scrollIntoViewIfNeeded();
await page1.waitForTimeout(600);
assert.equal(
  (await page1.locator('.flowdoc-section.is-active .flowdoc-section-heading').innerText()).trim(),
  before,
  'Scroll-spy must not move focus',
);
assert.equal(
  await page1.locator('.flowdoc-section.is-active .section-editor').count(),
  1,
  'The focused section must stay mounted',
);
```

- [ ] **Step 4: Update all remaining editor interactions to be scoped**

Replace every `typeIntoSelectedSection(page1, text)` and `selectAllInEditor(page1)` call with the section-scoped helper for the section the test just selected:

- nested section edits → `typeIntoSection(page1, sectionFor(page1, 'Nested section'), marker)`;
- root comments → `selectAllInSection(page1, sectionFor(page1, 'Root section'))`;
- Overview summary → `typeIntoSection(page1, sectionFor(page1, 'Overview'), summary)`;
- Tree root summary → `typeIntoSection(page1, sectionFor(page1, 'Tree'), rootSummary)`;
- Details edits → the Details section locator.

The old helpers may be deleted after the last call site is converted.

- [ ] **Step 5: Run the browser proof**

Run: `APP_ISOLATED=1 node scripts/app-tree-e2e.mjs`

Expected: every `tree proof:` line appears, including the new one-socket and full-edit assertions; the process exits 0.

- [ ] **Step 6: Commit**

```bash
git add scripts/app-tree-e2e.mjs
git commit -m "test(app): prove one-socket full-document edit mode"
```

---

### Task 10: Full verification

**Files:**
- No source changes expected.

- [ ] **Step 1: Run the package tests**

```bash
npm run build -w flowdoc
npm test -w flowdoc
npm test -w @lexical-collab/server
npm test -w @flowdoc/app-web
```

Expected: all pass.

- [ ] **Step 2: Run typecheck and build**

```bash
npm run typecheck
npm run build
```

Expected: exit 0.

- [ ] **Step 3: Run the Go BFF tests**

```bash
cd apps/flowdoc-app && go test ./...
```

Expected: all pass.

- [ ] **Step 4: Run the browser proof**

```bash
APP_ISOLATED=1 node scripts/app-tree-e2e.mjs
```

Expected: exit 0 with every `tree proof:` line.

- [ ] **Step 5: Commit only if verification required a fix**

If any command above needed a code change, commit it with a message naming the failure, then rerun the full set. Do not commit generated build output.

---

## Self-Review

- **Spec coverage:** tree-scoped token (Task 1), one page socket (Tasks 3–4), lazy live editors (Tasks 5–6), focus/history (Task 6), per-block locks (Task 7), preview stream and per-section revisions (Task 8), server fencing and expiry (Task 2), browser proof (Task 9), full verification (Task 10).
- **Type consistency:** `assertUpdateAllowed(connectionId, documentId, now?)` and `releaseConnection(connectionId, documentId?)` are defined in Task 2 and used consistently in `collab.ts`; `BlockPolicyMap` and `SectionPolicyMap` are imported from `flowdoc` in Tasks 4 and 7; `previewDocumentIds` and `contentRevisions` use content-document ids throughout Task 8.
- **Review Focus tests:** many-sections is Task 6 (near/far) and Task 9 (browser); partial locks is Task 7; read-only/comment-only is Task 4 and Task 6; multiplexed expiry is Task 2; large-document preview stream is Task 8 and Task 9.
- **Proportion:** implementation bodies are limited to signatures, key branches, and test assertions; the plan leaves ordinary React/Go body writing to the implementer.

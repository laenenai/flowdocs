import type {
  DocumentRole,
  ProjectedTreeNode,
  TreeDiff,
  TreeHistoryPage,
} from './api';

export type OutlineRow<Node = ProjectedTreeNode> = {node: Node; depth: number};

/** Section content is writable only for roles granted the write capability. */
export function canEditContent(role: DocumentRole): boolean {
  return role === 'editor' || role === 'owner';
}

/** Appends an older history page while retaining one entry per tree version. */
export function appendHistoryPage(
  current: TreeHistoryPage,
  page: TreeHistoryPage,
): TreeHistoryPage {
  const versions = [...current.versions];
  const seen = new Set(versions.map((version) => version.treeVersion));
  for (const version of page.versions) {
    if (!seen.has(version.treeVersion)) {
      seen.add(version.treeVersion);
      versions.push(version);
    }
  }
  return {versions, nextBeforeVersion: page.nextBeforeVersion};
}

/** Returns the visible tree in reading order, with ordered siblings and depth. */
export function outlineRows<Node extends Pick<ProjectedTreeNode, 'id' | 'parentId' | 'position'>>(
  nodes: Node[],
): OutlineRow<Node>[] {
  // Scoped recipient rows intentionally carry no graph coordinates. They are
  // independent bound rows, never synthetic roots or imaginary siblings.
  if (nodes.length > 0 && nodes.every((node) => node.parentId === undefined)) {
    return nodes.map((node) => ({node, depth: 0}));
  }
  const byParent = new Map<string | null, Node[]>();
  for (const node of nodes) {
    if (node.parentId === undefined) continue;
    const siblings = byParent.get(node.parentId) ?? [];
    siblings.push(node);
    byParent.set(node.parentId, siblings);
  }
  for (const siblings of byParent.values()) {
    siblings.sort((left, right) => (left.position ?? 0) - (right.position ?? 0));
  }

  const rows: OutlineRow<Node>[] = [];
  const visit = (parentId: string | null, depth: number): void => {
    for (const node of byParent.get(parentId) ?? []) {
      rows.push({node, depth});
      visit(node.id, depth + 1);
    }
  };
  visit(null, 0);
  return rows;
}

/** Stable DOM id for a section anchor, shared by outline links and sections. */
export function sectionAnchorId(nodeId: string): string {
  return `section-${nodeId}`;
}

/** Keeps live-document tokens and identifies only newly visible documents. */
export function planContentTokens(
  nodes: ProjectedTreeNode[],
  current: Record<string, string>,
): {tokens: Record<string, string>; missingContentDocumentIds: string[]} {
  const visible = new Set(
    nodes
      .map((node) => node.contentDocumentId)
      .filter((documentId): documentId is string => documentId !== null),
  );
  const tokens = Object.fromEntries(
    Object.entries(current).filter(([documentId]) => visible.has(documentId)),
  );
  const missingContentDocumentIds = [
    ...new Set(
      nodes
        .map((node) => node.contentDocumentId)
        .filter((documentId): documentId is string => documentId !== null)
        .filter((documentId) => current[documentId] === undefined),
    ),
  ];
  return {tokens, missingContentDocumentIds};
}

export function isTreeVersionRestoreAvailable(
  version: {contentStatus?: 'erased'; activityStatus?: 'expired'},
): boolean {
  return version.contentStatus !== 'erased' && version.activityStatus !== 'expired';
}

export function versionMarks(diff: TreeDiff): {
  added: Set<string>;
  moved: Set<string>;
  renamed: Set<string>;
  removed: Set<string>;
} {
  return {
    added: new Set(diff.added),
    moved: new Set(diff.moved),
    renamed: new Set(diff.renamed),
    removed: new Set(diff.removed),
  };
}

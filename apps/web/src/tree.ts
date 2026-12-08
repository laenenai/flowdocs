import type {
  DocumentRole,
  DocumentTreeNode,
  TreeDiff,
  TreeHistoryPage,
} from './api';

export type OutlineRow = {node: DocumentTreeNode; depth: number};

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
export function outlineRows(nodes: DocumentTreeNode[]): OutlineRow[] {
  const byParent = new Map<string | null, DocumentTreeNode[]>();
  for (const node of nodes) {
    const siblings = byParent.get(node.parentId) ?? [];
    siblings.push(node);
    byParent.set(node.parentId, siblings);
  }
  for (const siblings of byParent.values()) {
    siblings.sort((left, right) => left.position - right.position);
  }

  const rows: OutlineRow[] = [];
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
  nodes: DocumentTreeNode[],
  current: Record<string, string>,
): {tokens: Record<string, string>; missingContentDocumentIds: string[]} {
  const visible = new Set(nodes.map((node) => node.contentDocumentId));
  const tokens = Object.fromEntries(
    Object.entries(current).filter(([documentId]) => visible.has(documentId)),
  );
  const missingContentDocumentIds = [
    ...new Set(
      nodes
        .map((node) => node.contentDocumentId)
        .filter((documentId) => current[documentId] === undefined),
    ),
  ];
  return {tokens, missingContentDocumentIds};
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

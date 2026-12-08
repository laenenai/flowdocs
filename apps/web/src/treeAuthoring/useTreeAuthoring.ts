import {useCallback, useEffect, useRef, useState} from 'react';
import {
  ApiError,
  addTreeNode,
  approveMigrationGrantChange,
  moveTreeNode,
  previewMigrationGrantChange,
  removeTreeNode,
  renameTreeNode,
  type AddTreeNodeRequest,
  type AddTreeNodeResult,
  type ProjectedDocumentTreeSnapshot,
  type MigrationGrantPreview,
  type MoveTreeNodeRequest,
  type RemoveTreeNodeResult,
  type TreeTemplateRef,
} from '../api';
import {preflightTreeLabel, treeAuthoringErrorMessage} from './model';

export function useTreeAuthoring(input: {
  treeId: string;
  snapshot: ProjectedDocumentTreeSnapshot | null;
  generation?: number;
  refresh: () => Promise<void>;
  onAuthorizationExpired?: () => void;
}) {
  const {treeId, snapshot, generation = 0} = input;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [grantPreview, setGrantPreview] = useState<MigrationGrantPreview | null>(null);
  const epoch = useRef(0);
  const mounted = useRef(true);
  const refreshRef = useRef(input.refresh);
  const authorizationExpiredRef = useRef(input.onAuthorizationExpired);
  useEffect(() => {
    authorizationExpiredRef.current = input.onAuthorizationExpired;
  }, [input.onAuthorizationExpired]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    refreshRef.current = input.refresh;
  }, [input.refresh]);
  useEffect(() => {
    epoch.current += 1;
    setGrantPreview(null);
  }, [treeId, snapshot, generation]);

  const run = useCallback(async <Result,>(
    mutation: (baseVersion: number) => Promise<Result>,
  ): Promise<Result | null> => {
    const baseVersion = snapshot?.treeVersion;
    if (baseVersion === undefined) {
      setError('Structural editing is unavailable for this scoped outline.');
      return null;
    }
    const capturedEpoch = epoch.current;
    setBusy(true);
    setError(null);
    try {
      const result = await mutation(baseVersion);
      if (epoch.current !== capturedEpoch) return null;
      await refreshRef.current();
      return epoch.current === capturedEpoch ? result : null;
    } catch (cause) {
      if (epoch.current === capturedEpoch) {
        setError(treeAuthoringErrorMessage(cause));
        if (cause instanceof ApiError && cause.status === 401) {
          authorizationExpiredRef.current?.();
        }
        // Stale writes and diffs require fresh server evidence, never a retry
        // with the old version or hash.
        await refreshRef.current().catch(() => undefined);
      }
      return null;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [snapshot?.treeVersion]);

  const add = useCallback((request: AddTreeNodeRequest): Promise<AddTreeNodeResult | null> => {
    if (request.label !== undefined) {
      const preflight = preflightTreeLabel(request.label);
      if (preflight !== null) {
        setError(preflight);
        return Promise.resolve(null);
      }
    }
    return run((version) => addTreeNode(treeId, request, version));
  }, [run, treeId]);

  const rename = useCallback((nodeId: string, label: string) => {
    const preflight = preflightTreeLabel(label);
    if (preflight !== null) {
      setError(preflight);
      return Promise.resolve(null);
    }
    return run((version) => renameTreeNode(treeId, nodeId, label, version));
  }, [run, treeId]);

  const move = useCallback((request: MoveTreeNodeRequest) =>
    run((version) => moveTreeNode(treeId, request, version)), [run, treeId]);

  const remove = useCallback((nodeId: string): Promise<RemoveTreeNodeResult | null> =>
    run((version) => removeTreeNode(treeId, nodeId, version)), [run, treeId]);

  const previewGrants = useCallback(async (target: TreeTemplateRef) => {
    const capturedEpoch = epoch.current;
    setBusy(true);
    setError(null);
    try {
      const result = await previewMigrationGrantChange(treeId, {
        id: target.id,
        version: target.version,
      });
      if (epoch.current !== capturedEpoch) return null;
      setGrantPreview(result);
      return result;
    } catch (cause) {
      if (epoch.current === capturedEpoch) {
        setGrantPreview(null);
        setError(treeAuthoringErrorMessage(cause));
      }
      return null;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [treeId]);

  const approveGrants = useCallback(async (approval: {
    target: TreeTemplateRef;
    diffHash: string;
    approve: true;
  }) => run((version) => approveMigrationGrantChange(treeId, approval, version)), [run, treeId]);

  return {
    busy,
    error,
    grantPreview,
    add,
    rename,
    move,
    remove,
    previewGrants,
    approveGrants,
    clearError: useCallback(() => setError(null), []),
    clearGrantPreview: useCallback(() => setGrantPreview(null), []),
  };
}

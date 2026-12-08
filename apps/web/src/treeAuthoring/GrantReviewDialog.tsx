import {useState} from 'react';
import type {MigrationGrantPreview, TreeTemplateRef} from '../api';
import {DialogFrame} from './RemoveNodeDialog';

export function GrantReviewDialog({
  preview,
  error,
  busy = false,
  onCancel,
  onApprove,
  onPreview,
}: {
  preview: MigrationGrantPreview | null;
  error?: string | null;
  busy?: boolean;
  onCancel: () => void;
  onApprove: (input: {target: TreeTemplateRef; diffHash: string; approve: true}) => void;
  onPreview?: (target: TreeTemplateRef) => void;
}) {
  const [reviewed, setReviewed] = useState(false);
  const [targetId, setTargetId] = useState(preview?.target.id ?? 'flowdoc/default-tree');
  const [targetVersion, setTargetVersion] = useState(preview?.target.version ?? '1.0.0');
  const changed = preview?.diff.nodes.filter((node) =>
    node.gained.length > 0 || node.lost.length > 0 || node.oldVisible !== node.nextVisible,
  ) ?? [];
  return (
    <DialogFrame titleId="grant-review-title" title="Review migration grants" onCancel={onCancel} busy={busy}>
      <p className="tree-dialog-private">
        Private to authorized reviewers. This does not make the tree public: access changes
        only after affirmative approval of this exact target and permission diff.
      </p>
      {onPreview !== undefined ? (
        <form
          className="tree-grant-target"
          onSubmit={(event) => {
            event.preventDefault();
            setReviewed(false);
            onPreview({id: targetId, version: targetVersion});
          }}
        >
          <label>Exact tree template id
            <input autoFocus={preview === null} value={targetId} onChange={(event) => setTargetId(event.target.value)} required />
          </label>
          <label>Exact template version
            <input value={targetVersion} onChange={(event) => setTargetVersion(event.target.value)} pattern="\d+\.\d+\.\d+" required />
          </label>
          <button type="submit" className="button" disabled={busy}>Preview exact diff</button>
        </form>
      ) : null}
      {error ? <p className="tree-dialog-error" role="alert">{error}</p> : null}
      {preview !== null ? (
        <>
          <p className="tree-grant-target-summary">
            Target: <code>{preview.target.id}@{preview.target.version}</code><br />
            Diff: <code>{preview.diffHash}</code>
          </p>
          {changed.length === 0 ? <p>No capability gains or losses.</p> : (
            <ul className="tree-grant-diff" aria-label="Capability gains and losses">
              {changed.map((change) => (
                <li key={`${change.nodeId}\u0000${change.principal}`}>
                  <strong>{change.principal}</strong> on <code>{change.nodeId}</code>
                  {change.gained.length > 0 ? <span> gains {change.gained.join(', ')}</span> : null}
                  {change.lost.length > 0 ? <span> loses {change.lost.join(', ')}</span> : null}
                  {change.oldVisible !== change.nextVisible
                    ? <span>; visibility changes from {String(change.oldVisible)} to {String(change.nextVisible)}</span>
                    : null}
                </li>
              ))}
            </ul>
          )}
          <label className="tree-grant-affirmation">
            <input
              type="checkbox"
              checked={reviewed}
              disabled={busy || error != null}
              onChange={(event) => setReviewed(event.target.checked)}
            />
            I reviewed this exact target and every gain and loss.
          </label>
          <div className="tree-dialog-actions">
            <button type="button" className="button" autoFocus onClick={onCancel} disabled={busy}>Cancel</button>
            <button
              type="button"
              className="button button-primary"
              disabled={!reviewed || busy || error != null}
              onClick={() => onApprove({
                // The request contract is the exact template reference; the
                // preview's pin also carries a manifest hash that the approve
                // body must not echo (the server recomputes it under the lock).
                target: {id: preview.target.id, version: preview.target.version},
                diffHash: preview.diffHash,
                approve: true,
              })}
            >
              {busy ? 'Approving…' : 'Approve migration grants'}
            </button>
          </div>
        </>
      ) : null}
    </DialogFrame>
  );
}

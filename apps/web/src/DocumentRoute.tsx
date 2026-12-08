import {useEffect, useState} from 'react';
import {Navigate, useParams} from 'react-router-dom';
import {getDocumentTree} from './api';
import {DocumentPage} from './pages/DocumentPage';

type ProbeResult = {id: string; isTree: boolean};

/** Routes tree containers to their multi-section page and leaves documents alone. */
export function DocumentRoute() {
  const {id} = useParams<{id: string}>();
  const [probe, setProbe] = useState<ProbeResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    setProbe(null);

    if (!id) {
      return () => {
        cancelled = true;
      };
    }

    getDocumentTree(id)
      .then(() => {
        if (!cancelled) {
          setProbe({id, isTree: true});
        }
      })
      .catch(() => {
        if (!cancelled) {
          setProbe({id, isTree: false});
        }
      });

    return () => {
      cancelled = true;
    };
  }, [id]);

  if (probe !== null && probe.id === id && probe.isTree) {
    return <Navigate to={`/tree/${id}`} replace />;
  }
  if (!id || (probe !== null && probe.id === id)) {
    return <DocumentPage />;
  }
  return (
    <main className="page" aria-busy="true">
      <p className="tree-spike-message" role="status">
        Opening document…
      </p>
    </main>
  );
}

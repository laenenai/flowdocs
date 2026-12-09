import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  TemplateAuthoring,
  createHttpTemplateAuthoringClient,
} from 'flowdoc-template-authoring';

const client = createHttpTemplateAuthoringClient({credentials: 'same-origin'});

export function TemplateAuthoringPage() {
  const navigate = useNavigate();
  const back = useCallback(() => navigate('/'), [navigate]);
  return (
    <main className="page page-authoring">
      <TemplateAuthoring client={client} onBack={back} onPublished={back} />
    </main>
  );
}

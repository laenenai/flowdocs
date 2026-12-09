import { useNavigate } from 'react-router-dom';
import {
  createHttpTemplateAuthoringClient,
  TemplateAuthoring,
} from 'flowdoc-template-authoring';
import { getApiAccessToken } from '../api';

/**
 * One client for the whole tab. `headers()` is called per request, so the
 * bearer token always reflects the token the current page authenticated
 * with, even after a document page rotates it.
 */
const client = createHttpTemplateAuthoringClient({
  headers: (): Record<string, string> => {
    const token = getApiAccessToken();
    return token === null ? {} : { Authorization: `Bearer ${token}` };
  },
});

export function TemplateAuthoringPage() {
  const navigate = useNavigate();

  return (
    <div className="app-shell">
      <main className="page">
        <TemplateAuthoring
          client={client}
          onBack={() => navigate('/templates')}
          onPublished={() => navigate('/templates')}
        />
      </main>
    </div>
  );
}

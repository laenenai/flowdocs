import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { DocumentsPage } from './pages/DocumentsPage';
import { DocumentRoute } from './DocumentRoute';
import { TemplatesPage } from './pages/TemplatesPage';
import { TemplateAuthoringPage } from './pages/TemplateAuthoringPage';
import { TreeSpikePage } from './pages/TreeSpikePage';
import { TreePage } from './pages/TreePage';

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<DocumentsPage />} />
        <Route path="/templates" element={<TemplatesPage />} />
        <Route path="/templates/new" element={<TemplateAuthoringPage />} />
        {import.meta.env.DEV ? (
          <Route path="/dev/tree-spike" element={<TreeSpikePage />} />
        ) : null}
        <Route path="/tree/:id" element={<TreePage />} />
        <Route path="/doc/:id" element={<DocumentRoute />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}

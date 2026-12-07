import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { DocumentsPage } from './pages/DocumentsPage';
import { DocumentPage } from './pages/DocumentPage';
import { TemplatesPage } from './pages/TemplatesPage';
import { TreeSpikePage } from './pages/TreeSpikePage';

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<DocumentsPage />} />
        <Route path="/templates" element={<TemplatesPage />} />
        {import.meta.env.DEV ? (
          <Route path="/dev/tree-spike" element={<TreeSpikePage />} />
        ) : null}
        <Route path="/doc/:id" element={<DocumentPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}

import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth/AuthProvider';
import { AppShell } from './components/AppShell';
import { DocumentPage } from './pages/DocumentPage';
import { DocumentsPage } from './pages/DocumentsPage';
import { LoginPage } from './pages/LoginPage';
import { TemplateAuthoringPage } from './pages/TemplateAuthoringPage';

function Shell() {
  const { loading, user } = useAuth();

  if (loading) {
    return <div className="loading">Loading…</div>;
  }
  if (!user) {
    return <LoginPage />;
  }
  return (
    <AppShell>
      <Routes>
        <Route path="/" element={<DocumentsPage />} />
        <Route path="/doc/:id" element={<DocumentPage />} />
        <Route path="/templates/new" element={<TemplateAuthoringPage />} />
      </Routes>
    </AppShell>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Shell />
      </AuthProvider>
    </BrowserRouter>
  );
}

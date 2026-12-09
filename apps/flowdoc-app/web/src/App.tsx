import { lazy, Suspense } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth/AuthProvider';
import { AppShell } from './components/AppShell';
import { LoginPage } from './pages/LoginPage';
import { TreeGalleryPage } from './pages/TreeGalleryPage';
import { TreePage } from './pages/TreePage';

const TemplateAuthoringPage = lazy(() =>
  import('./pages/TemplateAuthoringPage').then((module) => ({
    default: module.TemplateAuthoringPage,
  })),
);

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
      <Suspense fallback={<div className="loading">Loading…</div>}>
        <Routes>
          <Route path="/" element={<TreeGalleryPage />} />
          <Route path="/doc/:id" element={<TreePage />} />
          <Route path="/templates/new" element={<TemplateAuthoringPage />} />
        </Routes>
      </Suspense>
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

import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth/AuthProvider';
import { AppShell } from './components/AppShell';
import { DocumentsPage } from './pages/DocumentsPage';
import { LoginPage } from './pages/LoginPage';

/** Placeholder until Task 11 wires the collaborative editor. */
function DocumentPage() {
  return (
    <main className="page">
      <p>Document placeholder — the editor arrives in a later task.</p>
      <Link to="/">Back to documents</Link>
    </main>
  );
}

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

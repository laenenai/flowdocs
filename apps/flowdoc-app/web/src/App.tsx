import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth/AuthProvider';

function SignInPrompt() {
  const { login } = useAuth();
  return (
    <main className="sign-in">
      <h1>Flowdoc</h1>
      <p>You need to sign in to continue.</p>
      <button type="button" onClick={() => login()}>
        Sign in
      </button>
    </main>
  );
}

function AppHeader() {
  const { user, logout } = useAuth();
  return (
    <header className="app-header">
      <Link to="/" className="brand">
        Flowdoc
      </Link>
      {user ? (
        <>
          <span className="who" style={{ color: user.color }}>
            {user.name}
          </span>
          <button type="button" onClick={() => void logout()}>
            Sign out
          </button>
        </>
      ) : null}
    </header>
  );
}

function DocumentsPage() {
  return (
    <main>
      <p>Documents placeholder — the list arrives in a later task.</p>
      <Link to="/doc/sample">Open a sample document</Link>
    </main>
  );
}

function DocumentPage() {
  return (
    <main>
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
    return <SignInPrompt />;
  }
  return (
    <>
      <AppHeader />
      <Routes>
        <Route path="/" element={<DocumentsPage />} />
        <Route path="/doc/:id" element={<DocumentPage />} />
      </Routes>
    </>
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

import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { ErrorNote } from './components/ui.jsx';
import { Auth } from './pages/Auth.jsx';
import { Deployment } from './pages/Deployment.jsx';
import { NewProject } from './pages/NewProject.jsx';
import { Project } from './pages/Project.jsx';
import { Projects } from './pages/Projects.jsx';
import { api } from './services/api.js';
import './styles.css';

function App() {
  const [user, setUser] = useState(undefined); // undefined while the session is being checked
  const [error, setError] = useState(null);

  useEffect(() => {
    api.get('/auth/me').then(({ user }) => setUser(user), (err) => (err.status === 401 ? setUser(null) : setError(err)));
    const expired = () => setUser(null);
    window.addEventListener('session-expired', expired);
    return () => window.removeEventListener('session-expired', expired);
  }, []);

  if (error) return <main className="auth"><ErrorNote error={error} /><button onClick={() => location.reload()}>Try again</button></main>;
  if (user === undefined) return null;
  if (!user) return <Auth onSignIn={setUser} />;
  return (
    <>
      <div className="topbar">
        <Link to="/" className="brand"><img src="/icon.svg" alt="" width="22" height="22" /> DeployHub</Link>
        <span className="muted">{user.name}</span>
        <button className="link" onClick={() => api.post('/auth/logout').then(() => setUser(null), setError)}>Sign out</button>
      </div>
      <main className="page">
        <Routes>
          <Route path="/" element={<Projects />} />
          <Route path="/projects/new" element={<NewProject />} />
          <Route path="/projects/:id" element={<Project />} />
          <Route path="/deployments/:id" element={<Deployment />} />
          <Route path="*" element={<><h1>Page not found</h1><Link to="/">Back to projects</Link></>} />
        </Routes>
      </main>
    </>
  );
}

createRoot(document.getElementById('root')).render(<StrictMode><BrowserRouter><App /></BrowserRouter></StrictMode>);

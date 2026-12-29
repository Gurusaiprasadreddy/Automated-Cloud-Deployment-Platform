import { useState } from 'react';
import { ErrorNote, Field } from '../components/ui.jsx';
import { api } from '../services/api.js';
import { useAction, useTitle } from '../services/hooks.js';

export function Auth({ onSignIn }) {
  const [registering, setRegistering] = useState(false);
  useTitle(registering ? 'Create account' : 'Sign in');
  const { run, pending, error } = useAction(async (form) => {
    const { user } = await api.post(registering ? '/auth/register' : '/auth/login', Object.fromEntries(form));
    onSignIn(user);
  });

  return (
    <main className="auth">
      <h1><img src="/icon.svg" alt="" width="32" height="32" /> DeployHub</h1>
      <p className="muted">Blue-green releases that roll themselves back.</p>
      <form className="form panel" key={registering} onSubmit={(e) => { e.preventDefault(); run(new FormData(e.currentTarget)); }}>
        <h2>{registering ? 'Create account' : 'Sign in'}</h2>
        {registering && <Field label="Name" name="name" required maxLength={80} autoComplete="name" />}
        <Field label="Email" name="email" type="email" required autoComplete="email" />
        <Field label="Password" name="password" type="password" required minLength={registering ? 10 : undefined}
          hint={registering ? 'At least 10 characters' : undefined}
          autoComplete={registering ? 'new-password' : 'current-password'} />
        <ErrorNote error={error} />
        <button className="primary" disabled={pending}>{registering ? 'Create account' : 'Sign in'}</button>
      </form>
      <button className="link" onClick={() => setRegistering(!registering)}>
        {registering ? 'I already have an account' : 'Create an account'}
      </button>
    </main>
  );
}

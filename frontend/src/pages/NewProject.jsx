import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ProjectForm } from '../components/ProjectForm.jsx';
import { WebhookSetup } from '../components/WebhookSetup.jsx';
import { api } from '../services/api.js';
import { useAction, useTitle } from '../services/hooks.js';

export function NewProject() {
  useTitle('New project');
  const [created, setCreated] = useState(null);
  const { run, pending, error } = useAction(async (body) => setCreated(await api.post('/projects', body)));

  if (created) {
    return (
      <>
        <h1>{created.project.name} is ready</h1>
        <div className="panel">
          <h2>Connect GitHub</h2>
          <WebhookSetup project={created.project} webhook={created.webhook} />
          <Link className="button primary" to={`/projects/${created.project._id}`}>Go to project</Link>
        </div>
      </>
    );
  }
  return (
    <>
      <h1>New project</h1>
      <div className="panel">
        <ProjectForm submitLabel="Create project" onSubmit={run} pending={pending} error={error}>
          <Link className="button" to="/">Cancel</Link>
        </ProjectForm>
      </div>
    </>
  );
}

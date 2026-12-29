import { CopyField } from './ui.jsx';

export function WebhookSetup({ project, webhook }) {
  return (
    <>
      <p>
        In <a href={`https://github.com/${project.repo.fullName}/settings/hooks/new`} target="_blank" rel="noreferrer">the repository's webhook settings</a>,
        add a webhook with these values. Choose content type <code>application/json</code>, then select the individual events <b>Pushes</b> and <b>Workflow runs</b>.
      </p>
      <CopyField label="Payload URL" value={webhook.url} />
      {webhook.secret
        ? <><CopyField label="Secret" value={webhook.secret} /><p className="warn-note">Copy the secret now. It will not be shown again.</p></>
        : <p className="muted">The secret was shown when it was created. Generate a new one if you lost it.</p>}
      {/^https?:\/\/(localhost|127\.)/.test(webhook.url) && (
        <p className="warn-note">GitHub cannot reach a localhost address. Start a tunnel and set PUBLIC_URL in backend/.env to its address.</p>
      )}
    </>
  );
}

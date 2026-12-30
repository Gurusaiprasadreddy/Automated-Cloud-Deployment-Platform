import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DockerDriver } from '../../src/deployment-engine/drivers/docker.js';
import { DeploymentEngine } from '../../src/deployment-engine/engine.js';
import { Project } from '../../src/models/index.js';
import { createProject, reload } from '../helpers.js';

export const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const SERVER = `require('node:http').createServer((req, res) => {
  res.end(req.url === '/health' ? 'ok' : process.env.GIT_SHA);
}).listen(process.env.PORT, () => console.log('listening on', process.env.PORT));
process.on('SIGTERM', () => process.exit(0));
`;
const DOCKERFILE = `FROM node:24-alpine
ARG GIT_SHA=none
ENV GIT_SHA=$GIT_SHA
COPY server.js /server.js
USER node
CMD ["node", "/server.js"]
`;

/** A real Git repository with a small app in the folder "app", and an engine that releases it to real containers. */
export async function setup() {
  const repo = mkdtempSync(path.join(tmpdir(), 'deployhub-test-repo-'));
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(path.join(repo, 'app'));
  writeFileSync(path.join(repo, 'app', 'server.js'), SERVER);
  writeFileSync(path.join(repo, 'app', 'Dockerfile'), DOCKERFILE);
  git('init', '--quiet', '-b', 'main');
  git('add', '.');
  git('commit', '--quiet', '-m', 'First version');

  const driver = new DockerDriver({ cloneUrl: () => pathToFileURL(repo).href });
  const engine = new DeploymentEngine({ driver });
  const project = await createProject({ appPath: 'app' });
  const label = `label=deployhub.project=${project._id}`;
  return {
    driver, engine, project,
    commit(message) {
      git('commit', '--quiet', '--allow-empty', '-m', message);
      return git('rev-parse', 'HEAD');
    },
    head: () => git('rev-parse', 'HEAD'),
    async deploy(scenario = 'healthy', extra = {}) {
      const d = await engine.enqueue(project._id, { trigger: 'manual', scenario, ...extra });
      await engine.idle();
      return reload(d);
    },
    live: async () => (await Project.findById(project._id)).live,
    /** What a visitor sees: the commit of the version that answers. */
    visit: async () => (await fetch(await driver.url(project))).text(),
    slots: () => docker('ps', '-a', '--filter', label, '--format', '{{.Names}}').split('\n')
      .map((name) => name.split('-').at(-1)).filter((name) => name !== 'proxy').sort(),
    leftovers: () => [
      docker('ps', '-aq', '--filter', label), docker('network', 'ls', '-q', '--filter', label), docker('images', '-q', '--filter', label),
    ].join(''),
    async cleanUp() {
      await engine.idle();
      await driver.destroy(project);
      rmSync(repo, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

import { lookup } from 'node:dns/promises';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { exec } from '../exec.js';

const PROXY_IMAGE = 'nginx:stable-alpine';
const FIRST_PORT = 8100;
const LAST_PORT = 8199;
const PORT_TAKEN = /port is already allocated|ports are not available|address already in use/i;
const SLOT_PATH = '/.deployhub/slot'; // answered by the proxy itself, so it works whatever state the app is in
const NOT_FOUND = /No such (container|object|image|network)|not found/i;

/**
 * Releases to containers on this computer: a blue and a green container behind an nginx proxy.
 * Everything is real except the cloud. The interface is described in simulated.js.
 *
 * Demo scenarios cause real faults: a build that fails, a container listening on the wrong
 * port, and a container that is killed while it serves traffic.
 */
export class DockerDriver {
  name = 'docker';
  supportsScenarios = true;
  #ports = new Map(); // projectId -> proxy port

  constructor({ cloneUrl = (repo) => `https://github.com/${repo}.git`, buildHosts = [], proxyImage = PROXY_IMAGE } = {}) {
    this.proxyImage = proxyImage;
    this.cloneUrl = cloneUrl;
    this.buildHosts = buildHosts; // names resolved here and passed to builds, for networks where container DNS fails
  }

  async #docker(args, options) {
    try {
      return await exec('docker', args, options);
    } catch (err) {
      if (/docker daemon|docker API|error during connect/i.test(err.message)) throw new Error('Docker is not running. Start Docker Desktop and try again.');
      throw err;
    }
  }

  /** Runs a cleanup command that may find nothing to clean up. */
  async #ignoreMissing(args) {
    await this.#docker(args).catch((err) => { if (!NOT_FOUND.test(err.message)) throw err; });
  }

  #names(project) {
    const base = `deployhub-${project._id}`;
    return { network: base, proxy: `${base}-proxy`, image: base, slot: (slot) => `${base}-${slot}`, label: `deployhub.project=${project._id}` };
  }

  async build(ctx) {
    const { project, deployment, signal } = ctx;
    const work = await mkdtemp(path.join(tmpdir(), 'deployhub-'));
    try {
      const commit = await this.#checkout(ctx, work);
      const root = await realpath(work);
      const context = await realpath(path.join(work, project.appPath)).catch(() => null);
      if (!context) throw new Error(`The repository has no folder "${project.appPath}"`);
      if (context !== root && !context.startsWith(root + path.sep)) throw new Error('The app folder must be inside the repository');

      const imageUri = `${this.#names(project).image}:v${deployment.version}`;
      const args = ['build', '--progress=plain', '--build-arg', `GIT_SHA=${commit.sha}`, '--label', this.#names(project).label, '-t', imageUri];
      for (const host of this.buildHosts) args.push('--add-host', `${host}:${(await lookup(host, { family: 4 })).address}`);
      if (deployment.scenario === 'build_failure') {
        await ctx.log('Demo: asking Docker for a build stage that does not exist', 'warn');
        args.push('--target', 'demo-broken-build');
      }

      await ctx.log('Building Docker image');
      let logged = Promise.resolve();
      await this.#docker([...args, context], {
        signal,
        timeoutMs: 14 * 60_000,
        onLine: (line) => {
          const step = line.match(/^#\d+ (\[.+)$/)?.[1]; // build steps only, not their output
          if (step && !step.startsWith('[internal]')) logged = logged.then(() => ctx.log(step.slice(0, 300)));
        },
      }).finally(() => logged).catch(async (err) => {
        const summary = err.message.match(/^ERROR: (?:failed to build: )?(?:failed to solve: )?(.+)$/m)?.[1];
        if (!summary) throw err;
        await ctx.log(`Last output of the build:\n${err.message}`, 'warn');
        throw new Error(`Docker could not build the image: ${summary}`);
      });
      return { imageUri, commit };
    } finally {
      await rm(work, { recursive: true, force: true, maxRetries: 5 }).catch((err) => console.error('Could not remove', work, err.message));
    }
  }

  async #checkout(ctx, dir) {
    const { project, deployment, signal } = ctx;
    const git = (...args) => exec('git', ['-C', dir, ...args], {
      signal, timeoutMs: 5 * 60_000, env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    });
    const wanted = deployment.commit?.sha ?? `refs/heads/${project.repo.branch}`;
    await ctx.log(`Fetching ${project.repo.fullName}, ${deployment.commit?.sha ? `commit ${wanted.slice(0, 12)}` : `branch ${project.repo.branch}`}`);
    await git('init', '--quiet');
    await git('config', 'core.autocrlf', 'false'); // scripts must keep Unix line endings inside the image
    await git('fetch', '--quiet', '--depth', '1', '--end-of-options', this.cloneUrl(project.repo.fullName), wanted);
    await git('checkout', '--quiet', '--detach', 'FETCH_HEAD');
    const [sha, author, message] = (await git('log', '-1', '--format=%H%n%an%n%s')).split('\n');
    return { sha, author, message: message?.slice(0, 200) };
  }

  async deployCandidate(ctx) {
    const { project, deployment, slot, signal } = ctx;
    const names = this.#names(project);
    await this.#ensureProxy(ctx);
    await this.#ignoreMissing(['rm', '-f', names.slot(slot)]);

    let port = project.containerPort;
    if (deployment.scenario === 'unhealthy') {
      port = port === 65535 ? 65534 : port + 1;
      await ctx.log(`Demo: telling the app to listen on port ${port} instead of ${project.containerPort}`, 'warn');
    }
    await this.#docker([
      'run', '-d', '--name', names.slot(slot), '--label', names.label, '--network', names.network, '--restart', 'unless-stopped',
      '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--memory', '512m', '--cpus', '1', '--pids-limit', '200',
      '-e', `PORT=${port}`, '-p', `127.0.0.1::${project.containerPort}`, ctx.imageUri,
    ], { signal });
    await ctx.log(`Started ${ctx.imageUri} in the ${slot} container`);
  }

  async checkHealth(ctx) {
    const { project, deployment, slot } = ctx;
    const container = this.#names(project).slot(slot);
    if (deployment.scenario === 'crash_after_switch' && deployment.status === 'baking' && !ctx.killed) {
      ctx.killed = true;
      await ctx.log('Demo: killing the container while it serves traffic', 'warn');
      await this.#docker(['kill', container]);
    }
    const inspected = await this.#docker(['inspect', '-f', '{{json .State}}', container]).catch((err) => {
      if (NOT_FOUND.test(err.message)) return null;
      throw err;
    });
    if (!inspected) return { healthy: false, detail: 'the container does not exist' };
    const state = JSON.parse(inspected);
    if (!state.Running || state.Restarting) return { healthy: false, detail: `the container stopped with exit code ${state.ExitCode}` };
    const address = (await this.#docker(['port', container, `${project.containerPort}/tcp`])).split('\n')[0];
    const target = `GET ${project.health.path}`;
    const started = performance.now();
    try {
      const res = await fetch(`http://${address}${project.health.path}`, { signal: AbortSignal.timeout(3000), redirect: 'manual' });
      await res.arrayBuffer();
      return { healthy: res.status === 200, detail: `${target} returned ${res.status}`, latencyMs: Math.round((performance.now() - started) * 10) / 10 };
    } catch (err) {
      return { healthy: false, detail: `${target} got no answer (${err.cause?.code ?? err.name})` };
    }
  }

  async switchTraffic(ctx) {
    await this.#sendTrafficTo(ctx, ctx.slot);
  }

  async rollback(ctx) {
    if (ctx.previous) await this.#sendTrafficTo(ctx, ctx.previous.slot);
    const container = this.#names(ctx.project).slot(ctx.slot);
    // The app's own last words usually explain the failure. They are lost once it is removed.
    let output = '';
    await this.#docker(['logs', '--tail', '5', container], { onLine: (line) => { output += `${line.slice(0, 300)}\n`; } }).catch(() => {});
    if (output) await ctx.log(`Last output of the failed container:\n${output.trim()}`);
    await this.#stop(ctx, ctx.slot);
  }

  async retire(ctx) {
    if (ctx.previous) await this.#stop(ctx, ctx.previous.slot);
  }

  async breakLive(project) {
    await this.#docker(['kill', this.#names(project).slot(project.live.slot)]);
  }

  async usage({ project, slot }) {
    const stats = JSON.parse(await this.#docker(['stats', '--no-stream', '--format', '{{json .}}', this.#names(project).slot(slot)]));
    return { cpuPercent: parseFloat(stats.CPUPerc), memoryMb: megabytes(stats.MemUsage) };
  }

  async logs(project) {
    const lines = [];
    await this.#docker(['logs', '--timestamps', '--tail', '100', this.#names(project).slot(project.live.slot)], {
      onLine: (line) => {
        const space = line.indexOf(' ');
        lines.push({ at: line.slice(0, space), message: line.slice(space + 1, space + 2000) });
      },
    });
    return lines.sort((a, b) => a.at.localeCompare(b.at)); // output and errors arrive separately
  }

  /** Address where the live release can be opened, or null before the first release. */
  async url(project) {
    const id = String(project._id);
    if (!this.#ports.has(id)) {
      const address = await this.#docker(['port', this.#names(project).proxy, '80/tcp'], { timeoutMs: 5000 }).catch(() => null);
      if (!address) return null;
      this.#ports.set(id, address.split('\n')[0].split(':').at(-1));
    }
    return `http://127.0.0.1:${this.#ports.get(id)}`;
  }

  /** Removes everything that belongs to a project. */
  async destroy(project) {
    const names = this.#names(project);
    const list = async (...args) => (await this.#docker(args)).split('\n').filter(Boolean);
    const containers = await list('ps', '-aq', '--filter', `label=${names.label}`);
    if (containers.length) await this.#docker(['rm', '-f', ...containers]);
    await this.#ignoreMissing(['network', 'rm', names.network]);
    const images = await list('images', '--format', '{{.Repository}}:{{.Tag}}', '--filter', `reference=${names.image}`);
    if (images.length) await this.#ignoreMissing(['rmi', '-f', ...images]);
    this.#ports.delete(String(project._id));
  }

  async #stop(ctx, slot) {
    const container = this.#names(ctx.project).slot(slot);
    await this.#ignoreMissing(['stop', '-t', '15', container]); // lets open requests finish
    await this.#ignoreMissing(['rm', '-f', container]);
    await ctx.log(`Removed the ${slot} container`);
  }

  async #ensureProxy(ctx) {
    const { project, signal } = ctx;
    const names = this.#names(project);
    const running = await this.#docker(['inspect', '-f', '{{.State.Running}}', names.proxy]).catch((err) => {
      if (NOT_FOUND.test(err.message)) return null;
      throw err;
    });
    if (running === 'true') return;
    if (running === 'false') {
      this.#ports.delete(String(project._id));
      try {
        await this.#docker(['start', names.proxy], { signal });
        return;
      } catch (err) {
        // Another program took the port meanwhile. The proxy keeps no data, so a new one can replace it.
        if (!PORT_TAKEN.test(err.message)) throw err;
        await ctx.log('The port of the proxy is in use by another program. Choosing a new one', 'warn');
        await this.#ignoreMissing(['rm', '-f', names.proxy]);
      }
    }

    await this.#docker(['network', 'inspect', names.network]).catch(() => this.#docker(['network', 'create', '--label', names.label, names.network]));
    for (let port = FIRST_PORT; ; port++) {
      if (port > LAST_PORT) throw new Error(`Ports ${FIRST_PORT} to ${LAST_PORT} are all in use`);
      try {
        await this.#docker([
          'run', '-d', '--name', names.proxy, '--label', names.label, '--network', names.network, '--restart', 'unless-stopped',
          '-p', `127.0.0.1:${port}:80`, this.proxyImage,
        ], { signal, timeoutMs: 5 * 60_000 });
        break;
      } catch (err) {
        await this.#ignoreMissing(['rm', '-f', names.proxy]);
        if (!PORT_TAKEN.test(err.message)) throw err;
      }
    }
    this.#ports.delete(String(project._id));
    await ctx.log(`Started the proxy at ${await this.url(project)}`);
    // A proxy that was deleted by hand must come back pointing at the live version.
    await this.#sendTrafficTo(ctx, ctx.previous?.slot ?? null);
  }

  /** Reloads nginx with a new target. Open requests finish on the old one. */
  async #sendTrafficTo(ctx, slot) {
    const names = this.#names(ctx.project);
    const url = await this.url(ctx.project);
    if (!url) throw new Error('The proxy container is not running');
    const answer = () => fetch(url + SLOT_PATH, { signal: AbortSignal.timeout(1000), headers: { Connection: 'close' } })
      .then((res) => res.text()).catch(() => null);
    const until = async (done, problem) => {
      const deadline = Date.now() + 10_000;
      while (!done(await answer())) {
        if (Date.now() > deadline) throw new Error(problem);
        await sleep(100, undefined, { signal: ctx.signal });
      }
    };

    // A proxy that has just started cannot be reloaded until it answers requests.
    await until((text) => text !== null, 'The proxy did not start within 10 seconds');
    const config = proxyConfig(slot && `${names.slot(slot)}:${ctx.project.containerPort}`, slot);
    await this.#docker([
      'exec', '-i', names.proxy, 'sh', '-c',
      'cat > /tmp/new.conf && cp /tmp/new.conf /etc/nginx/conf.d/default.conf && nginx -t -q && nginx -s reload',
    ], { input: config, signal: ctx.signal });
    // Reloading happens in the background, so ask the proxy itself where it sends traffic.
    await until((text) => text === (slot ?? 'none'), `The proxy did not switch to ${slot} within 10 seconds`);
    if (slot) await ctx.log(`Proxy sends 100% of traffic to ${slot}`);
  }
}

/** "35.1MiB / 512MiB" -> 36.8 */
function megabytes(text) {
  const [, value, unit] = text.match(/^([\d.]+)\s*([KMG]?i?B)/);
  const bytes = { B: 1, KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30 }[unit];
  return Math.round((value * bytes) / 1e5) / 10;
}

function proxyConfig(upstream, slot) {
  const which = `location = ${SLOT_PATH} { return 200 "${slot ?? 'none'}"; }`;
  if (!upstream) return `server {\n  listen 80;\n  ${which}\n  location / { return 503 "No version has been released yet\\n"; }\n}\n`;
  return `server {
  listen 80;
  ${which}
  # Looked up while running, so the proxy starts even when a container is missing.
  # An upstream block could reuse connections, but it lost requests during switches when tested.
  resolver 127.0.0.11 valid=2s;
  # During a reload, connections in use get an answer before they are closed.
  keepalive_min_timeout 2s;
  location / {
    set $upstream http://${upstream};
    proxy_pass $upstream;
    proxy_connect_timeout 2s;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
`;
}

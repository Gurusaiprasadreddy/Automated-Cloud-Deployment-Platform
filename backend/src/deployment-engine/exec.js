import { spawn } from 'node:child_process';

/**
 * Runs a program without a shell and resolves with its trimmed output.
 * `onLine` receives every output line. Failures carry the last lines of output.
 */
export function exec(command, args, { input, signal, timeoutMs = 60_000, env, onLine } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const limit = AbortSignal.timeout(timeoutMs);
    const child = spawn(command, args, {
      windowsHide: true,
      env: { ...process.env, ...env },
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    let stdout = '';
    const recent = [];
    const watch = (stream, isStdout) => {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        if (isStdout) stdout += chunk;
        const lines = (rest + chunk).split(/\r?\n/);
        rest = lines.pop();
        for (const line of lines) push(line);
      });
      stream.on('end', () => rest && push(rest));
    };
    const push = (line) => {
      if (!line.trim()) return;
      recent.push(line);
      if (recent.length > 8) recent.shift();
      onLine?.(line);
    };
    watch(child.stdout, true);
    watch(child.stderr, false);
    child.stdin.on('error', () => {}); // the program may exit without reading its input
    child.stdin.end(input);
    child.on('error', (err) => {
      if (err.code === 'ENOENT') reject(new Error(`${command} is not installed or not on the PATH`));
      else if (signal?.aborted) reject(signal.reason);
      else if (limit.aborted) reject(new Error(`${command} ${args[0]} took longer than ${timeoutMs / 1000} seconds`));
      else reject(err);
    });
    child.on('close', (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(Object.assign(new Error(recent.join('\n') || `${command} exited with code ${code}`), { exitCode: code }));
    });
  });
}

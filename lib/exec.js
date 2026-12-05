import { execFile } from 'node:child_process';

// Never rejects on non-zero exit; spawn failures come back as code -1.
export function execP(cmd, args, { input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
      resolve({ code, stdout: String(stdout), stderr: err && typeof err.code !== 'number' ? String(err.message) : String(stderr) });
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {}); // EPIPE if the child exits early; the callback reports it
      child.stdin.end(input);
    }
  });
}

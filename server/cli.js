// Runs another agent's own command line to hand it a message (see messaging in codex.js and
// openclaw.js). No shell is involved, so nothing in a message can be read as a command, and only
// the tool found on this machine's PATH is run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };

// How to start `name`: [file, ...first arguments], or null if it isn't installed. npm installs on
// Windows are .cmd shims, which can't be started without a shell; `npmEntry` (the package's script,
// relative to node_modules) is run with this Node instead.
export function findCli(name, npmEntry, { env = process.env, platform = process.platform } = {}) {
  const win = platform === 'win32';
  const PATH = env[Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH'] || '';
  for (const dir of PATH.split(win ? ';' : ':')) {
    if (!path.isAbsolute(dir)) continue; // never from the current folder
    const file = path.join(dir, win ? `${name}.exe` : name);
    if (isFile(file)) return [file];
    const script = win && npmEntry && isFile(path.join(dir, `${name}.cmd`)) && path.join(dir, 'node_modules', npmEntry);
    if (script && isFile(script)) return [process.execPath, script];
  }
  return null;
}

// Hub and reporter settings (keys, passwords) are not the tool's business.
export const cliEnv = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([k]) => !/^AGENT_HUB_/i.test(k)));

// Resolves to stdout. On failure the error's message is short and safe to send to a hub; `detail`
// (the tool's own words) is only for this machine.
export function runCli([file, ...first], args, { name, timeout = 30e3 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, [...first, ...args], { cwd: os.homedir(), env: cliEnv(), timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const why = err.killed ? 'timed out' : typeof err.code === 'number' ? `exit code ${err.code}` : err.code || 'failed';
      const detail = String(stderr || '').replace(/\x1b\[[0-9;]*m/g, '').trim().split(/\r?\n/).filter(Boolean).at(-1) || '';
      reject(Object.assign(new Error(`${name} could not take the message (${why}).`), { detail: detail.slice(0, 300) }));
    });
    child.stdin?.end();
  });
}

// Whether `name` is installed in a version that can take messages. Asked in the background when
// messaging is on, and again now and then; `ready` is null or the command to start.
export class CliCheck {
  ready = null;
  checkedAt = 0;

  constructor({ name, npmEntry, min, find = findCli, run = runCli }) {
    Object.assign(this, { name, npmEntry, min, find, run });
  }

  async refresh(now = Date.now()) {
    if (now - this.checkedAt < 10 * 60e3) return;
    this.checkedAt = now;
    const cmd = this.find(this.name, this.npmEntry);
    if (!cmd) { this.ready = null; return; }
    try {
      const v = /(\d+)\.(\d+)\.(\d+)/.exec(await this.run(cmd, ['--version'], { name: this.name, timeout: 15e3 }));
      const ok = v && this.min.map((n, i) => Number(v[i + 1]) - n).find((d) => d !== 0);
      this.ready = v && !(ok < 0) ? cmd : null;
    } catch { this.ready = null; }
  }
}

// Real Sol, on this machine only: each device is its own daemon with its own home, data and folder, and has the built
// Freeman Market bundle installed the way a person installs it.
//   SOL_BIN      the sol program
//   SOL_BUNDLE   the folder sol/build.sh leaves (app.json, freemanmarket, icon.png)
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, why, ms = 15000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; last = null; } catch (err) { last = err; }
    await wait(150);
  }
  throw new Error(`${why}${last ? `: ${last.message.split('\n')[0]}` : ''}`);
}
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

export async function startSols() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'freeman-sol-'));
  const bin = path.resolve(process.env.SOL_BIN || 'sol');
  const bundle = path.resolve(process.env.SOL_BUNDLE);
  fs.mkdirSync(path.join(root, 'empty-path'));
  const all = [];

  /** `join`: another device of the same person. */
  async function device(name, { join = null } = {}) {
    const dir = path.join(root, name.toLowerCase());
    fs.mkdirSync(dir);
    const env = { HOME: dir, PATH: path.join(root, 'empty-path'), SOL_NOTIFY: 'off' };
    const d = {
      name, dir,
      async sol(...args) { return (await run(bin, [...args, '--dir', dir], { env, timeout: 40000 })).stdout.trim(); },
      async start() {
        const log = fs.openSync(path.join(root, `${name}.log`), 'a');
        d.proc = spawn(bin, ['run', '--dir', dir], { env, stdio: ['ignore', log, log], detached: true });
        d.over = new Promise((r) => d.proc.once('exit', r));
        await until(() => d.sol('status', '--json'), `${name}'s Sol did not start`, 30000);
      },
      async stop() { if (!d.proc) return; d.proc.kill('SIGTERM'); await Promise.race([d.over, wait(15000)]); try { process.kill(-d.proc.pid, 'SIGKILL'); } catch { /* gone */ } d.proc = null; },
      async install() { await d.sol('app', 'install', bundle); d.url = await until(() => d.sol('open', '--print', 'freemanmarket'), `${name}: Freeman Market did not start`, 40000); return d.url; },
      open: () => d.sol('open', '--print', 'freemanmarket'),
    };
    all.push(d);
    const who = join ? ['--join'] : ['--name', name];
    await d.sol('init', ...who, '--device', join ? name : `${name}Anchor`, '--files', path.join(dir, 'drive'), '--ui', `127.0.0.1:${await freePort()}`, '--listen', '127.0.0.1:0', '--transport', 'clearnet');
    await d.start();
    if (join) await d.sol('pair', await join.sol('invite', '--join'));
    return d;
  }
  return {
    root, device,
    async stop() { await Promise.all(all.map((d) => d.stop().catch(() => {}))); if (!process.env.KEEP) fs.rmSync(root, { recursive: true, force: true }); },
  };
}

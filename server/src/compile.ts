import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { config } from './config.ts';
import type { Diagnostic } from './logparser.ts';
import { parseBibliographyLog, parseLatexLog } from './logparser.ts';
import type { Compiler } from './store.ts';

/**
 * Runs latexmk on a snapshot of a project. Each run gets a fresh directory (so a compile can never plant
 * files the server later writes through); intermediate files (.aux, .bbl, ...) are carried over between
 * runs through a server-only cache so rebuilds stay fast. TeX runs with restricted shell escape, a clean
 * environment and a timeout.
 *
 * TeX can read any file its OS user can read (TeX Live 2026 made `openin_any` a no-op), so real read
 * isolation needs the server to run as root, as it does in the Docker image: every compile then runs
 * as its own throwaway uid inside a private 0700 directory, and caches/outputs stay root-only.
 */
export interface SourceFile {
  path: string;
  data: Buffer;
}

export interface CompileResult {
  status: 'success' | 'error' | 'timeout' | 'unavailable';
  pdf: Buffer | null;
  /** Gzipped SyncTeX data with project-relative input paths (maps PDF positions to source lines). */
  synctex: Buffer | null;
  log: string;
  errors: Diagnostic[];
  warnings: Diagnostic[];
  typesetting: Diagnostic[];
  pages: number | null;
  mainFile: string | null;
  durationMs: number;
}

const ENGINE_FLAG: Record<Compiler, string> = { pdflatex: '-pdf', xelatex: '-xelatex', lualatex: '-lualatex' };
const CACHEABLE = /\.(aux|bbl|blg|bcf|run\.xml|toc|lof|lot|loa|out|fls|fdb_latexmk|idx|ind|ilg|glo|gls|glg|acn|acr|alg|nav|snm|vrb|brf|thm|xdv|pdf|synctex\.gz|log)$/i;
const MAX_CACHED_FILE = 50 * 1024 * 1024;

class Semaphore {
  private available: number;
  private waiting: (() => void)[] = [];

  constructor(count: number) {
    this.available = count;
  }

  async acquire(): Promise<() => void> {
    if (this.available > 0) this.available -= 1;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    return () => {
      const next = this.waiting.shift();
      if (next) next();
      else this.available += 1;
    };
  }
}

const slots = new Semaphore(config.compile.concurrency);
const queues = new Map<string, Promise<unknown>>();

export const compilesAreIsolated = process.getuid?.() === 0;
const UID_POOL = 1000;
const uidsInUse = new Set<number>();
let uidCursor = 0;

function claimUid(): number | null {
  if (!compilesAreIsolated) return null;
  for (let i = 0; i < UID_POOL; i++) {
    const uid = config.compile.uidBase + ((uidCursor + i) % UID_POOL);
    if (!uidsInUse.has(uid)) {
      uidsInUse.add(uid);
      uidCursor = (uidCursor + i + 1) % UID_POOL;
      return uid;
    }
  }
  throw new Error('No free compile uid');
}

const cacheDir = (key: string) => path.join(config.compile.workDir, 'cache', key);
const sharedTexmfVar = () => path.join(config.compile.workDir, 'texmf-var');
let directoriesReady = false;

async function prepareDirectories(): Promise<void> {
  if (directoriesReady) return;
  // Compile uids may traverse the work dir to reach their own run dir, but cannot list it.
  await fs.mkdir(config.compile.workDir, { recursive: true });
  await fs.chmod(config.compile.workDir, 0o711);
  for (const name of ['cache', 'output']) {
    await fs.mkdir(path.join(config.compile.workDir, name), { recursive: true });
    await fs.chmod(path.join(config.compile.workDir, name), 0o700);
  }
  if (!compilesAreIsolated) await fs.mkdir(sharedTexmfVar(), { recursive: true });
  if (compilesAreIsolated) {
    // Compile uids reach their run directory by absolute path (TEXMFVAR, HOME), so every parent must be traversable.
    for (let dir = path.dirname(config.compile.workDir); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (((await fs.stat(dir)).mode & 0o001) === 0) {
        console.warn(`[compile] ${dir} is not traversable by other users; run "chmod o+x ${dir}" or LuaLaTeX and absolute paths will fail`);
      }
    }
  }
  directoriesReady = true;
}

async function chownTree(root: string, uid: number, gid: number): Promise<void> {
  await fs.chown(root, uid, gid);
  for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    await fs.lchown(path.join(entry.parentPath, entry.name), uid, gid);
  }
}

/** Reads a file only if it is a regular file (never through a symlink) under the size limit. */
async function readRegularFile(file: string, maxBytes: number): Promise<Buffer | null> {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return await fs.readFile(file);
  } catch {
    return null;
  }
}

async function restoreCache(key: string, dir: string, sources: Set<string>): Promise<void> {
  const from = cacheDir(key);
  let entries;
  try {
    entries = await fs.readdir(from, { recursive: true, withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const relative = path.relative(from, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
    if (sources.has(relative)) continue;
    const target = path.join(dir, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(entry.parentPath, entry.name), target);
  }
}

async function saveCache(key: string, dir: string, sources: Set<string>): Promise<void> {
  const to = cacheDir(key);
  await fs.rm(to, { recursive: true, force: true });
  for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !CACHEABLE.test(entry.name)) continue;
    const absolute = path.join(entry.parentPath, entry.name);
    const relative = path.relative(dir, absolute).split(path.sep).join('/');
    if (sources.has(relative) || relative.startsWith('..')) continue;
    const data = await readRegularFile(absolute, MAX_CACHED_FILE);
    if (!data) continue;
    const target = path.join(to, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data);
  }
}

const gunzip = promisify(zlib.gunzip);
const gzip = promisify(zlib.gzip);

/** Reads the run's SyncTeX file and makes its input paths project-relative. */
async function readSynctex(dir: string, job: string): Promise<Buffer | null> {
  const raw = await readRegularFile(path.join(dir, `${job}.synctex.gz`), 50 * 1024 * 1024);
  if (!raw) return null;
  try {
    const text = (await gunzip(raw, { maxOutputLength: 256 * 1024 * 1024 })).toString('utf8');
    // Strip any run directory, not only this one: when latexmk reuses a cached PDF, its SyncTeX data names
    // the run that produced it. TeX may also see the work directory through a symlink (macOS's /var).
    const roots = new Set([config.compile.workDir, await fs.realpath(config.compile.workDir)]);
    const runDir = new RegExp(`^(?:${[...roots].map((root) => root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})/run-[^/]+/`);
    const relative = text.replace(/^Input:(\d+):(.*)$/gm, (line, tag: string, file: string) => {
      const prefix = runDir.exec(file)?.[0];
      return prefix ? `Input:${tag}:${path.posix.normalize(file.slice(prefix.length))}` : line;
    });
    return await gzip(relative);
  } catch {
    return null;
  }
}

export function resolveMainFile(files: SourceFile[], preferred: string): string | null {
  if (files.some((file) => file.path === preferred) && /\.tex$/i.test(preferred)) return preferred;
  const candidates = files.filter((file) => /\.tex$/i.test(file.path) && /\\documentclass/.test(file.data.toString('utf8')));
  return candidates.find((file) => /(^|\/)main\.tex$/i.test(file.path))?.path ?? candidates[0]?.path ?? null;
}

/** A clean environment: nothing from the server's own environment (secrets, DATABASE_URL) reaches TeX. */
function texEnvironment(dir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: dir,
    TMPDIR: dir,
    ...(process.platform === 'linux' ? { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } : { LANG: process.env.LANG ?? 'en_US.UTF-8' }),
    TEXMFOUTPUT: dir,
    // Isolated runs must not share writable state (luaotfload caches hold executable Lua), so each gets its own.
    TEXMFVAR: compilesAreIsolated ? path.join(dir, '.texmf-var') : sharedTexmfVar(),
    // kpathsea reads texmf.cnf overrides from the environment. Reads are confined by the OS user instead of
    // openin_any=p, which breaks LuaLaTeX on TeX Live < 2026 and is ignored from 2026 on.
    openout_any: 'p',
    shell_escape: 'p',
    max_print_line: '10000',
    error_line: '254',
    half_error_line: '238',
  };
}

interface RunOutcome {
  code: number | null;
  output: string;
  timedOut: boolean;
  missing: boolean;
}

function runLatexmk(dir: string, mainFile: string, compiler: Compiler, uid: number | null): Promise<RunOutcome> {
  // Restricted shell escape (TeX Live's default) only runs vetted helpers such as repstopdf, makeindex and latexminted.
  const args = ['-norc', ENGINE_FLAG[compiler], '-synctex=1', '-f', '-interaction=nonstopmode', '-file-line-error', '-shell-restricted', mainFile];
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    let timedOut = false;
    const child = spawn('latexmk', args, {
      cwd: dir,
      env: texEnvironment(dir),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(uid === null ? {} : { uid, gid: uid }),
    });
    const append = (chunk: Buffer) => {
      if (output.length < 400_000) output += chunk.toString('utf8');
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, config.compile.timeoutMs);
    const finish = (code: number | null, missing = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killGroup();
      resolve({ code, output, timedOut, missing });
    };
    child.on('error', (error: NodeJS.ErrnoException) => {
      output += `\n${error.message}`;
      finish(null, error.code === 'ENOENT');
    });
    child.on('close', (code) => finish(code));
  });
}

async function compileNow(key: string, files: SourceFile[], options: { mainFile: string; compiler: Compiler }): Promise<CompileResult> {
  const started = Date.now();
  const mainFile = resolveMainFile(files, options.mainFile);
  const empty = { pdf: null, synctex: null, warnings: [], typesetting: [], pages: null, mainFile, log: '' };
  if (!mainFile) {
    return { ...empty, status: 'error', durationMs: 0, errors: [{ severity: 'error', message: 'No main .tex file found. Create main.tex or pick the main file in project settings.' }] };
  }

  const release = await slots.acquire();
  await prepareDirectories();
  const dir = await fs.mkdtemp(path.join(config.compile.workDir, 'run-'));
  const uid = claimUid();
  try {
    const sources = new Set(files.map((file) => file.path));
    for (const file of files) {
      const target = path.join(dir, file.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.data);
    }
    await restoreCache(key, dir, sources);
    const job = path.basename(mainFile).replace(/\.tex$/i, '');
    // latexmk skips the engine while the cached PDF is up to date, so a PDF cached without its SyncTeX
    // data (e.g. from before SyncTeX was turned on) would never get any. Dropping it forces one full run.
    if (!(await fs.stat(path.join(dir, `${job}.synctex.gz`)).catch(() => null))) await fs.rm(path.join(dir, `${job}.pdf`), { force: true });
    if (uid !== null) await chownTree(dir, uid, uid);

    const run = await runLatexmk(dir, mainFile, options.compiler, uid);
    const pdf = await readRegularFile(path.join(dir, `${job}.pdf`), 200 * 1024 * 1024);
    const synctex = pdf ? await readSynctex(dir, job) : null;
    const texLog = (await readRegularFile(path.join(dir, `${job}.log`), 20 * 1024 * 1024))?.toString('utf8') ?? '';
    const blg = (await readRegularFile(path.join(dir, `${job}.blg`), 5 * 1024 * 1024))?.toString('utf8') ?? '';
    if (!run.missing) await saveCache(key, dir, sources);

    const parsed = parseLatexLog(texLog, sources);
    const bibliography = parseBibliographyLog(blg);
    const errors = [...parsed.errors, ...bibliography.filter((d) => d.severity === 'error')];
    const warnings = [...parsed.warnings, ...bibliography.filter((d) => d.severity === 'warning')];
    let status: CompileResult['status'] = pdf && errors.length === 0 ? 'success' : 'error';
    if (run.missing) {
      status = 'unavailable';
      errors.unshift({ severity: 'error', message: 'LaTeX is not installed on this server (latexmk was not found on PATH).' });
    } else if (run.timedOut) {
      status = 'timeout';
      errors.unshift({ severity: 'error', message: `Compilation was stopped after ${Math.round(config.compile.timeoutMs / 1000)} seconds.` });
    } else if (!pdf && errors.length === 0) {
      errors.push({ severity: 'error', message: 'LaTeX did not produce a PDF. See the raw log for details.' });
    }
    const log = [texLog, blg && `\n===== Bibliography log (${job}.blg) =====\n${blg}`, `\n===== latexmk output =====\n${run.output}`]
      .filter(Boolean)
      .join('\n');
    return { status, pdf, synctex, log, errors, warnings, typesetting: parsed.typesetting, pages: parsed.pages, mainFile, durationMs: Date.now() - started };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    if (uid !== null) uidsInUse.delete(uid);
    release();
  }
}

/** Compiles, serialising runs that share a cache key (one project, or one author's preview of it). */
export function compile(key: string, files: SourceFile[], options: { mainFile: string; compiler: Compiler }): Promise<CompileResult> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(
    () => compileNow(key, files, options),
    () => compileNow(key, files, options),
  );
  queues.set(key, run);
  const cleanup = () => {
    if (queues.get(key) === run) queues.delete(key);
  };
  run.then(cleanup, cleanup);
  return run;
}

export async function dropCompileCache(prefix: string): Promise<void> {
  const root = path.join(config.compile.workDir, 'cache');
  try {
    for (const name of await fs.readdir(root)) {
      if (name === prefix || name.startsWith(`${prefix}.`)) await fs.rm(path.join(root, name), { recursive: true, force: true });
    }
  } catch {
    // no cache yet
  }
}

import fs from 'node:fs/promises';
import path from 'node:path';
import type { User } from './auth.ts';
import { compile, dropCompileCache } from './compile.ts';
import type { CompileResult } from './compile.ts';
import { config } from './config.ts';
import { publish } from './events.ts';
import { collectProjectFiles } from './fileops.ts';
import type { Project } from './store.ts';

/** Compile results without the PDF bytes, as sent to browsers and MCP clients. */
export type BuildSummary = Omit<CompileResult, 'pdf' | 'synctex' | 'log'> & { hasPdf: boolean; compiledAt: string; compiledBy: string | null };

const outputDir = path.join(config.compile.workDir, 'output');
const latest = new Map<string, BuildSummary>();

export const pdfPath = (projectId: string) => path.join(outputDir, `${projectId}.pdf`);
export const logPath = (projectId: string) => path.join(outputDir, `${projectId}.log`);
export const synctexPath = (projectId: string) => path.join(outputDir, `${projectId}.synctex.gz`);

function summarize(result: CompileResult, by: User | null): BuildSummary {
  const { pdf, synctex, log, ...rest } = result;
  return { ...rest, typesetting: rest.typesetting.slice(0, 200), hasPdf: Boolean(pdf), compiledAt: new Date().toISOString(), compiledBy: by?.name ?? null };
}

/**
 * Builds the project. Shared builds update the PDF everyone sees; previews (an AI author's pending
 * changes layered on top) are private and leave the shared PDF alone.
 */
export async function buildProject(
  project: Project,
  options: { by: User | null; overrides?: Map<string, string | null>; previewFor?: string },
): Promise<{ result: CompileResult; summary: BuildSummary }> {
  let files = await collectProjectFiles(project.id);
  if (options.overrides?.size) {
    const byPath = new Map(files.map((file) => [file.path, file]));
    for (const [filePath, text] of options.overrides) {
      if (text === null) byPath.delete(filePath);
      else byPath.set(filePath, { path: filePath, kind: 'text', data: Buffer.from(text, 'utf8') });
    }
    files = [...byPath.values()];
  }
  const key = options.previewFor ? `${project.id}.preview.${options.previewFor}` : project.id;
  const result = await compile(key, files, { mainFile: project.main_file, compiler: project.compiler });
  const summary = summarize(result, options.by);
  if (!options.previewFor) {
    await fs.mkdir(outputDir, { recursive: true });
    if (result.pdf) {
      await fs.writeFile(pdfPath(project.id), result.pdf);
      // A failed build keeps the previous PDF, so it keeps that PDF's SyncTeX data too.
      if (result.synctex) await fs.writeFile(synctexPath(project.id), result.synctex);
      else await fs.rm(synctexPath(project.id), { force: true });
    }
    await fs.writeFile(logPath(project.id), result.log);
    latest.set(project.id, summary);
    publish(project.id, 'compiled', { status: summary.status, by: summary.compiledBy, hasPdf: summary.hasPdf, compiledAt: summary.compiledAt });
  }
  return { result, summary };
}

export const latestBuild = (projectId: string) => latest.get(projectId) ?? null;

export async function forgetBuilds(projectId: string): Promise<void> {
  latest.delete(projectId);
  await Promise.all([fs.rm(pdfPath(projectId), { force: true }), fs.rm(logPath(projectId), { force: true }), fs.rm(synctexPath(projectId), { force: true }), dropCompileCache(projectId)]);
}

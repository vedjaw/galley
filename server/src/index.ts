import { startServer } from './app.ts';
import { compilesAreIsolated } from './compile.ts';
import { config } from './config.ts';

const { port, close } = await startServer({ web: config.isProduction ? 'static' : 'vite' });
console.log(`Galley is running on http://localhost:${port} (${config.isProduction ? 'production' : 'development'})`);
if (config.isProduction && !config.databaseUrl) {
  console.warn(`Using the embedded database in ${config.dataDir}. Make sure that path is on a persistent disk, or set DATABASE_URL.`);
}
if (!compilesAreIsolated) {
  console.warn(
    'Note: LaTeX compiles run as this server\'s own OS user, so a document can read any file that user can read. ' +
      'Only share projects with people you trust, or run the Docker image, which isolates every compile.',
  );
}

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, async () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log('Shutting down…');
    setTimeout(() => process.exit(1), 10_000).unref();
    await close();
    process.exit(0);
  });
}

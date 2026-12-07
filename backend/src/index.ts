import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { buildServer } from './http/server.js';
import { Repository } from './persistence/repository.js';
import { JunctionRegistry } from './runtime/registry.js';

// API_PORT (not PORT): dev tooling often exports PORT for the frontend dev server.
const PORT = Number(process.env.API_PORT ?? 4000);
const HOST = process.env.API_HOST ?? '127.0.0.1';
const DB_FILE = resolve(process.env.DB_FILE ?? 'data/interlock.db');

async function main() {
  mkdirSync(dirname(DB_FILE), { recursive: true });
  const repo = new Repository(DB_FILE);
  const registry = new JunctionRegistry(repo);

  // Crash recovery: reload every junction and resync it with its controller.
  await registry.boot();
  if (!registry.has('JCT-A')) {
    await registry.create('JCT-A', 'Junction A — Main Corridor', {});
  }

  const app = buildServer(registry, repo);
  await app.listen({ port: PORT, host: HOST });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    registry.stop();
    await app.close();
    repo.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

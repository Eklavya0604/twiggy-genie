import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createApp } from './app.js';
import { createModelFromEnv } from './llm.js';
import { restoreFromNeon, startNeonSync } from './neon-sync.js';
import { createNotificationEngine } from './notifications.js';
import { openStore } from './store.js';

const databasePath = resolve(process.env.DATABASE_PATH ?? 'data/twiggy.sqlite');
mkdirSync(dirname(databasePath), { recursive: true });
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const neonUrl = process.env.DATABASE_URL || process.env.DATABASE_URL_UNPOOLED || '';

const neonPool = neonUrl ? await restoreFromNeon(neonUrl, databasePath) : null;
const store = openStore(databasePath);
const neonSync = startNeonSync(neonPool, databasePath, store);

const { model, providers } = createModelFromEnv(process.env);
const notifications = createNotificationEngine(store, { env: process.env });
notifications.start();
const app = createApp(store, {
  enableEval: process.env.ENABLE_EVAL_TOKEN === 'true',
  trustProxy: Number(process.env.TRUST_PROXY_HOPS ?? 0),
  mcpAllowedOrigins: (process.env.MCP_ALLOWED_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean),
  riderHost: (process.env.RIDER_HOST ?? 'riderstwiggy.adityavaish.dev').trim().toLowerCase(),
  model,
  notifications,
});
const server = app.listen(port, host, () => {
  console.log(`Twiggy Genie: http://${host}:${port} (LLM providers: ${providers.length ? providers.join(' -> ') : 'none'}, DB: ${neonPool ? 'Neon Postgres sync' : 'local SQLite'})`);
});

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`Received ${signal}; shutting down gracefully.`);
  notifications.stop();
  server.close(async () => {
    await neonSync.stop();
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 15_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createApp } from './app.js';
import { createModelFromEnv } from './llm.js';
import { openStore } from './store.js';

const databasePath = resolve(process.env.DATABASE_PATH ?? 'data/twiggy.sqlite');
mkdirSync(dirname(databasePath), { recursive: true });
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const store = openStore(databasePath);
const { model, providers } = createModelFromEnv(process.env);
const app = createApp(store, {
  enableEval: process.env.ENABLE_EVAL_TOKEN === 'true',
  trustProxy: Number(process.env.TRUST_PROXY_HOPS ?? 0),
  mcpAllowedOrigins: (process.env.MCP_ALLOWED_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean),
  model,
});
const server = app.listen(port, host, () => {
  console.log(`Twiggy Genie: http://${host}:${port} (LLM providers: ${providers.length ? providers.join(' -> ') : 'none'})`);
});

function shutdown(signal) {
  console.log(`Received ${signal}; shutting down gracefully.`);
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

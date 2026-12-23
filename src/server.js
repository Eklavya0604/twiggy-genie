import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createApp } from './app.js';
import { createOllamaModel } from './ollama.js';
import { openStore } from './store.js';

const databasePath = resolve(process.env.DATABASE_PATH ?? 'data/twiggy.sqlite');
mkdirSync(dirname(databasePath), { recursive: true });
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const store = openStore(databasePath);
const app = createApp(store, {
  enableEval: process.env.ENABLE_EVAL_TOKEN === 'true',
  trustProxy: Number(process.env.TRUST_PROXY_HOPS ?? 0),
  mcpAllowedOrigins: (process.env.MCP_ALLOWED_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean),
  model: createOllamaModel({
    endpoint: process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434',
    model: process.env.OLLAMA_MODEL ?? 'qwen2.5-coder:3b',
  }),
});
app.listen(port, host, () => console.log(`Twiggy Genie: http://${host}:${port}`));

import assert from 'node:assert/strict';
import test from 'node:test';
import { createFallbackModel, createModelFromEnv } from '../src/llm.js';

const sampleTools = [
  { function: { name: 'search_restaurants', description: 'Find restaurants', parameters: { type: 'object', properties: {} } } },
];

test('fallback model switches to the next provider on HTTP 429', async () => {
  const calls = [];
  const model = createFallbackModel([
    {
      name: 'gemini',
      run: async () => {
        calls.push('gemini');
        const err = new Error('Quota exceeded');
        err.status = 429;
        throw err;
      },
    },
    {
      name: 'groq',
      run: async (_messages, _tools, onText) => {
        calls.push('groq');
        onText('Try a spicy dosa!');
        return { role: 'assistant', content: 'Try a spicy dosa!' };
      },
    },
  ]);

  let streamed = '';
  const result = await model([{ role: 'user', content: 'hi' }], sampleTools, text => { streamed += text; }, AbortSignal.timeout(5000));
  assert.deepEqual(calls, ['gemini', 'groq']);
  assert.equal(streamed, 'Try a spicy dosa!');
  assert.equal(result.content, 'Try a spicy dosa!');
});

test('createModelFromEnv selects only configured providers in requested order', () => {
  const { providers } = createModelFromEnv({
    LLM_PROVIDERS: 'groq,gemini,openrouter,ollama',
    GEMINI_API_KEY: 'test-gemini',
    OPENROUTER_API_KEY: 'test-or',
  });
  assert.deepEqual(providers, ['gemini', 'openrouter']);
});

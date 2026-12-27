import assert from 'node:assert/strict';
import test from 'node:test';
import { createFallbackModel, createGeminiModel, createModelFromEnv } from '../src/llm.js';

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
  ], { retryDelayMs: 0 });

  let streamed = '';
  const result = await model([{ role: 'user', content: 'hi' }], sampleTools, text => { streamed += text; }, AbortSignal.timeout(5000));
  assert.deepEqual(calls, ['gemini', 'groq']);
  assert.equal(streamed, 'Try a spicy dosa!');
  assert.equal(result.content, 'Try a spicy dosa!');
});

test('fallback model retries transient providers once after all providers fail', async () => {
  let geminiCalls = 0;
  let groqCalls = 0;
  const model = createFallbackModel([
    {
      name: 'gemini',
      run: async (_m, _t, onText) => {
        geminiCalls++;
        if (geminiCalls === 1) {
          const err = new Error('Service unavailable');
          err.status = 503;
          throw err;
        }
        onText('Recovered!');
        return { role: 'assistant', content: 'Recovered!' };
      },
    },
    {
      name: 'groq',
      run: async () => {
        groqCalls++;
        const err = new Error('Invalid API key');
        err.status = 401;
        throw err;
      },
    },
  ], { retryDelayMs: 0 });

  let streamed = '';
  const result = await model([{ role: 'user', content: 'hi' }], sampleTools, text => { streamed += text; }, AbortSignal.timeout(5000));
  assert.equal(geminiCalls, 2);
  assert.equal(groqCalls, 1);
  assert.equal(streamed, 'Recovered!');
  assert.equal(result.content, 'Recovered!');
});

test('createGeminiModel merges adjacent user turns, extracts prose-wrapped JSON, and maps reply message alias', async () => {
  const realFetch = globalThis.fetch;
  let sentBody;
  globalThis.fetch = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    return new Response(JSON.stringify({
      candidates: [{
        content: { parts: [{ text: 'Sure, here is the response: {"action":"reply","message":"Try Masala Dosa!"} Enjoy!' }] },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const gemini = createGeminiModel({ apiKey: 'dummy' });
    let streamed = '';
    const result = await gemini([
      { role: 'system', content: 'You are Twiggy.' },
      { role: 'user', content: 'Find dosa' },
      { role: 'tool', tool_name: 'search_restaurants', content: '{"restaurants":[]}' },
      { role: 'tool', tool_name: 'view_cart', content: '{"items":[]}' },
    ], sampleTools, text => { streamed += text; });
    assert.equal(sentBody.contents.length, 1);
    assert.equal(sentBody.contents[0].role, 'user');
    assert.match(sentBody.contents[0].parts[0].text, /Find dosa[\s\S]*search_restaurants[\s\S]*view_cart/);
    assert.equal(streamed, 'Try Masala Dosa!');
    assert.equal(result.content, 'Try Masala Dosa!');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('createGeminiModel includes sanitized error detail on non-OK responses', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: { message: 'API key not valid. Bad key AIzaSySecretKeyValue1234567890' },
  }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  try {
    const gemini = createGeminiModel({ apiKey: 'dummy' });
    await assert.rejects(
      () => gemini([{ role: 'user', content: 'hi' }], sampleTools, () => {}),
      error => {
        assert.equal(error.status, 400);
        assert.match(error.message, /HTTP 400 — API key not valid/);
        assert.doesNotMatch(error.message, /AIzaSySecretKeyValue1234567890/);
        assert.match(error.message, /\[redacted\]/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('createModelFromEnv selects only configured providers in requested order', () => {
  const { providers } = createModelFromEnv({
    LLM_PROVIDERS: 'groq,gemini,openrouter,ollama',
    GEMINI_API_KEY: 'test-gemini',
    OPENROUTER_API_KEY: 'test-or',
  });
  assert.deepEqual(providers, ['gemini', 'openrouter']);
});

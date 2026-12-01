// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { MAX_TITLE_LENGTH } = require('../src/sentinel/feed-poller');
const { loadClassifier, keywords, successfulResponse } = require('./helpers/sentinel-classifier-fixture');

const item = { title: 'Trading halt', description: 'Market halt announced', source: 'test' };
const aiConfig = { enabled: true, maxPerHour: 10 };

describe('Sentinel AI provider selection and cancellation', () => {
  it('limits the title submitted to the provider while preserving classification', async () => {
    let prompt;
    const fixture = loadClassifier({
      fetch: (_url, request) => {
        prompt = JSON.parse(request.body).messages[0].content;
        return successfulResponse();
      },
    });
    const title = item.title.padEnd(MAX_TITLE_LENGTH, 'x');
    const result = await fixture.classifier.classifyByAI({ ...item, title: `${title}discarded` }, aiConfig);

    assert.equal(result?.severity, 'critical');
    assert.ok(prompt.includes(`\nTitle: ${title}\nDescription: ${item.description}\n`));
  });

  it('prefers the active enabled API provider, and falls back for disabled or non-API selections', async () => {
    const models = [];
    const fixture = loadClassifier({
      activeProvider: 'selected',
      fetch: (_url, request) => { models.push(JSON.parse(request.body).model); return successfulResponse(); },
    });
    const fallback = { enabled: true, type: 'api', endpoint: 'https://provider.example', defaultModel: 'fallback' };
    const selected = { ...fallback, defaultModel: 'preferred' };
    fixture.setProviders({ fallback, selected });
    await fixture.classifier.classifyByAI(item, aiConfig);
    fixture.setProviders({ fallback, selected: { ...selected, enabled: false } });
    await fixture.classifier.classifyByAI(item, aiConfig);
    fixture.setProviders({ fallback, selected: { ...selected, type: 'cli' } });
    await fixture.classifier.classifyByAI(item, aiConfig);
    assert.deepEqual(models, ['preferred', 'fallback', 'fallback']);
  });

  it('cancels the in-flight provider request when the poll signal aborts', async () => {
    const deadline = new AbortController();
    let signalForRequest;
    const dispatched = new Promise((resolve) => { signalForRequest = resolve; });
    const fixture = loadClassifier({
      fetch: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        signalForRequest(signal);
      }),
    });
    const result = fixture.classifier.classifyByAI(item, aiConfig, deadline.signal);
    const requestSignal = await dispatched;
    deadline.abort();
    assert.equal(requestSignal.aborted, true);
    assert.equal(await result, null);
    await fixture.classifier.classifyByAI(item, aiConfig, deadline.signal);
    assert.equal(fixture.dispatchCount(), 1, 'an already expired poll sends no request');
  });
});

describe('Sentinel process-local hourly AI attempt budget', () => {
  for (const [outcome, fetch] of [
    ['success', successfulResponse],
    ['timeout', () => { throw new Error('mock timeout'); }],
    ['non-OK HTTP response', () => ({ ok: false })],
    ['malformed response JSON', () => ({ ok: true, json: async () => { throw new SyntaxError('mock invalid JSON'); } })],
    ['malformed model JSON', () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{invalid}' } }] }) })],
  ]) {
    it('caps 25 sequential calls at 10 attempts for ' + outcome, async () => {
      const fixture = loadClassifier({ fetch });
      for (let i = 0; i < 25; i++) {
        await fixture.classifier.classifyByAI({ ...item, guid: String(i) }, aiConfig);
      }
      assert.equal(fixture.dispatchCount(), 10);
      assert.equal(await fixture.classifier.classifyByAI(item, aiConfig), null);
      assert.equal(fixture.dispatchCount(), 10, 'exhaustion must not retry');
    });
  }

  it('does not charge absent or disabled providers or disabled classification', async () => {
    const fixture = loadClassifier();
    assert.equal(await fixture.classifier.classifyByAI(item, { ...aiConfig, enabled: false }), null);
    fixture.setProviders({});
    for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    fixture.setProviders({ test: { enabled: false, type: 'api' } });
    for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    assert.equal(fixture.dispatchCount(), 0);
    fixture.setProviders({ test: { enabled: true, type: 'api', endpoint: 'https://provider.example' } });
    for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    assert.equal(fixture.dispatchCount(), 10, 'local provider failures must leave the budget intact');
  });

  it('does not charge endpoints rejected before dispatch', async () => {
    const fixture = loadClassifier();
    const provider = { enabled: true, type: 'api', endpoint: 'http://localhost:11434/v1' };
    fixture.setProviders({ test: provider });
    for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    assert.equal(fixture.dispatchCount(), 0);
    fixture.setProviders({ test: { ...provider, endpoint: 'https://provider.example' } });
    for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    assert.equal(fixture.dispatchCount(), 10);
  });

  it('cannot oversubscribe when concurrent provider reads finish together', async () => {
    const pending = [];
    let allReading;
    const ready = new Promise((resolve) => { allReading = resolve; });
    const fixture = loadClassifier({
      beforeRead: () => new Promise((resolve) => {
        pending.push(resolve);
        if (pending.length === 25) allReading();
      }),
      fetch: () => ({ ok: false }),
    });
    const calls = Array.from({ length: 25 }, () => fixture.classifier.classifyByAI(item, aiConfig));
    await ready;
    assert.equal(pending.length, 25);
    for (const resolve of pending) resolve();
    await Promise.all(calls);
    assert.equal(fixture.dispatchCount(), 10);
  });

  it('opens a fresh budget at the exact hourly boundary', async () => {
    const fixture = loadClassifier({ fetch: () => { throw new Error('mock timeout'); } });
    for (let i = 0; i < 10; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    fixture.advance(3_599_999);
    assert.equal(await fixture.classifier.classifyByAI(item, aiConfig), null);
    assert.equal(fixture.dispatchCount(), 10);
    fixture.advance(1);
    for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    assert.equal(fixture.dispatchCount(), 20);
  });

  it('resets at reservation time when the provider read crosses the hourly boundary', async () => {
    const pending = [];
    let allReading;
    const ready = new Promise((resolve) => { allReading = resolve; });
    let delay = false;
    const fixture = loadClassifier({
      beforeRead: () => delay ? new Promise((resolve) => {
        pending.push(resolve);
        if (pending.length === 25) allReading();
      }) : Promise.resolve(),
    });
    for (let i = 0; i < 9; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    delay = true;
    const calls = Array.from({ length: 25 }, () => fixture.classifier.classifyByAI(item, aiConfig));
    await ready;
    assert.equal(pending.length, 25);
    fixture.advance(3_600_000);
    for (const resolve of pending) resolve();
    await Promise.all(calls);
    assert.equal(fixture.dispatchCount(), 19, 'new window permits exactly ten delayed dispatches');
  });

  it('preserves the service keyword fallback after the AI budget is exhausted', async () => {
    const fixture = loadClassifier();
    for (let i = 0; i < 10; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    const keywordResult = fixture.classifier.classifyByKeywords(item, keywords);
    const aiResult = await fixture.classifier.classifyByAI(item, aiConfig);
    assert.equal(aiResult, null);
    assert.equal(keywordResult.severity, 'critical');
    assert.equal(fixture.classifier.resolveSeverity(keywordResult.severity, aiResult?.severity), 'critical');
    assert.equal(fixture.dispatchCount(), 10);
  });
});

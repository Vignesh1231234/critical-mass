// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { MAX_TITLE_LENGTH, MAX_LINK_LENGTH } = require('../src/sentinel/feed-poller');

const {
  createSentinelService,
  MAX_SEEN_GUIDS,
  MAX_SEEN_GUIDS_BYTES,
} = require('../src/sentinel/sentinel-service');

const makeItem = (guid, { source = 'test', matching = false } = {}) => ({
  guid,
  title: matching ? 'Trading halt announced' : 'Routine market update',
  description: matching ? 'halt market' : 'ordinary news',
  ...(source === undefined ? {} : { source }),
  link: 'https://example.com/item',
  pubDate: new Date().toISOString(),
});

const makeService = ({ items, saved = null }) => {
  const writes = [];
  const broadcasts = [];
  const service = createSentinelService({ to: () => ({ emit: (event, data) => broadcasts.push({ event, data }) }) }, {
    readJSON: () => saved,
    writeJSON: (file, state) => writes.push(state),
    DATA_DIR: os.tmpdir(),
    getSentinelConfig: () => ({
      enabled: true,
      pollIntervalMs: 60_000,
      feeds: [{ name: 'test', url: 'https://example.com/feed' }],
      keywords: { critical: ['halt'], warning: [], info: [] },
      aiClassification: { enabled: false },
    }),
    fetchAllFeeds: async () => items,
  });
  return { service, writes, broadcasts };
};

describe('Sentinel alert field bounds', () => {
  const title = 'Trading halt '.padEnd(MAX_TITLE_LENGTH, 'x');
  const oversizedLink = 'https://example.com/'.padEnd(MAX_LINK_LENGTH + 1, 'x');

  it('persists and broadcasts bounded alerts from directly supplied items', async () => {
    const item = { ...makeItem('large'), title: `${title}discarded`, link: oversizedLink };
    const { service, writes, broadcasts } = makeService({ items: [item] });

    await service.forcePoll();

    const state = JSON.parse(JSON.stringify(writes.at(-1)));
    const [alert] = state.alerts;
    assert.equal(alert.title, title);
    assert.equal(alert.sourceUrl, '');
    assert.deepEqual(alert.matchedKeywords, ['halt']);
    assert.deepEqual(service.getAlerts(), [alert]);
    assert.deepEqual(broadcasts.find(({ event }) => event === 'sentinel:alert')?.data, alert);
  });

  it('rewrites oversized legacy alerts on load and preserves normal dashboard links', () => {
    const oversized = { id: 'old', title: `${title}discarded`, sourceUrl: oversizedLink, dismissed: true };
    const normal = { id: 'normal', title: 'Market update', sourceUrl: 'https://example.com/update' };
    const { service, writes } = makeService({ items: [], saved: { alerts: [oversized, normal], pollCount: 42 } });

    const repaired = { ...oversized, title, sourceUrl: '' };
    assert.deepEqual(service.getAlerts(), [repaired, normal]);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].alerts, [repaired, normal]);
    assert.equal(writes[0].pollCount, 42);
    const reloaded = makeService({ items: [], saved: writes[0] });
    assert.deepEqual(reloaded.service.getAlerts(), [repaired, normal]);
    assert.equal(reloaded.writes.length, 0);
  });
});

describe('Sentinel seen-state resource bounds', () => {
  it('persists a fixed-size identity for an oversized GUID and still deduplicates it', async () => {
    const oversizedGuid = 'g'.repeat(MAX_SEEN_GUIDS_BYTES * 2);
    const item = makeItem(oversizedGuid, { matching: true });
    const { service, writes } = makeService({ items: [item] });

    await service.forcePoll();
    await service.forcePoll();

    const state = writes.at(-1);
    const keys = Object.keys(state.seenGuids);
    assert.equal(state.seenGuidsVersion, 1);
    assert.equal(keys.length, 1);
    assert.match(keys[0], /^[a-f0-9]{64}$/);
    assert.equal(keys[0].includes(oversizedGuid.slice(0, 64)), false);
    assert.equal(service.getAlerts().length, 1);
  });

  it('migrates legacy raw GUID state without re-alerting the same item', async () => {
    const item = makeItem('legacy-guid', { matching: true });
    const { service, writes } = makeService({
      items: [item],
      saved: {
        seenGuids: { 'legacy-guid': { ts: Date.now(), source: 'test' } },
        lastSuccessfulFetchAt: new Date().toISOString(),
      },
    });

    await service.forcePoll();
    service.stop();

    const state = writes.at(-1);
    assert.equal(service.getAlerts().length, 0);
    assert.equal(state.seenGuidsVersion, 1);
    assert.equal(Object.hasOwn(state.seenGuids, 'legacy-guid'), false);
    assert.match(Object.keys(state.seenGuids)[0], /^[a-f0-9]{64}$/);
  });

  it('evicts oldest identities to satisfy count and serialized-byte budgets', async () => {
    const countItems = Array.from({ length: MAX_SEEN_GUIDS + 25 }, (_, i) =>
      makeItem(`count-${i}`, { source: null, matching: i === MAX_SEEN_GUIDS + 24 }));
    const countFixture = makeService({ items: countItems });
    await countFixture.service.forcePoll();
    const countState = countFixture.writes.at(-1);
    assert.equal(countFixture.service.getStatus().seenItems, MAX_SEEN_GUIDS);
    assert.equal(Object.keys(countState.seenGuids).length, MAX_SEEN_GUIDS);
    countItems.splice(0, countItems.length, countItems.at(-1));
    await countFixture.service.forcePoll();
    assert.equal(countFixture.service.getAlerts().length, 1);

    const byteItemCount = Math.min(MAX_SEEN_GUIDS, 8_000);
    const byteItems = Array.from({ length: byteItemCount }, (_, i) =>
      makeItem(`bytes-${i}`, { matching: i === byteItemCount - 1 }));
    const byteFixture = makeService({ items: byteItems });
    await byteFixture.service.forcePoll();
    const byteState = byteFixture.writes.at(-1);
    assert.ok(Object.keys(byteState.seenGuids).length < byteItemCount);
    assert.ok(Buffer.byteLength(JSON.stringify(byteState.seenGuids), 'utf8') <= MAX_SEEN_GUIDS_BYTES);
  });
});

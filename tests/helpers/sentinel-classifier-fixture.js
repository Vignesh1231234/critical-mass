// @ts-check
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const aiSecurity = require('../../src/ai-security');
const feedPoller = require('../../src/sentinel/feed-poller');

const sourcePath = path.join(__dirname, '../../src/sentinel/classifier.js');
const source = readFileSync(sourcePath, 'utf8');
const keywords = { critical: ['halt'], warning: [], info: [] };
const successfulResponse = () => ({
  ok: true,
  json: async () => ({ choices: [{ message: { content: '{"severity":"critical","category":"market_event"}' } }] }),
});

// Load the actual classifier with isolated clock, provider-file and transport
// dependencies. No live provider config, credentials, DNS or network is accessed.
const loadClassifier = (options = {}) => {
  let now = 1_000_000;
  let dispatches = 0;
  let providers = { test: { enabled: true, type: 'api', endpoint: 'https://provider.example', defaultModel: 'test' } };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    __dirname: path.dirname(sourcePath),
    Date: { now: () => now },
    URL,
    // Use the host JSON parser so its SyntaxError shares the diagnostics helper's realm.
    JSON,
    AbortController, AbortSignal, setTimeout, clearTimeout,
    require: (name) => {
      if (name === 'path') return path;
      if (name === 'fs/promises') return {
        readFile: async () => {
          await options.beforeRead?.();
          return options.providersContent ?? JSON.stringify({ providers, activeProvider: options.activeProvider });
        },
      };
      if (name === '../logger') return { createContextLogger: () => ({ warn: options.warn ?? (() => {}) }) };
      if (name === '../config-utils') return { SENTINEL_DEFAULTS: { keywords } };
      if (name === '../json-diagnostics') return require('../../src/json-diagnostics');
      if (name === '../paths') return { DATA_DIR: '/synthetic-data' };
      if (name === './feed-poller') return feedPoller;
      if (name === '../ai-security') return {
        ...aiSecurity,
        parseAllowedOrigins: () => new Set(['https://provider.example']),
        createAllowlistedFetch: (allowedOrigins) => aiSecurity.createAllowlistedFetch(allowedOrigins, async (url, request) => {
          dispatches++;
          return options.fetch ? options.fetch(url, request) : successfulResponse();
        }),
      };
      throw new Error('Unexpected dependency: ' + name);
    },
  }, { filename: sourcePath });
  return {
    classifier: module.exports,
    dispatchCount: () => dispatches,
    advance: (ms) => { now += ms; },
    setProviders: (value) => { providers = value; },
  };
};

module.exports = { loadClassifier, keywords, successfulResponse };

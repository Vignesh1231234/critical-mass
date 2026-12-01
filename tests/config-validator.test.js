// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  validateConfigUpdate,
  sanitizeRegimeConfig,
  EXCHANGE_CONFIG_SCHEMA,
  AGGRESSIVENESS_SCHEMA,
} = require('../src/config-validator');

const { DEFAULT_AGGRESSIVENESS_PRESETS, PRESET_KEYS, PRESET_FIELD_RULES, LEGACY_PRESET_FIELD_RULES } = require('../src/regime-preset-contract');

describe('validateConfigUpdate', () => {
  it('returns empty value and error for non-object input', () => {
    for (const bad of [null, undefined, 'str', 42, true, [1, 2]]) {
      const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, bad);
      assert.deepStrictEqual(value, {});
      assert.equal(errors.length, 1);
      assert.match(errors[0], /must be an object/);
    }
  });

  it('passes through allowed fields with correct types', () => {
    const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, {
      enabled: true,
      dryRun: false,
      productId: 'BTC-USD',
      amount: 50,
    });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(value, {
      enabled: true,
      dryRun: false,
      productId: 'BTC-USD',
      amount: 50,
    });
  });

  it('silently drops unknown fields', () => {
    const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, {
      enabled: true,
      __proto__injected: true,
      hackField: 'evil',
    });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(value, { enabled: true });
  });

  it('rejects wrong types with error messages', () => {
    const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, {
      enabled: 'yes',
      amount: 'fifty',
    });
    assert.equal(errors.length, 2);
    assert.match(errors[0], /enabled.*expected boolean/);
    assert.match(errors[1], /amount.*expected number/);
    assert.deepStrictEqual(value, {});
  });

  it('enforces numeric min/max bounds', () => {
    const { errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, {
      intervalsToSpread: 0,
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /intervalsToSpread.*>= 1/);
  });

  it('rejects non-finite numbers', () => {
    const { errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, {
      amount: Infinity,
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /amount.*finite/);
  });

  it('enforces enum constraints', () => {
    const { errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, {
      dcaStrategy: 'invalid',
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /dcaStrategy.*one of/);
  });

  it('dcaStrategy enum matches engine-honored values (fixed, fibonacci)', () => {
    // The engine branches on dcaStrategy === 'fibonacci' (dca-engine.js,
    // dca-state.js, backtest-engine.js); 'regime' is not read anywhere.
    for (const strategy of ['fixed', 'fibonacci']) {
      const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, { dcaStrategy: strategy });
      assert.deepStrictEqual(errors, [], `expected ${strategy} to be accepted`);
      assert.deepStrictEqual(value, { dcaStrategy: strategy });
    }
    // 'regime' is inert in the engine and must be rejected.
    const { errors: regimeErrors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, { dcaStrategy: 'regime' });
    assert.equal(regimeErrors.length, 1);
    assert.match(regimeErrors[0], /dcaStrategy.*one of/);
  });

  it('persists consolidateAfterOrders and consolidateInterval (#548)', () => {
    const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, {
      consolidateAfterOrders: 25,
      consolidateInterval: 'daily',
    });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(value, {
      consolidateAfterOrders: 25,
      consolidateInterval: 'daily',
    });
  });

  it('rejects a negative consolidateAfterOrders', () => {
    const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, {
      consolidateAfterOrders: -1,
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /consolidateAfterOrders.*>= 0/);
    assert.deepStrictEqual(value, {});
  });

  it('rejects an out-of-enum consolidateInterval instead of silently dropping it', () => {
    const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, {
      consolidateInterval: 'hourly',
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /consolidateInterval.*one of/);
    assert.deepStrictEqual(value, {});
  });

  it('EXCHANGE_CONFIG_SCHEMA includes all DEFAULTS fields', () => {
    const expected = [
      'enabled', 'dryRun', 'productId', 'dcaStrategy', 'intervalType',
      'amount', 'totalAllocation', 'intervalsToSpread',
      'sellMarkupPercent', 'holdbackPercent', 'minOrderSize', 'maxBuyPrice', 'fibBaseAmount',
    ];
    for (const field of expected) {
      assert.ok(EXCHANGE_CONFIG_SCHEMA[field], `missing field: ${field}`);
    }
  });

  it('covers exactly the declared preset keys and preserves every complete preset', () => {
    const declaredKeys = [...new Set(Object.values(DEFAULT_AGGRESSIVENESS_PRESETS).flatMap(Object.keys))].sort();
    assert.deepStrictEqual([...PRESET_KEYS].sort(), declaredKeys);
    assert.deepStrictEqual(Object.keys(PRESET_FIELD_RULES).sort(), declaredKeys);
    for (const [level, preset] of Object.entries(DEFAULT_AGGRESSIVENESS_PRESETS)) {
      const { value, errors } = validateConfigUpdate(AGGRESSIVENESS_SCHEMA, preset);
      assert.deepStrictEqual(errors, [], level);
      assert.deepStrictEqual(value, preset, level);
    }
  });

  it('accepts shared boundaries and rejects invalid values for every canonical field', () => {
    for (const key of PRESET_KEYS) {
      const { min, max } = PRESET_FIELD_RULES[key];
      for (const boundary of [min, max]) {
        const result = validateConfigUpdate(AGGRESSIVENESS_SCHEMA, { [key]: boundary });
        assert.deepStrictEqual(result.errors, [], key);
        assert.deepStrictEqual(result.value, { [key]: boundary });
      }
      for (const invalid of [min - 1, max + 1, NaN, Infinity, -Infinity, null, '2', true]) {
        const result = validateConfigUpdate(AGGRESSIVENESS_SCHEMA, { [key]: invalid });
        assert.equal(result.errors.length, 1, key);
        assert.deepStrictEqual(result.value, {});
      }
    }
  });

  it('rejects the four values formerly accepted at save but rejected at application', () => {
    for (const update of [{ kFactor: 0.9 }, { minIntervalMs: 1000 }, { maxIntervalMs: 86400000 }, { maxCycleBuys: 1 }]) {
      assert.equal(validateConfigUpdate(AGGRESSIVENESS_SCHEMA, update).errors.length, 1);
    }
  });

  it('keeps legacy schema-only keys separate and preserves unknown-key behavior', () => {
    const legacy = { targetMarkup: 0.1, minMarkup: 0.01, maxMarkup: 1, sizeMultiplier: 2 };
    assert.deepStrictEqual(Object.keys(LEGACY_PRESET_FIELD_RULES).sort(), Object.keys(legacy).sort());
    assert.ok(Object.keys(legacy).every(key => !PRESET_KEYS.includes(key)));
    assert.deepStrictEqual(validateConfigUpdate(AGGRESSIVENESS_SCHEMA, { ...legacy, obsolete: 42 }),
      { value: legacy, errors: [] });
    for (const key of Object.keys(legacy)) {
      assert.equal(validateConfigUpdate(AGGRESSIVENESS_SCHEMA, { [key]: -1 }).errors.length, 1);
      assert.equal(validateConfigUpdate(AGGRESSIVENESS_SCHEMA, { [key]: 'bad' }).errors.length, 1);
    }
  });

  it('validates aggressiveness fields correctly', () => {
    const { value, errors } = validateConfigUpdate(AGGRESSIVENESS_SCHEMA, {
      kFactor: 0.5,
      entryOffsetBps: 50,
      cautionScale: 2,
      trendScale: 1.5,
      maxCycleBuys: 10,
    });
    assert.deepStrictEqual(errors, []);
    assert.equal(value.kFactor, 0.5);
    assert.equal(value.entryOffsetBps, 50);
    assert.equal(value.maxCycleBuys, 10);
  });
});

describe('sanitizeRegimeConfig', () => {
  it('keeps canonical regime fields and reports stale keys', () => {
    const result = sanitizeRegimeConfig({ enabled: true, baseSizeUsdc: 25, cancelRateLimitMs: 500, obsoleteField: 1 });
    assert.deepStrictEqual(result.value, { enabled: true, baseSizeUsdc: 25 });
    assert.deepStrictEqual(result.droppedKeys, ['cancelRateLimitMs', 'obsoleteField']);
  });

  it('returns an empty sanitized object for non-object input', () => {
    assert.deepStrictEqual(sanitizeRegimeConfig(null), { value: {}, droppedKeys: [] });
    assert.deepStrictEqual(sanitizeRegimeConfig([]), { value: {}, droppedKeys: [] });
  });
});

describe('regime unknown-to-validated boundary (#495)', () => {
  const { REGIME_DEFAULTS } = require('../src/config-schema');
  const { validateRegimeConfig } = require('../src/config-validator');
  const { validateAndSanitizeRegimeConfig } = require('../src/config-validator');

  for (const [key, defaultValue] of Object.entries(REGIME_DEFAULTS)) {
    const invalid = typeof defaultValue === 'number'
      ? ['oops', '20', {}, [], true, false, null, undefined, NaN, Infinity, -Infinity]
      : typeof defaultValue === 'boolean'
        ? ['true', 1, {}, [], null, undefined]
        : [1, true, {}, [], null, undefined, 'invalid-enum'];
    it('rejects malformed ' + key + ' without a successful value', () => {
      for (const bad of invalid) {
        for (const validate of [validateRegimeConfig, validateAndSanitizeRegimeConfig]) {
          const result = validate({ [key]: bad });
          assert.equal(result.valid, false, key + ': ' + String(bad));
          assert.equal(result.value, undefined);
          assert.ok(result.errors.some(error => error.includes(key)));
        }
      }
    });
  }

  it('rejects non-object containers before sanitizing', () => {
    for (const bad of [null, undefined, true, 20, 'oops', []]) {
      assert.equal(validateRegimeConfig(bad).valid, false);
      assert.equal(validateAndSanitizeRegimeConfig(bad).valid, false);
    }
  });

  it('preserves defaults, empty updates, zero sentinels and unknown-key dropping', () => {
    assert.deepEqual(validateRegimeConfig(REGIME_DEFAULTS).errors, []);
    assert.equal(validateAndSanitizeRegimeConfig(REGIME_DEFAULTS).valid, true);
    for (const value of [{}, {
      maxAssetExposure: 0, depositedCapital: 0, drawdownResetHours: 0, cycleResetHours: 0,
      fillDriftSweepMs: 0, macroAccumulationSizeMult: 0, macroMarkupSizeMult: 0, macroDeclineSizeMult: 0,
    }]) {
      assert.deepEqual(validateAndSanitizeRegimeConfig(value).value, value);
    }
    assert.deepEqual(validateAndSanitizeRegimeConfig({ maxDrawdownPercent: 20, cancelRateLimitMs: -1, obsolete: {} }),
      { valid: true, errors: [], value: { maxDrawdownPercent: 20 }, droppedKeys: ['cancelRateLimitMs', 'obsolete'] });
  });

  it('accepts the example regime and all built-in preset values merged with defaults', () => {
    const example = require('../config.example.json');
    for (const exchange of Object.values(example.exchanges)) {
      if ('regime' in exchange) {
        assert.deepEqual(validateRegimeConfig({ ...REGIME_DEFAULTS, ...exchange.regime }).errors, []);
      }
    }
    for (const preset of Object.values(DEFAULT_AGGRESSIVENESS_PRESETS)) {
      assert.deepEqual(validateRegimeConfig({ ...REGIME_DEFAULTS, ...preset }).errors, []);
    }
  });

  it('preserves the positive minimums for fields with a separate zero sentinel', () => {
    for (const update of [
      { fillDriftSweepMs: 1 }, { maxAssetExposure: 0.005 }, { depositedCapital: 99 },
      { macroDeclineSizeMult: 0.05 }, { maxDrawdownPercent: 0 },
    ]) {
      assert.equal(validateRegimeConfig(update).valid, false, JSON.stringify(update));
    }
  });

  it('bounds macro thresholds to the composite score range', () => {
    for (const field of ['macroDeclineThreshold', 'macroAccumulationThreshold', 'macroMarkupThreshold']) {
      for (const value of [-101, 101]) {
        assert.equal(validateRegimeConfig({ [field]: value }).valid, false);
      }
      for (const value of [-100, 100]) {
        assert.deepEqual(validateRegimeConfig({ [field]: value }).errors, []);
      }
    }
  });

  const timerMax = 2_147_483_647;
  const boundedFields = [
    ['reconcileIntervalMs', 5_000, timerMax, true],
    ['fillDriftSweepMs', 60_000, timerMax, true],
    ['longTermUpdateIntervalMs', 60_000, timerMax, true],
    ...['staleDataMs', 'staleOrdersMs', 'maxLatencyMs', 'safeRecoveryMs', 'wsConnectGraceMs',
      'spreadPauseMs', 'depthPauseMs', 'flashCooldownMs'].map(field => [field, 1, timerMax, true]),
    ['maxOpenOrders', 1, 1000, true],
    ['harvestScale', 0, 10, false],
    ['tpMult', 0.1, 10, false],
    ['tpUpdateThresholdPct', 0.01, 50, false],
    ['liquidityFactorCap', 1, 10, false],
    ['cycleResetHours', 0, 720, false],
    ['entryMaxRetries', 0, 20, true],
    ['vwapPeriodHours', 1, 168, false],
    ['trendConfirmationPeriods', 1, 100, true],
    ['volContractionMult', 0.5, 3, false],
    ['ladderAutoSwitchVolMult', 1, 10, false],
    ['longTermLookbackDays', 30, 1825, true],
    ['maxRestErrors', 1, 100, true],
    ['maxRateLimits', 1, 100, true],
    ['maxSpreadBps', 1, 10_000, false],
    ['minDepthUsdc', 0, 10_000_000, false],
    ['flashMoveMult', 1, 20, false],
  ];
  for (const [field, min, max, integer] of boundedFields) {
    it(`enforces the numeric bounds for ${field}`, () => {
      const invalid = [min - 1, max + 1, -1];
      if (integer) invalid.push(min + 0.5);
      if (field === 'reconcileIntervalMs') invalid.push(0, 1);
      for (const validate of [validateRegimeConfig, validateAndSanitizeRegimeConfig]) {
        for (const value of invalid) {
          assert.equal(validate({ [field]: value }).valid, false, String(value));
        }
        for (const value of [min, max]) {
          assert.deepEqual(validate({ [field]: value }).errors, []);
        }
      }
    });
  }

  // The TP optimizer bounds meet only at 1, so equality is the only way to
  // violate that ordering while staying inside both individual bounds.
  const crossFieldCases = [
    ['tpMinPercent', 'tpMaxPercent', 8, 3, false],
    ['minIntervalMs', 'maxIntervalMs', 120_000, 60_000, true],
    ['tpAbsoluteMin', 'tpAbsoluteMax', 1, 1, false],
    ['sizeAbsoluteMinBase', 'sizeAbsoluteMaxBase', 100, 50, true],
    ['sizeMinCycleBuys', 'sizeMaxCycleBuys', 40, 20, true],
    ['macroDeclineThreshold', 'macroAccumulationThreshold', -20, -40, false],
    ['macroAccumulationThreshold', 'macroMarkupThreshold', 45, 40, false],
    ['autoAggressivenessMinMult', 'autoAggressivenessMaxMult', 2, 1, true],
    ['autoAggressivenessGovernorStart', 'autoAggressivenessGovernorEnd', 0.8, 0.5, false],
  ];
  for (const [lower, upper, high, low, allowsEqual] of crossFieldCases) {
    it(`checks ${lower} against ${upper} in full and one-sided updates`, () => {
      const cases = [
        { lowerValue: high, upperValue: low, expectedValid: false },
        { lowerValue: high, upperValue: high, expectedValid: allowsEqual },
      ];
      for (const { lowerValue, upperValue, expectedValid } of cases) {
        const pair = { [lower]: lowerValue, [upper]: upperValue };
        const results = [
          validateRegimeConfig(pair),
          validateAndSanitizeRegimeConfig(pair),
          validateAndSanitizeRegimeConfig({ [lower]: lowerValue }, { [upper]: upperValue }),
          validateAndSanitizeRegimeConfig({ [upper]: upperValue }, { [lower]: lowerValue }),
        ];
        for (const result of results) {
          assert.equal(result.valid, expectedValid);
          if (!expectedValid) assert.ok(result.errors.some(error => error.includes(lower) && error.includes(upper)));
        }
      }
    });
  }

  it('accepts all documented enum values', () => {
    const enums = {
      aggressiveness: ['conservative', 'moderate', 'aggressive', 'maximum'],
      entryMode: ['reactive', 'ladder'],
      ladderSpacingMode: ['linear', 'sqrt', 'exponential'],
      ladderSizeMode: ['flat', 'linear', 'sqrt', 'fibonacci'],
    };
    for (const [key, values] of Object.entries(enums)) {
      for (const value of values) assert.equal(validateAndSanitizeRegimeConfig({ [key]: value }).valid, true);
    }
  });

  it('uses current cross-field partners without forwarding them', () => {
    assert.deepEqual(validateAndSanitizeRegimeConfig({ macroAccumulationThreshold: -10 }, REGIME_DEFAULTS).value,
      { macroAccumulationThreshold: -10 });
    assert.equal(validateAndSanitizeRegimeConfig({ macroAccumulationThreshold: 40 }, REGIME_DEFAULTS).valid, false);
    assert.equal(validateAndSanitizeRegimeConfig({ macroAccumulationThreshold: -10, macroMarkupThreshold: undefined }, REGIME_DEFAULTS).valid, false);
  });

  it('checks an accumulation-only update against both current macro boundaries', () => {
    const current = { ...REGIME_DEFAULTS, macroDeclineThreshold: -30, macroMarkupThreshold: 20 };
    for (const threshold of [-40, -30, 20, 25]) {
      const result = validateAndSanitizeRegimeConfig({ macroAccumulationThreshold: threshold }, current);
      assert.equal(result.valid, false, `must reject accumulation threshold ${threshold}`);
      assert.equal(result.value, undefined);
    }
    assert.deepEqual(validateAndSanitizeRegimeConfig({ macroAccumulationThreshold: -20 }, current).value,
      { macroAccumulationThreshold: -20 });
    const update = { macroDeclineThreshold: -70, macroAccumulationThreshold: -60 };
    assert.deepEqual(validateAndSanitizeRegimeConfig(update, current).value, update);
    assert.equal(current.macroDeclineThreshold, -30);
  });
});

describe('shared sizing contract (#867)', () => {
  const { validateRegimeConfig } = require('../src/config-validator');

  it('accepts base sizes up to 2000 and caps >= 0', () => {
    for (const update of [{ baseSizeUsdc: 1 }, { baseSizeUsdc: 1250 }, { baseSizeUsdc: 2000 }, { maxUsdcDeployed: 0 }, { maxUsdcDeployed: 900 }]) {
      assert.deepEqual(validateRegimeConfig(update).errors, [], JSON.stringify(update));
    }
  });

  it('rejects out-of-range, negative, nonfinite and wrong-type values', () => {
    for (const update of [
      { baseSizeUsdc: 0.5 }, { baseSizeUsdc: 2001 }, { baseSizeUsdc: NaN }, { baseSizeUsdc: '100' },
      { maxUsdcDeployed: -1 }, { maxUsdcDeployed: NaN }, { maxUsdcDeployed: Infinity }, { maxUsdcDeployed: '900' },
    ]) {
      assert.equal(validateRegimeConfig(update).valid, false, JSON.stringify(update));
    }
  });
});

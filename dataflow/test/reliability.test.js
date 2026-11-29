/**
 * Offline Mocked Reliability & Governance Test Suite
 * Zero credentials required. Zero network calls to Flagsmith Cloud.
 */

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { createApp } = require('../server');
const {
  getConfig,
  deriveSelfHostedEventsApiUrl,
  buildFlagsmithSdkOptions,
} = require('../lib/flagsmith-config');
const {
  DEFAULT_ACCENT_COLOR,
  DEFAULT_UI_FLAGS,
  validateAccentColor,
  mapUiFlags,
  createUiFlagsService,
} = require('../lib/ui-flags');
const { fetchAndGenerateReport } = require('../scripts/fetch-results');
const {
  ROLLOUT_MUTATION_ENABLED,
  evaluateRolloutDecision,
  executeRolloutMutation,
  runRolloutDecisionPipeline,
} = require('../scripts/auto-rollout');
const { runSimulation } = require('../simulate');
const {
  simulateRealisticTraffic,
  parseSimulationOptions,
} = require('../scripts/simulate-realistic');

const results = { passed: 0, failed: 0, skipped: 0 };
const silentLogger = { log: () => {}, error: () => {} };

async function runCase(name, fn) {
  try {
    const outcome = await fn();
    if (outcome && outcome.skipped) {
      results.skipped++;
      console.log(`  [SKIPPED] ${name} — ${outcome.reason}`);
    } else {
      results.passed++;
      console.log(`  [PASSED]  ${name}`);
    }
  } catch (err) {
    results.failed++;
    console.error(`  [FAILED]  ${name}`);
    console.error(`            ${err.stack || err.message}`);
  }
}

/**
 * Deterministic mock Flagsmith SDK faithful to @flagsmith/nodejs v9.5.0:
 * - getExperimentFlag() deliberately throws when enableEvents === false
 *   so mocks never mask real SDK event-processor incompatibilities.
 * - getIdentityFlags(identifier) returns a Flags-compatible wrapper with
 *   getFlag(featureName) that evaluates experiment variants & enrollment
 *   metadata without recording exposure events.
 * - Missing features return DefaultFlag ({ enabled: false, value: null, isDefault: true }).
 */
function createMockFlagsmith({
  enableEvents = true,
  failEval = false,
  failTrackOnce = false,
  trackDelayMs = 0,
  forceVariant = null,
  enrollPredicate = null,
  knownFlagName = 'button_copy_test',
} = {}) {
  const exposures = [];
  const identityEvaluations = [];
  const trackedEvents = [];
  let trackFailuresRemaining = failTrackOnce ? 1 : 0;
  let evalIndex = 0;
  let closed = false;

  function buildFlag(flagName, identity, idx) {
    if (knownFlagName && flagName !== knownFlagName) {
      return {
        enabled: false,
        value: null,
        isDefault: true,
      };
    }

    const enrolled = enrollPredicate ? Boolean(enrollPredicate(idx, identity)) : true;
    const digest = crypto.createHash('sha256').update(`${flagName}:${identity}`).digest();
    const isVariantB =
      forceVariant !== null ? forceVariant === 'variant_b' : digest[0] % 2 === 1;

    return {
      enabled: enrolled,
      value: isVariantB ? 'Start Free Trial' : 'Get Started',
      variant: isVariantB ? 'variant_b' : 'control',
      isDefault: false,
      experiment: {
        id: 1,
        name: 'DataFlow CTA Experiment',
        inExperiment: enrolled,
      },
      reason: enrolled ? 'TARGETING_MATCH' : 'NOT_ENROLLED',
    };
  }

  return {
    enableEvents,
    exposures,
    identityEvaluations,
    trackedEvents,
    get closed() {
      return closed;
    },
    async getExperimentFlag(flagName, identity) {
      if (!enableEvents) {
        throw new Error(
          'Event processor is disabled (enableEvents=false); getExperimentFlag() requires enableEvents=true.'
        );
      }
      const idx = evalIndex++;
      if (failEval) throw new Error('Simulated SDK outage');
      const flag = buildFlag(flagName, identity, idx);
      if (flag.enabled && flag.experiment?.inExperiment) {
        exposures.push({ flagName, identity, variant: flag.variant });
      }
      return flag;
    },
    async getIdentityFlags(identity) {
      const idx = evalIndex++;
      if (failEval) throw new Error('Simulated SDK outage');
      identityEvaluations.push({ identity });
      return {
        getFlag(flagName) {
          return buildFlag(flagName, identity, idx);
        },
        isFeatureEnabled(flagName) {
          return Boolean(buildFlag(flagName, identity, idx).enabled);
        },
        getFeatureValue(flagName) {
          return buildFlag(flagName, identity, idx).value;
        },
      };
    },
    async trackEvent(eventName, payload) {
      if (trackDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, trackDelayMs));
      }
      if (trackFailuresRemaining > 0) {
        trackFailuresRemaining--;
        throw new Error('Simulated transient tracking error');
      }
      trackedEvents.push({ eventName, payload });
    },
    async getEnvironmentFlags() {
      return { flags: {} };
    },
    async close() {
      closed = true;
    },
  };
}

/**
 * Mock non-emitting Flagsmith client for UI environment flags.
 * Throws if getExperimentFlag() or trackEvent() is ever mistakenly invoked.
 */
function createMockUiFlagsmith(initialMap = {}) {
  let flagMap = { ...initialMap };
  let shouldFail = false;
  let envFlagCalls = 0;
  let closed = false;

  return {
    get envFlagCalls() {
      return envFlagCalls;
    },
    get closed() {
      return closed;
    },
    setFlags(nextMap) {
      flagMap = { ...nextMap };
    },
    setShouldFail(val) {
      shouldFail = Boolean(val);
    },
    async getEnvironmentFlags() {
      envFlagCalls++;
      if (shouldFail) {
        throw new Error('Simulated UI Flagsmith outage');
      }
      const snapshot = { ...flagMap };
      return {
        getFlag(name) {
          if (!Object.prototype.hasOwnProperty.call(snapshot, name)) {
            return { enabled: false, value: null, isDefault: true };
          }
          const entry = snapshot[name];
          return {
            enabled: Boolean(entry.enabled),
            value: entry.value ?? null,
            isDefault: false,
          };
        },
      };
    },
    async getExperimentFlag() {
      throw new Error('UI flag evaluation must never call getExperimentFlag()');
    },
    async trackEvent() {
      throw new Error('UI flag evaluation must never call trackEvent()');
    },
    async close() {
      closed = true;
    },
  };
}

function requestServer(server, { method = 'GET', path = '/', headers = {}, body = null }) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          'User-Agent': 'Mozilla/5.0 TestBrowser',
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {
            // HTML or redirect body
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function extractCookies(setCookieHeaders = []) {
  const jar = {};
  for (const header of setCookieHeaders) {
    const [pair] = header.split(';');
    const idx = pair.indexOf('=');
    if (idx > 0) {
      jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
    }
  }
  return jar;
}

function formatCookieHeader(jar) {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

async function withServer(appInstance, fn) {
  const server = await new Promise((resolve) => {
    const s = appInstance.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    await fn(server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runReliabilityTests() {
  console.log('====================================================');
  console.log('🛡️ DATAFLOW RELIABILITY, ISOLATION & SAFETY TESTS');
  console.log('====================================================\n');

  // 1. Assignment determinism, bot exclusion, and fallback
  await runCase('1. Assignment determinism, bot filtering, and fail-safe fallback', async () => {
    const mockSdk = createMockFlagsmith({ enableEvents: true });
    const config = getConfig({
      NODE_ENV: 'production',
      FLAGSMITH_ENVIRONMENT_KEY: 'test_env_key',
    });
    const inst = createApp({
      config,
      flagsmith: mockSdk,
      probeFlagsmith: createMockFlagsmith({ enableEvents: false }),
    });

    await withServer(inst, async (server) => {
      const botRes = await requestServer(server, {
        path: '/',
        headers: { 'User-Agent': 'Googlebot/2.1' },
      });
      assert.strictEqual(botRes.status, 200);
      assert.strictEqual(mockSdk.exposures.length, 0, 'Bot must not trigger SDK exposure');
      assert.strictEqual(inst.appStats.control.exposures + inst.appStats.variant_b.exposures, 0);

      const first = await requestServer(server, { path: '/' });
      const cookies = extractCookies(first.headers['set-cookie']);
      assert(cookies.uid, 'Visitor must receive uid cookie');
      assert.strictEqual(inst.appStats.control.exposures + inst.appStats.variant_b.exposures, 1);

      const second = await requestServer(server, {
        path: '/',
        headers: { Cookie: formatCookieHeader({ uid: cookies.uid }) },
      });
      assert.strictEqual(second.status, 200);
      assert.strictEqual(
        inst.appStats.control.exposures + inst.appStats.variant_b.exposures,
        1,
        'Reloading must not inflate session exposure count'
      );
    });

    const failingSdk = createMockFlagsmith({ failEval: true });
    const failInst = createApp({ config, flagsmith: failingSdk, probeFlagsmith: failingSdk });
    await withServer(failInst, async (server) => {
      const res = await requestServer(server, { path: '/' });
      assert.strictEqual(res.status, 200);
      assert(res.text.includes('Get Started'), 'Must fall back to Control copy');
      const cookies = extractCookies(res.headers['set-cookie']);
      const convRes = await requestServer(server, {
        method: 'POST',
        path: '/api/convert',
        headers: { Cookie: formatCookieHeader({ uid: cookies.uid }) },
      });
      assert.strictEqual(convRes.status, 400, 'Fallback without verified exposure must reject conversion');
    });
  });

  // 2. DEMO_MODE exposure & conversion isolation + production endpoint blocking
  await runCase('2. DEMO_MODE uses getIdentityFlags() without emitting events; prod blocks dev endpoints', async () => {
    const demoConfig = getConfig({
      NODE_ENV: 'development',
      DEMO_MODE: 'true',
      FLAGSMITH_ENVIRONMENT_KEY: 'test_env_key',
    });
    const sdkOpts = buildFlagsmithSdkOptions({
      environmentKey: demoConfig.environmentKey,
      sdkApiUrl: demoConfig.sdkApiUrl,
      eventsApiUrl: demoConfig.eventsApiUrl,
      enableEvents: !demoConfig.demoMode,
    });
    assert.strictEqual(sdkOpts.enableEvents, false, 'DEMO_MODE must disable SDK exposure events');

    const demoSdk = createMockFlagsmith({ enableEvents: sdkOpts.enableEvents });
    const demoProbe = createMockFlagsmith({ enableEvents: false });
    const demoInst = createApp({ config: demoConfig, flagsmith: demoSdk, probeFlagsmith: demoProbe });

    await withServer(demoInst, async (server) => {
      const visit = await requestServer(server, { path: '/' });
      const cookies = extractCookies(visit.headers['set-cookie']);
      assert.strictEqual(demoSdk.exposures.length, 0);
      assert.strictEqual(demoSdk.identityEvaluations.length, 1, 'DEMO_MODE GET / must use getIdentityFlags()');

      const conv = await requestServer(server, {
        method: 'POST',
        path: '/api/convert',
        headers: { Cookie: formatCookieHeader({ uid: cookies.uid }) },
      });
      assert.strictEqual(conv.status, 200);
      assert.strictEqual(conv.json.demoMode, true);
      assert.strictEqual(demoSdk.trackedEvents.length, 0);

      const switchRes = await requestServer(server, { path: '/api/test-variant/variant_b' });
      assert.strictEqual(switchRes.status, 302);
      assert.strictEqual(demoSdk.exposures.length, 0);
      assert(demoProbe.identityEvaluations.length >= 1, 'Candidate probing must use getIdentityFlags()');
    });

    const prodConfig = getConfig({
      NODE_ENV: 'production',
      ALLOW_TEST_ENDPOINTS: 'true',
      ENABLE_SIM: 'true',
      FLAGSMITH_ENVIRONMENT_KEY: 'test_env_key',
    });
    assert.strictEqual(prodConfig.allowDevEndpoints, false);
    assert.strictEqual(prodConfig.enableSim, false);

    const prodSdk = createMockFlagsmith({ enableEvents: true });
    const prodProbe = createMockFlagsmith({ enableEvents: false });
    const prodInst = createApp({ config: prodConfig, flagsmith: prodSdk, probeFlagsmith: prodProbe });

    await withServer(prodInst, async (server) => {
      const r1 = await requestServer(server, { path: '/api/reset-identity' });
      const r2 = await requestServer(server, { path: '/api/test-variant/variant_b' });
      const r3 = await requestServer(server, { method: 'POST', path: '/api/simulate-batch' });
      assert.strictEqual(r1.status, 403);
      assert.strictEqual(r2.status, 403);
      assert.strictEqual(r3.status, 403);
      assert.strictEqual(prodSdk.exposures.length, 0);
    });
  });

  // 3. Candidate identity probing does not emit exposures
  await runCase('3. Dev /api/test-variant uses non-emitting getIdentityFlags() (0 candidate exposures)', async () => {
    const devConfig = getConfig({
      NODE_ENV: 'development',
      DEMO_MODE: 'false',
      ALLOW_TEST_ENDPOINTS: 'true',
      FLAGSMITH_ENVIRONMENT_KEY: 'test_env_key',
    });
    const mainSdk = createMockFlagsmith({ enableEvents: true });
    const probeSdk = createMockFlagsmith({ enableEvents: false });
    const devInst = createApp({ config: devConfig, flagsmith: mainSdk, probeFlagsmith: probeSdk });

    await withServer(devInst, async (server) => {
      const res = await requestServer(server, { path: '/api/test-variant/variant_b' });
      assert.strictEqual(res.status, 302);
      assert.strictEqual(mainSdk.exposures.length, 0);
      assert(probeSdk.identityEvaluations.length >= 1);
    });
  });

  // 4. Conversion deduplication, cookie tampering protection, concurrency & error retry
  await runCase('4. Conversion deduplication (concurrent requests, forged cookies, retries)', async () => {
    const mockSdk = createMockFlagsmith({
      enableEvents: true,
      forceVariant: 'control',
      trackDelayMs: 40,
    });
    const config = getConfig({
      NODE_ENV: 'production',
      FLAGSMITH_ENVIRONMENT_KEY: 'test_env_key',
    });
    const inst = createApp({
      config,
      flagsmith: mockSdk,
      probeFlagsmith: createMockFlagsmith({ enableEvents: false }),
    });

    await withServer(inst, async (server) => {
      const forgedUid = crypto.randomUUID();
      const forgedRes = await requestServer(server, {
        method: 'POST',
        path: '/api/convert',
        headers: {
          Cookie: formatCookieHeader({ uid: forgedUid, exposed: '1', variant: 'variant_b' }),
        },
      });
      assert.strictEqual(forgedRes.status, 400);
      assert.strictEqual(mockSdk.trackedEvents.length, 0);

      const visit = await requestServer(server, { path: '/' });
      const cookies = extractCookies(visit.headers['set-cookie']);

      const concurrentResponses = await Promise.all(
        Array.from({ length: 5 }, () =>
          requestServer(server, {
            method: 'POST',
            path: '/api/convert',
            headers: {
              Cookie: formatCookieHeader({ uid: cookies.uid, variant: 'variant_b' }),
            },
          })
        )
      );

      assert.strictEqual(mockSdk.trackedEvents.length, 1);
      assert.strictEqual(inst.appStats.control.conversions, 1);
      assert.strictEqual(inst.appStats.variant_b.conversions, 0);
      assert.strictEqual(concurrentResponses.filter((r) => r.json?.deduped === false).length, 1);
      assert.strictEqual(concurrentResponses.filter((r) => r.json?.deduped === true).length, 4);

      const repeatRes = await requestServer(server, {
        method: 'POST',
        path: '/api/convert',
        headers: { Cookie: formatCookieHeader({ uid: cookies.uid }) },
      });
      assert.strictEqual(repeatRes.json.deduped, true);
      assert.strictEqual(mockSdk.trackedEvents.length, 1);
    });

    const retrySdk = createMockFlagsmith({ enableEvents: true, forceVariant: 'variant_b', failTrackOnce: true });
    const retryInst = createApp({
      config,
      flagsmith: retrySdk,
      probeFlagsmith: createMockFlagsmith({ enableEvents: false }),
    });

    await withServer(retryInst, async (server) => {
      const visit = await requestServer(server, { path: '/' });
      const cookies = extractCookies(visit.headers['set-cookie']);

      const failRes = await requestServer(server, {
        method: 'POST',
        path: '/api/convert',
        headers: { Cookie: formatCookieHeader({ uid: cookies.uid }) },
      });
      assert.strictEqual(failRes.status, 500);

      const okRes = await requestServer(server, {
        method: 'POST',
        path: '/api/convert',
        headers: { Cookie: formatCookieHeader({ uid: cookies.uid }) },
      });
      assert.strictEqual(okRes.status, 200);
      assert.strictEqual(okRes.json.deduped, false);
      assert.strictEqual(retrySdk.trackedEvents.length, 1);
    });
  });

  // 5. Experiment report generation (live API vs historical snapshot provenance)
  await runCase('5. Report generation uses live API data and clearly labels historical snapshots', async () => {
    let capturedAuthHeader = null;
    let capturedUrl = null;
    const mockFetchLive = async (url, init) => {
      capturedUrl = url;
      capturedAuthHeader = init?.headers?.Authorization;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            as_of: '2026-11-28T15:00:00Z',
            variants: [
              { name: 'Control', is_control: true, exposures: 400, conversions: 40 },
              { name: 'Start Free Trial', is_control: false, exposures: 410, conversions: 65 },
            ],
          };
        },
      };
    };

    const liveResult = await fetchAndGenerateReport({
      config: getConfig({
        FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/',
        FLAGSMITH_ENVIRONMENT_KEY: 'self_hosted_env_key',
        FLAGSMITH_API_TOKEN: 'mgmt_secret_token',
        FLAGSMITH_EXPERIMENT_ID: '42',
      }),
      fetchImpl: mockFetchLive,
      outputPath: null,
      bayesDraws: 5000,
      logger: silentLogger,
    });

    assert.strictEqual(capturedAuthHeader, 'Api-Key mgmt_secret_token');
    assert.strictEqual(
      capturedUrl,
      'http://localhost:8000/api/v1/environments/self_hosted_env_key/experiments/42/results/'
    );
    assert.strictEqual(liveResult.dataSource, 'LIVE_API');
    assert.strictEqual(liveResult.data.exposures.control, 400);
    assert.strictEqual(liveResult.data.exposures.variant_b, 410);
    assert(liveResult.reportMarkdown.includes('LIVE_API'));
    assert(!liveResult.reportMarkdown.includes('HISTORICAL SNAPSHOT'));

    const mockFetchFail = async () => ({
      ok: false,
      status: 403,
      async text() {
        return 'Forbidden';
      },
    });

    const snapshotResult = await fetchAndGenerateReport({
      config: getConfig({
        FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/',
        FLAGSMITH_ENVIRONMENT_KEY: 'self_hosted_env_key',
        FLAGSMITH_API_TOKEN: 'bad_token',
        FLAGSMITH_EXPERIMENT_ID: '42',
      }),
      fetchImpl: mockFetchFail,
      outputPath: null,
      bayesDraws: 2000,
      logger: silentLogger,
    });

    assert.strictEqual(snapshotResult.dataSource, 'HISTORICAL_SNAPSHOT');
    assert(snapshotResult.reportMarkdown.includes('HISTORICAL SNAPSHOT — NOT LIVE DATA'));
    assert(snapshotResult.reportMarkdown.includes('HTTP 403'));
  });

  // 6. Rollout decision gates (sample size, SRM, CI, dynamic winner, dry-run)
  await runCase('6. Rollout engine enforces SRM/N/CI, detects Variant B & Control winners, dry-run safe', async () => {
    const zeroBaseline = {
      control: { exposures: 0, conversions: 0 },
      variant_b: { exposures: 0, conversions: 0 },
      total: 0,
    };

    const underpowered = evaluateRolloutDecision({
      cumControlN: 200,
      cumControlK: 20,
      cumVariantN: 200,
      cumVariantK: 60,
      baseline: zeroBaseline,
      minSample: 2064,
      bayesDraws: 5000,
    });
    assert.strictEqual(underpowered.eligible, false);
    assert.strictEqual(underpowered.blockedBy, 'SAMPLE_SIZE');

    const srmFailed = evaluateRolloutDecision({
      cumControlN: 1500,
      cumControlK: 150,
      cumVariantN: 700,
      cumVariantK: 210,
      baseline: zeroBaseline,
      minSample: 2064,
      bayesDraws: 5000,
    });
    assert.strictEqual(srmFailed.eligible, false);
    assert.strictEqual(srmFailed.blockedBy, 'SRM');

    const inconclusive = evaluateRolloutDecision({
      cumControlN: 1100,
      cumControlK: 110,
      cumVariantN: 1100,
      cumVariantK: 115,
      baseline: zeroBaseline,
      minSample: 2064,
      bayesDraws: 5000,
    });
    assert.strictEqual(inconclusive.eligible, false);
    assert.strictEqual(inconclusive.blockedBy, 'STATISTICAL_SIGNIFICANCE');

    const variantWin = evaluateRolloutDecision({
      cumControlN: 1100,
      cumControlK: 110,
      cumVariantN: 1100,
      cumVariantK: 198,
      baseline: zeroBaseline,
      minSample: 2064,
      bayesDraws: 10000,
    });
    assert.strictEqual(variantWin.eligible, true);
    assert.strictEqual(variantWin.winner.key, 'variant_b');

    const controlWin = evaluateRolloutDecision({
      cumControlN: 1100,
      cumControlK: 200,
      cumVariantN: 1100,
      cumVariantK: 110,
      baseline: zeroBaseline,
      minSample: 2064,
      bayesDraws: 10000,
    });
    assert.strictEqual(controlWin.eligible, true);
    assert.strictEqual(controlWin.winner.key, 'control');

    let fetchCalled = 0;
    const dryLogs = [];
    const dryRes = await runRolloutDecisionPipeline({
      config: getConfig({
        FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/',
        FLAGSMITH_ENVIRONMENT_KEY: 'env_key',
        FLAGSMITH_API_TOKEN: 'mgmt_token',
        FLAGSMITH_EXPERIMENT_ID: '77',
      }),
      dryRun: true,
      noBaseline: true,
      cumControlN: 1100,
      cumControlK: 110,
      cumVariantN: 1100,
      cumVariantK: 198,
      bayesDraws: 5000,
      fetchImpl: async () => {
        fetchCalled++;
        throw new Error('Must not be called in dry-run');
      },
      logger: { log: (m) => dryLogs.push(m), error: (m) => dryLogs.push(m) },
    });
    assert.strictEqual(dryRes.status, 'DRY_RUN_ELIGIBLE');
    assert.strictEqual(fetchCalled, 0);
    assert(dryLogs.some((line) => line.includes('Variant B')));
  });

  // 7. Self-hosted Flagsmith config: api/v1/ vs api/, eventProcessorConfig.eventsApiUrl & cloud-leak prevention
  await runCase('7. Self-hosted config uses /api/v1/ for flags, /api/ for events, and blocks Cloud leakage', async () => {
    const defaultCfg = getConfig({});
    assert.strictEqual(defaultCfg.port, 5000, 'Default port must be 5000');
    assert.strictEqual(defaultCfg.experimentId, null, 'Experiment ID must not be hardcoded');
    assert.strictEqual(defaultCfg.eventsApiUrl, undefined, 'Cloud default uses SDK built-in events URL');

    assert.strictEqual(
      deriveSelfHostedEventsApiUrl('http://localhost:8000/api/v1/'),
      'http://localhost:8000/api/'
    );
    assert.strictEqual(
      deriveSelfHostedEventsApiUrl('http://localhost:8000/api/v1'),
      'http://localhost:8000/api/'
    );
    assert.strictEqual(
      deriveSelfHostedEventsApiUrl('http://localhost:8000/api/'),
      'http://localhost:8000/api/'
    );

    const selfHostedCfg = getConfig({
      PORT: '5000',
      FLAGSMITH_ENVIRONMENT_KEY: 'local_env_key',
      FLAGSMITH_API_URL: 'http://localhost:8000/api/v1',
      FLAGSMITH_EXPERIMENT_ID: '12',
    });
    assert.strictEqual(selfHostedCfg.managementApiUrl, 'http://localhost:8000/api/v1/');
    assert.strictEqual(selfHostedCfg.sdkApiUrl, 'http://localhost:8000/api/v1/');
    assert.strictEqual(selfHostedCfg.eventsApiUrl, 'http://localhost:8000/api/');
    assert.strictEqual(selfHostedCfg.experimentId, 12);

    const explicitCfg = getConfig({
      FLAGSMITH_ENVIRONMENT_KEY: 'local_env_key',
      FLAGSMITH_SDK_API_URL: 'http://localhost:8000/api/v1/',
      FLAGSMITH_EVENTS_API_URL: 'http://localhost:8000/api',
    });
    assert.strictEqual(explicitCfg.eventsApiUrl, 'http://localhost:8000/api/');

    const sdkOpts = buildFlagsmithSdkOptions({
      environmentKey: selfHostedCfg.environmentKey,
      sdkApiUrl: selfHostedCfg.sdkApiUrl,
      enableEvents: true,
    });
    assert.deepStrictEqual(sdkOpts, {
      environmentKey: 'local_env_key',
      enableEvents: true,
      apiUrl: 'http://localhost:8000/api/v1/',
      eventProcessorConfig: { eventsApiUrl: 'http://localhost:8000/api/' },
    });

    assert.throws(
      () =>
        getConfig({
          FLAGSMITH_SDK_API_URL: 'http://localhost:8000/api/v1/',
          FLAGSMITH_EVENTS_API_URL: 'https://events.flagsmith.com/api/',
        }),
      /Flagsmith Cloud/
    );
    assert.throws(
      () =>
        buildFlagsmithSdkOptions({
          environmentKey: 'local_env_key',
          sdkApiUrl: 'http://localhost:8000/api/v1/',
          eventsApiUrl: 'https://api.flagsmith.com/api/',
          enableEvents: true,
        }),
      /Flagsmith Cloud/
    );
  });

  // 8. Rollout ZERO_BASELINE=true, non-live data blocking & disabled mutation safety
  await runCase('8. Auto-rollout honours ZERO_BASELINE=true, blocks manual/synthetic mutations, keeps PATCH disabled', async () => {
    assert.strictEqual(ROLLOUT_MUTATION_ENABLED, false, 'Actual mutation must remain disabled');

    const zeroBaseCfg = getConfig({
      ZERO_BASELINE: 'true',
      FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/',
      FLAGSMITH_ENVIRONMENT_KEY: 'local_env_key',
      FLAGSMITH_API_TOKEN: 'mgmt_token',
      FLAGSMITH_EXPERIMENT_ID: '12',
    });
    const zeroDry = await runRolloutDecisionPipeline({
      config: zeroBaseCfg,
      dryRun: true,
      cumControlN: 1050,
      cumControlK: 105,
      cumVariantN: 1050,
      cumVariantK: 190,
      bayesDraws: 5000,
      logger: silentLogger,
    });
    assert.strictEqual(zeroDry.status, 'DRY_RUN_ELIGIBLE');
    assert.strictEqual(zeroDry.decision.totalOrganicExposures, 2100);

    const cloudCfg = getConfig({
      ZERO_BASELINE: 'false',
      FLAGSMITH_ENVIRONMENT_KEY: 'cloud_env_key',
      FLAGSMITH_API_TOKEN: 'mgmt_token',
      FLAGSMITH_EXPERIMENT_ID: '1457',
    });
    const cloudDry = await runRolloutDecisionPipeline({
      config: cloudCfg,
      dryRun: true,
      cumControlN: 1050,
      cumControlK: 105,
      cumVariantN: 1050,
      cumVariantK: 190,
      bayesDraws: 5000,
      logger: silentLogger,
    });
    assert.strictEqual(cloudDry.decision.totalOrganicExposures, 2100 - 214);
    assert.strictEqual(cloudDry.status, 'BLOCKED');
    assert.strictEqual(cloudDry.decision.blockedBy, 'SAMPLE_SIZE');

    let patchCalls = 0;
    const manualBlocked = await runRolloutDecisionPipeline({
      config: zeroBaseCfg,
      dryRun: false,
      cumControlN: 1100,
      cumControlK: 110,
      cumVariantN: 1100,
      cumVariantK: 200,
      bayesDraws: 5000,
      promptApprovalImpl: async () => 'yes',
      fetchImpl: async () => {
        patchCalls++;
        return { ok: true, status: 200, async json() { return {}; } };
      },
      logger: silentLogger,
    });
    assert.strictEqual(manualBlocked.status, 'BLOCKED_NON_LIVE_DATA');
    assert.strictEqual(manualBlocked.dataOrigin, 'MANUAL');
    assert.strictEqual(patchCalls, 0);

    const liveMockFetch = async (_url, init) => {
      if (init?.method === 'PATCH') {
        patchCalls++;
        throw new Error('PATCH must never be called while ROLLOUT_MUTATION_ENABLED is false');
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            variants: [
              { name: 'Control', is_control: true, exposures: 1100, conversions: 110 },
              { name: 'Start Free Trial', is_control: false, exposures: 1100, conversions: 200 },
            ],
          };
        },
      };
    };

    const aborted = await runRolloutDecisionPipeline({
      config: zeroBaseCfg,
      dryRun: false,
      fromApi: true,
      bayesDraws: 5000,
      promptApprovalImpl: async () => 'no',
      fetchImpl: liveMockFetch,
      logger: silentLogger,
    });
    assert.strictEqual(aborted.status, 'ABORTED_BY_HUMAN');
    assert.strictEqual(patchCalls, 0);

    const disabledRes = await runRolloutDecisionPipeline({
      config: zeroBaseCfg,
      dryRun: false,
      fromApi: true,
      bayesDraws: 5000,
      promptApprovalImpl: async () => 'yes',
      fetchImpl: liveMockFetch,
      logger: silentLogger,
    });
    assert.strictEqual(disabledRes.status, 'MUTATION_DISABLED');
    assert.strictEqual(disabledRes.mutation.ok, false);
    assert.strictEqual(disabledRes.mutation.disabled, true);
    assert.strictEqual(patchCalls, 0);

    const directMut = await executeRolloutMutation({
      managementApiUrl: 'http://localhost:8000/api/v1/',
      environmentKey: 'local_env_key',
      apiToken: 'mgmt_token',
      experimentId: 12,
      winnerKey: 'variant_b',
    });
    assert.strictEqual(directMut.ok, false);
    assert.strictEqual(directMut.disabled, true);
  });

  // 9. simulate-realistic.js safety, local-env restriction, enrollment gating, validation & flush
  await runCase('9. simulate-realistic.js enforces local env, user count validation, enrollment-only counts & flush', async () => {
    assert.throws(() => parseSimulationOptions(['--users=0', '--confirm-simulate'], {}), RangeError);
    assert.throws(() => parseSimulationOptions(['--users=-10', '--confirm-simulate'], {}), RangeError);
    assert.throws(() => parseSimulationOptions(['--users=abc', '--confirm-simulate'], {}), RangeError);
    assert.throws(() => parseSimulationOptions(['--users=99999', '--confirm-simulate'], {}), RangeError);

    await assert.rejects(
      () =>
        simulateRealisticTraffic({
          config: getConfig({
            NODE_ENV: 'development',
            FLAGSMITH_API_URL: 'https://api.flagsmith.com/api/v1/',
            FLAGSMITH_LOCAL_TEST_ENVIRONMENT_KEY: 'local_test_key',
          }),
          confirmed: true,
          totalUsers: 10,
          logger: silentLogger,
        }),
      /local Flagsmith instance/
    );

    await assert.rejects(
      () =>
        simulateRealisticTraffic({
          config: getConfig({
            NODE_ENV: 'production',
            FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/',
            FLAGSMITH_LOCAL_TEST_ENVIRONMENT_KEY: 'local_test_key',
          }),
          confirmed: true,
          totalUsers: 10,
          logger: silentLogger,
        }),
      /disabled by default/
    );

    await assert.rejects(
      () =>
        simulateRealisticTraffic({
          config: getConfig({
            NODE_ENV: 'development',
            FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/',
            FLAGSMITH_ENVIRONMENT_KEY: 'prod_key_should_not_be_used',
            FLAGSMITH_LOCAL_TEST_ENVIRONMENT_KEY: 'your_local_test_environment_key',
          }),
          confirmed: true,
          totalUsers: 10,
          logger: silentLogger,
        }),
      /FLAGSMITH_LOCAL_TEST_ENVIRONMENT_KEY/
    );

    const localCfg = getConfig({
      NODE_ENV: 'development',
      FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/',
      FLAGSMITH_LOCAL_TEST_ENVIRONMENT_KEY: 'local_test_env_key_123',
    });

    const simSdk = createMockFlagsmith({
      enableEvents: true,
      enrollPredicate: (idx) => idx % 2 === 0,
    });

    const simResult = await simulateRealisticTraffic({
      config: localCfg,
      confirmed: true,
      totalUsers: 10,
      flagsmith: simSdk,
      logger: silentLogger,
    });

    assert.strictEqual(simResult.isSimulated, true);
    assert.strictEqual(simResult.trafficType, 'synthetic');
    assert.strictEqual(simResult.sdkOptions.apiUrl, 'http://localhost:8000/api/v1/');
    assert.strictEqual(simResult.sdkOptions.eventProcessorConfig.eventsApiUrl, 'http://localhost:8000/api/');
    assert.strictEqual(simResult.sdkOptions.environmentKey, 'local_test_env_key_123');
    assert.strictEqual(
      simResult.stats.control.exposures + simResult.stats.variant_b.exposures,
      5,
      'Only the 5 enrolled identities may be counted'
    );
    assert.strictEqual(simResult.stats.unenrolled, 5, 'Unenrolled identities must be tracked separately');
    assert.strictEqual(simSdk.closed, true, 'SDK buffers must be flushed via close() before exit');

    for (const ev of simSdk.trackedEvents) {
      assert(ev.payload.identifier.startsWith('sim_realistic_'), 'Simulated ID must carry synthetic prefix');
      assert.strictEqual(ev.payload.traits.is_simulated, true);
      assert.strictEqual(ev.payload.traits.traffic_type, 'synthetic');
    }
  });

  // 10. SDK v9.5.0 contract: getExperimentFlag() throws with enableEvents=false; DEMO_MODE simulations use getIdentityFlags()
  await runCase('10. SDK v9.5.0 non-emitting contract across mock, /api/simulate-batch, simulate.js & simulate-realistic.js', async () => {
    const disabledSdk = createMockFlagsmith({ enableEvents: false });

    await assert.rejects(
      () => disabledSdk.getExperimentFlag('button_copy_test', 'user-1'),
      /enableEvents=false/
    );

    const idFlags = await disabledSdk.getIdentityFlags('user-1');
    const expFlag = idFlags.getFlag('button_copy_test');
    assert.strictEqual(expFlag.enabled, true);
    assert.strictEqual(expFlag.experiment.inExperiment, true);
    assert.strictEqual(disabledSdk.exposures.length, 0);

    const missingFlag = idFlags.getFlag('non_existent_flag_xyz');
    assert.strictEqual(missingFlag.enabled, false);
    assert.strictEqual(missingFlag.value, null);
    assert.strictEqual(missingFlag.isDefault, true);
    assert.strictEqual(Boolean(missingFlag.experiment?.inExperiment), false);

    const demoSimConfig = getConfig({
      NODE_ENV: 'development',
      DEMO_MODE: 'true',
      ENABLE_SIM: 'true',
      FLAGSMITH_ENVIRONMENT_KEY: 'test_env_key',
    });
    const demoMain = createMockFlagsmith({ enableEvents: false });
    const demoProbe = createMockFlagsmith({ enableEvents: false });
    const demoApp = createApp({ config: demoSimConfig, flagsmith: demoMain, probeFlagsmith: demoProbe });

    await withServer(demoApp, async (server) => {
      const simRes = await requestServer(server, {
        method: 'POST',
        path: '/api/simulate-batch',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 6 }),
      });
      assert.strictEqual(simRes.status, 200);
      assert.strictEqual(simRes.json.ok, true);
      assert.strictEqual(simRes.json.errors, 0);
      assert.strictEqual(
        simRes.json.simulatedControl.exposures + simRes.json.simulatedVariant.exposures,
        6
      );
      assert.strictEqual(demoProbe.identityEvaluations.length, 6);
      assert.strictEqual(demoProbe.exposures.length, 0);
      assert.strictEqual(demoProbe.trackedEvents.length, 0);
    });

    const simDemoSdk = createMockFlagsmith({ enableEvents: false });
    const simDemoRes = await runSimulation({
      config: getConfig({
        NODE_ENV: 'development',
        DEMO_MODE: 'true',
        FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/',
        FLAGSMITH_ENVIRONMENT_KEY: 'local_env_key',
      }),
      confirmed: true,
      totalUsers: 8,
      flagsmith: simDemoSdk,
      logger: silentLogger,
    });
    assert.strictEqual(simDemoRes.stats.errors, 0);
    assert.strictEqual(simDemoRes.stats.control.exposures + simDemoRes.stats.variant_b.exposures, 8);
    assert.strictEqual(simDemoSdk.identityEvaluations.length, 8);
    assert.strictEqual(simDemoSdk.exposures.length, 0);
    assert.strictEqual(simDemoSdk.trackedEvents.length, 0);
    assert.strictEqual(simDemoSdk.closed, true);

    const realisticDemoSdk = createMockFlagsmith({ enableEvents: false });
    const realisticDemoRes = await simulateRealisticTraffic({
      config: getConfig({
        NODE_ENV: 'development',
        DEMO_MODE: 'true',
        FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/',
        FLAGSMITH_LOCAL_TEST_ENVIRONMENT_KEY: 'local_test_env_key_123',
      }),
      confirmed: true,
      totalUsers: 6,
      flagsmith: realisticDemoSdk,
      logger: silentLogger,
    });
    assert.strictEqual(realisticDemoRes.stats.errors, 0);
    assert.strictEqual(
      realisticDemoRes.stats.control.exposures + realisticDemoRes.stats.variant_b.exposures,
      6
    );
    assert.strictEqual(realisticDemoSdk.identityEvaluations.length, 6);
    assert.strictEqual(realisticDemoSdk.exposures.length, 0);
    assert.strictEqual(realisticDemoSdk.trackedEvents.length, 0);
    assert.strictEqual(realisticDemoSdk.closed, true);
  });

  // 11. UI flag mapping, safe defaults & strict colour validation
  await runCase('11. UI flag mapping, safe defaults, named/hex colours & invalid colour rejection', async () => {
    // Missing flags (DefaultFlag with isDefault=true) must preserve safe defaults
    const emptyFlags = {
      getFlag: () => ({ enabled: false, value: null, isDefault: true }),
    };
    assert.deepStrictEqual(mapUiFlags(emptyFlags), DEFAULT_UI_FLAGS);

    // Explicit flag overrides map accurately
    const mockUiSdk = createMockUiFlagsmith({
      dark_mode: { enabled: false, value: null },
      announcement_banner: { enabled: true, value: '  Phase 2 rollout live!  ' },
      analytics_panel: { enabled: false, value: null },
      accent_color: { enabled: true, value: 'cyan' },
      chat_widget: { enabled: true, value: null },
    });
    const envFlags = await mockUiSdk.getEnvironmentFlags();
    const mapped = mapUiFlags(envFlags);
    assert.strictEqual(mapped.dark_mode, false);
    assert.strictEqual(mapped.announcement_banner, true);
    assert.strictEqual(mapped.announcement_text, 'Phase 2 rollout live!');
    assert.strictEqual(mapped.analytics_panel, false);
    assert.strictEqual(mapped.accent_color, '#06b6d4');
    assert.strictEqual(mapped.chat_widget, true);

    // Valid named and hex colours
    assert.strictEqual(validateAccentColor('green'), '#22c55e');
    assert.strictEqual(validateAccentColor('BLUE'), '#3b82f6');
    assert.strictEqual(validateAccentColor('red'), '#ef4444');
    assert.strictEqual(validateAccentColor('purple'), '#8b5cf6');
    assert.strictEqual(validateAccentColor('#0f8'), '#00ff88');
    assert.strictEqual(validateAccentColor('#1D4ED8'), '#1d4ed8');

    // Invalid / malicious colours must fall back to default #8b5cf6
    assert.strictEqual(validateAccentColor('red; background:url(javascript:alert(1))'), DEFAULT_ACCENT_COLOR);
    assert.strictEqual(validateAccentColor('expression(alert(1))'), DEFAULT_ACCENT_COLOR);
    assert.strictEqual(validateAccentColor('#12345'), DEFAULT_ACCENT_COLOR);
    assert.strictEqual(validateAccentColor('#zzzzzz'), DEFAULT_ACCENT_COLOR);
    assert.strictEqual(validateAccentColor('not-a-real-color'), DEFAULT_ACCENT_COLOR);
    assert.strictEqual(validateAccentColor(''), DEFAULT_ACCENT_COLOR);
    assert.strictEqual(validateAccentColor(null), DEFAULT_ACCENT_COLOR);
  });

  // 12. Strict environment isolation & refusal of experiment-key / cloud fallbacks
  await runCase('12. UI client never falls back to experiment key or Flagsmith Cloud and disables events', async () => {
    // Missing FLAGSMITH_UI_ENVIRONMENT_KEY must NOT fall back to FLAGSMITH_ENVIRONMENT_KEY
    const missingUiKeyCfg = getConfig({
      FLAGSMITH_ENVIRONMENT_KEY: 'experiment_sandbox_key',
      FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/',
    });
    assert.strictEqual(missingUiKeyCfg.uiEnvironmentKey, '');
    const unconfiguredSvc = createUiFlagsService({ config: missingUiKeyCfg, logger: silentLogger });
    assert.strictEqual(unconfiguredSvc.isConfigured(), false);
    const defaultRes = await unconfiguredSvc.getUiFlags();
    assert.strictEqual(defaultRes.ok, false);
    assert.strictEqual(defaultRes.source, 'default');
    assert.deepStrictEqual(defaultRes.flags, DEFAULT_UI_FLAGS);

    // Identical UI key and experiment key must be refused to preserve strict isolation
    const sharedKeyCfg = getConfig({
      FLAGSMITH_ENVIRONMENT_KEY: 'same_key_123',
      FLAGSMITH_UI_ENVIRONMENT_KEY: 'same_key_123',
      FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/',
    });
    const sharedSvc = createUiFlagsService({ config: sharedKeyCfg, logger: silentLogger });
    assert.strictEqual(sharedSvc.isConfigured(), false);

    // Cloud API URL must be refused for UI client (no cloud fallback)
    const cloudCfg = getConfig({
      FLAGSMITH_ENVIRONMENT_KEY: 'experiment_sandbox_key',
      FLAGSMITH_UI_ENVIRONMENT_KEY: 'dataflow_dev_ui_key',
      FLAGSMITH_API_URL: 'https://api.flagsmith.com/api/v1/',
    });
    const cloudSvc = createUiFlagsService({ config: cloudCfg, logger: silentLogger });
    assert.strictEqual(cloudSvc.isConfigured(), false);

    // Distinct self-hosted UI key initializes with enableEvents: false and self-hosted apiUrl
    const validUiCfg = getConfig({
      FLAGSMITH_ENVIRONMENT_KEY: 'experiment_sandbox_key',
      FLAGSMITH_UI_ENVIRONMENT_KEY: 'dataflow_dev_ui_key',
      FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/',
    });
    const validSvc = createUiFlagsService({ config: validUiCfg, logger: silentLogger });
    assert.strictEqual(validSvc.isConfigured(), true);
    assert.deepStrictEqual(validSvc.getSdkOptions(), {
      environmentKey: 'dataflow_dev_ui_key',
      enableEvents: false,
      apiUrl: 'http://localhost:8000/api/v1/',
    });
    await validSvc.close();
  });

  // 13. UI SDK failure handling & preservation of last known valid UI state
  await runCase('13. UI service preserves last known valid state on temporary SDK failure and defaults initially', async () => {
    const uiSdk = createMockUiFlagsmith({
      dark_mode: { enabled: false, value: null },
      announcement_banner: { enabled: true, value: 'Live banner' },
      analytics_panel: { enabled: true, value: null },
      accent_color: { enabled: true, value: 'green' },
      chat_widget: { enabled: true, value: null },
    });
    const svc = createUiFlagsService({
      config: getConfig({ FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/' }),
      flagsmith: uiSdk,
      logger: silentLogger,
    });

    // Failure before any valid fetch -> safe defaults
    uiSdk.setShouldFail(true);
    const initialFail = await svc.getUiFlags();
    assert.strictEqual(initialFail.ok, false);
    assert.strictEqual(initialFail.source, 'default');
    assert.deepStrictEqual(initialFail.flags, DEFAULT_UI_FLAGS);

    // Live fetch succeeds -> updates state
    uiSdk.setShouldFail(false);
    const live = await svc.getUiFlags();
    assert.strictEqual(live.ok, true);
    assert.strictEqual(live.source, 'live');
    assert.strictEqual(live.flags.dark_mode, false);
    assert.strictEqual(live.flags.accent_color, '#22c55e');
    assert.strictEqual(live.flags.chat_widget, true);

    // Subsequent temporary SDK failure -> preserves last known valid UI state
    uiSdk.setShouldFail(true);
    const cached = await svc.getUiFlags();
    assert.strictEqual(cached.ok, false);
    assert.strictEqual(cached.source, 'cached');
    assert.strictEqual(cached.flags.dark_mode, false);
    assert.strictEqual(cached.flags.accent_color, '#22c55e');
    assert.strictEqual(cached.flags.chat_widget, true);
    assert.strictEqual(cached.flags.announcement_text, 'Live banner');
  });

  // 14. GET /api/ui-flags sanitization & zero experiment telemetry contamination
  await runCase('14. GET /api/ui-flags returns sanitized flags only and never emits experiment telemetry', async () => {
    const expKey = 'secret_exp_sandbox_key_999';
    const uiKey = 'secret_ui_dev_key_888';
    const mgmtToken = 'secret_mgmt_token_777';

    const expSdk = createMockFlagsmith({ enableEvents: true, forceVariant: 'variant_b' });
    const uiSdk = createMockUiFlagsmith({
      dark_mode: { enabled: false, value: null },
      announcement_banner: { enabled: true, value: 'Demo Banner' },
      analytics_panel: { enabled: false, value: null },
      accent_color: { enabled: true, value: 'blue' },
      chat_widget: { enabled: true, value: null },
    });

    const config = getConfig({
      NODE_ENV: 'production',
      FLAGSMITH_ENVIRONMENT_KEY: expKey,
      FLAGSMITH_UI_ENVIRONMENT_KEY: uiKey,
      FLAGSMITH_API_TOKEN: mgmtToken,
      FLAGSMITH_API_URL: 'http://localhost:8000/api/v1/',
    });

    const inst = createApp({
      config,
      flagsmith: expSdk,
      probeFlagsmith: createMockFlagsmith({ enableEvents: false }),
      uiFlagsmith: uiSdk,
    });

    await withServer(inst, async (server) => {
      // Poll /api/ui-flags 3 times before any visitor arrives
      for (let i = 0; i < 3; i++) {
        const res = await requestServer(server, { path: '/api/ui-flags' });
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.json.ok, true);
        assert.strictEqual(res.json.source, 'live');
        assert.strictEqual(res.json.flags.dark_mode, false);
        assert.strictEqual(res.json.flags.announcement_banner, true);
        assert.strictEqual(res.json.flags.announcement_text, 'Demo Banner');
        assert.strictEqual(res.json.flags.analytics_panel, false);
        assert.strictEqual(res.json.flags.accent_color, '#3b82f6');
        assert.strictEqual(res.json.flags.chat_widget, true);

        // Response must never leak credentials, environment keys, or tokens
        assert(!res.text.includes(expKey), 'Response must not expose experiment key');
        assert(!res.text.includes(uiKey), 'Response must not expose UI environment key');
        assert(!res.text.includes(mgmtToken), 'Response must not expose management token');
      }

      // Zero experiment exposures, conversions, or session stats from UI polling
      assert.strictEqual(uiSdk.envFlagCalls, 3);
      assert.strictEqual(expSdk.exposures.length, 0);
      assert.strictEqual(expSdk.trackedEvents.length, 0);
      assert.strictEqual(inst.appStats.control.exposures + inst.appStats.variant_b.exposures, 0);

      // SSR page render applies UI flags while preserving assigned CTA wording ("Start Free Trial")
      const pageRes = await requestServer(server, { path: '/' });
      assert.strictEqual(pageRes.status, 200);
      assert(pageRes.text.includes('data-theme="light"'), 'SSR must reflect dark_mode=false');
      assert(pageRes.text.includes('--primary: #3b82f6'), 'SSR must reflect accent_color=blue');
      assert(pageRes.text.includes('Start Free Trial'), 'Assigned experiment CTA copy must remain intact');
      assert.strictEqual(expSdk.exposures.length, 1, 'Exactly one experiment exposure for the page visit');

      // Additional UI poll must not add exposures or alter conversions
      const postPoll = await requestServer(server, { path: '/api/ui-flags' });
      assert.strictEqual(postPoll.status, 200);
      assert.strictEqual(expSdk.exposures.length, 1);
      assert.strictEqual(expSdk.trackedEvents.length, 0);
    });

    await inst.closeClients();
    assert.strictEqual(uiSdk.closed, true, 'UI Flagsmith client must close cleanly on shutdown');
  });

  console.log('\n====================================================');
  console.log(
    `SUMMARY: PASSED: ${results.passed} | FAILED: ${results.failed} | SKIPPED: ${results.skipped}`
  );
  console.log('====================================================');

  if (results.failed > 0) {
    process.exit(1);
  }
}

runReliabilityTests().catch((err) => {
  console.error('Fatal reliability test error:', err);
  process.exit(1);
});
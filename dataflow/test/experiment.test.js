require('dotenv').config();
const assert = require('assert');
const { Flagsmith } = require('@flagsmith/nodejs');
const { calculateSRM, exactBinomialProb } = require('../scripts/srm-check');
const {
  computeBayesianPosterior,
  SNAPSHOT_1,
  SNAPSHOT_2,
  AMENDMENT_2_INTERNAL_TESTS,
  EFFECTIVE_BASELINE,
} = require('../scripts/real-only-report');
const { getConfig, buildFlagsmithSdkOptions } = require('../lib/flagsmith-config');

const results = { passed: 0, failed: 0, skipped: 0 };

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

async function runTestSuite() {
  console.log('====================================================');
  console.log('🧪 EXPERIMENT RIGOR & VALIDITY TEST SUITE');
  console.log('====================================================\n');

  const config = getConfig(process.env);
  const runLiveTests = process.env.RUN_LIVE_TESTS === 'true';

  // Live client only initializes when explicitly opted in via RUN_LIVE_TESTS=true
  // and ALWAYS uses enableEvents: false with getIdentityFlags() + getFlag()
  // so test runs never pollute experiment telemetry.
  let liveFlagsmith = null;
  if (runLiveTests && config.environmentKey) {
    liveFlagsmith = new Flagsmith(
      buildFlagsmithSdkOptions({
        environmentKey: config.environmentKey,
        sdkApiUrl: config.sdkApiUrl,
        eventsApiUrl: config.eventsApiUrl,
        enableEvents: false,
      })
    );
  }

  await runCase('TEST 1: Live Assignment Determinism (non-emitting, opt-in via RUN_LIVE_TESTS=true)', async () => {
    if (!runLiveTests) {
      return { skipped: true, reason: 'Offline mode (set RUN_LIVE_TESTS=true to run against Flagsmith)' };
    }
    if (!liveFlagsmith) {
      return { skipped: true, reason: 'FLAGSMITH_ENVIRONMENT_KEY not set' };
    }

    const testId = `stability_test_${Date.now()}`;
    const firstFlags = await liveFlagsmith.getIdentityFlags(testId);
    const secondFlags = await liveFlagsmith.getIdentityFlags(testId);
    const thirdFlags = await liveFlagsmith.getIdentityFlags(testId);

    const firstEval = firstFlags.getFlag(config.experimentFlag);
    const secondEval = secondFlags.getFlag(config.experimentFlag);
    const thirdEval = thirdFlags.getFlag(config.experimentFlag);

    assert.strictEqual(firstEval.enabled, true, 'Real experiment flag must be enabled');
    assert.strictEqual(
      Boolean(firstEval.experiment?.inExperiment),
      true,
      'Identity must be enrolled in the experiment (experiment.inExperiment === true)'
    );
    assert.strictEqual(firstEval.value, secondEval.value, 'Second evaluation value must match first');
    assert.strictEqual(secondEval.value, thirdEval.value, 'Third evaluation value must match second');
    assert.strictEqual(firstEval.variant, secondEval.variant, 'Second evaluation variant must match first');
    assert.strictEqual(secondEval.variant, thirdEval.variant, 'Third evaluation variant must match second');
  });

  await runCase('TEST 2: SRM Mathematical Validation (Chi-Square & Exact Binomial)', async () => {
    const balancedResult = calculateSRM(500, 500, 0.5);
    assert.strictEqual(balancedResult.srmDetected, false, '500 vs 500 must not trigger SRM');
    assert.strictEqual(balancedResult.chiSquare, 0, 'Chi-square of 500 vs 500 must be 0');
    assert.strictEqual(balancedResult.isAsymptoticallyValid, true);

    const skewedResult = calculateSRM(700, 300, 0.5);
    assert.strictEqual(skewedResult.srmDetected, true, '700 vs 300 must trigger SRM');
    assert(skewedResult.pValue < 0.0001, 'p-value should be extremely small');

    const smallSample = calculateSRM(9, 0, 0.85);
    assert.strictEqual(smallSample.isAsymptoticallyValid, false, 'E_variant < 5 must flag invalid asymptotics');

    const exactP = exactBinomialProb(9, 0, 0.15);
    assert(Math.abs(exactP - 0.2316) < 0.001, 'Exact binomial P(X=0 | N=9, p=0.15) must be ~23.16%');
  });

  await runCase('TEST 3: Live Fail-Safe Missing Flag Behavior (non-emitting, opt-in via RUN_LIVE_TESTS=true)', async () => {
    if (!runLiveTests) {
      return { skipped: true, reason: 'Offline mode (set RUN_LIVE_TESTS=true to run against Flagsmith)' };
    }
    if (!liveFlagsmith) {
      return { skipped: true, reason: 'FLAGSMITH_ENVIRONMENT_KEY not set' };
    }

    const identityFlags = await liveFlagsmith.getIdentityFlags(`fallback_test_${Date.now()}`);
    const fallbackFlag = identityFlags.getFlag('non_existent_flag_xyz');

    // @flagsmith/nodejs returns a DefaultFlag ({ enabled: false, value: null, isDefault: true })
    // when the feature is absent and no custom defaultFlagHandler is configured.
    assert(
      fallbackFlag && typeof fallbackFlag === 'object',
      'getFlag() must return a DefaultFlag object for missing flags'
    );
    assert.strictEqual(fallbackFlag.enabled, false, 'Non-existent flag must be disabled by default');
    assert.strictEqual(fallbackFlag.value ?? null, null, 'Non-existent flag value must be null by default');
    assert.strictEqual(fallbackFlag.isDefault, true, 'Non-existent flag must set isDefault=true');
    assert.strictEqual(
      Boolean(fallbackFlag.experiment?.inExperiment),
      false,
      'Non-existent flag must not be enrolled in an experiment'
    );
  });

  await runCase('TEST 4: Real-Traffic Dual-Snapshot Baseline & Bayesian Posterior', async () => {
    assert.strictEqual(SNAPSHOT_1.control.exposures, 107, 'Snapshot 1 Control exposures must be 107');
    assert.strictEqual(SNAPSHOT_1.variant_b.exposures, 94, 'Snapshot 1 Variant B exposures must be 94');
    assert.strictEqual(SNAPSHOT_2.control.exposures, 116, 'Snapshot 2 Control exposures must be 116');
    assert.strictEqual(SNAPSHOT_2.variant_b.exposures, 94, 'Snapshot 2 Variant B exposures must be 94');
    assert.strictEqual(AMENDMENT_2_INTERNAL_TESTS.control.exposures, 4);
    assert.strictEqual(AMENDMENT_2_INTERNAL_TESTS.control.conversions, 3);
    assert.strictEqual(EFFECTIVE_BASELINE.control.exposures, 120);
    assert.strictEqual(EFFECTIVE_BASELINE.control.conversions, 76);
    assert.strictEqual(EFFECTIVE_BASELINE.total, 214);

    const testPosterior = computeBayesianPosterior(10, 2, 10, 4, 2000);
    assert.strictEqual(testPosterior.isPriorOnly, false, 'Sample with exposures is not prior only');
    assert(testPosterior.relativeLift.ciLow95 < testPosterior.relativeLift.ciHigh95);
    assert(testPosterior.absoluteDifference.ciLow95 < testPosterior.absoluteDifference.ciHigh95);
    assert(testPosterior.chanceToWin.variant_b > 0 && testPosterior.chanceToWin.variant_b < 1);

    const priorOnlyTest = computeBayesianPosterior(0, 0, 0, 0, 100);
    assert.strictEqual(priorOnlyTest.isPriorOnly, true, 'Zero exposures must be flagged as prior only');
  });

  await runCase('TEST 5: Sunday Checkpoint Baseline Subtraction Logic', async () => {
    const mockCumControlN = 180;
    const mockCumControlK = 85;
    const mockCumVariantN = 150;
    const mockCumVariantK = 70;
    const organicNc = Math.max(0, mockCumControlN - EFFECTIVE_BASELINE.control.exposures);
    const organicKc = Math.max(0, mockCumControlK - EFFECTIVE_BASELINE.control.conversions);
    const organicNb = Math.max(0, mockCumVariantN - EFFECTIVE_BASELINE.variant_b.exposures);
    const organicKb = Math.max(0, mockCumVariantK - EFFECTIVE_BASELINE.variant_b.conversions);
    assert.strictEqual(organicNc, 60);
    assert.strictEqual(organicKc, 9);
    assert.strictEqual(organicNb, 56);
    assert.strictEqual(organicKb, 14);

    const mockSRM = calculateSRM(organicNc, organicNb, 0.5);
    assert.strictEqual(mockSRM.srmDetected, false, '60 vs 56 must pass SRM');
  });

  if (liveFlagsmith) {
    try {
      await liveFlagsmith.close();
    } catch (_) {
      // ignore cleanup error
    }
  }

  console.log('\n====================================================');
  console.log(
    `SUMMARY: PASSED: ${results.passed} | FAILED: ${results.failed} | SKIPPED: ${results.skipped}`
  );
  console.log('====================================================');

  if (results.failed > 0) {
    process.exit(1);
  }
}

runTestSuite().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
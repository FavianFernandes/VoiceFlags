require('dotenv').config();
const { Flagsmith } = require('@flagsmith/nodejs');
const crypto = require('crypto');
const { calculateSRM } = require('./srm-check');
const {
  getConfig,
  isLocalUrl,
  isPlaceholderValue,
  buildFlagsmithSdkOptions,
  buildDashboardExperimentUrl,
} = require('../lib/flagsmith-config');

const DEFAULT_TOTAL_USERS = 300;
const MAX_SIM_USERS = 5000;

// Plausible e-commerce/SaaS benchmarks (SYNTHETIC ONLY — NOT ORGANIC DATA):
const CONTROL_BASELINE_CTR = 0.105; // 10.5%
const VARIANT_CHALLENGER_CTR = 0.142; // 14.2% (+35% relative lift)

async function evaluateFlag(flagsmith, featureName, identifier, { emitExposure }) {
  if (emitExposure) {
    return flagsmith.getExperimentFlag(featureName, identifier);
  }
  const identityFlags = await flagsmith.getIdentityFlags(identifier);
  return identityFlags.getFlag(featureName);
}

function parseSimulationOptions(argv = process.argv.slice(2), env = process.env) {
  let rawUsers = env.SIM_USERS !== undefined && String(env.SIM_USERS).trim() !== ''
    ? String(env.SIM_USERS).trim()
    : String(DEFAULT_TOTAL_USERS);

  const confirmed =
    String(env.ALLOW_SIMULATION || 'false').trim().toLowerCase() === 'true' ||
    argv.includes('--confirm-simulate');

  for (const arg of argv) {
    if (arg.startsWith('--users=')) {
      rawUsers = arg.split('=')[1].trim();
    }
  }

  if (!/^\d+$/.test(rawUsers)) {
    throw new RangeError(
      `Invalid user count "${rawUsers}". Must be a positive integer between 1 and ${MAX_SIM_USERS}.`
    );
  }

  const totalUsers = parseInt(rawUsers, 10);
  if (!Number.isInteger(totalUsers) || totalUsers < 1 || totalUsers > MAX_SIM_USERS) {
    throw new RangeError(
      `User count ${totalUsers} is out of range. Must be between 1 and ${MAX_SIM_USERS}.`
    );
  }

  return { totalUsers, confirmed };
}

async function simulateRealisticTraffic(options = {}) {
  const env = options.env || process.env;
  const config = options.config || getConfig(env);
  const argv = options.argv || process.argv.slice(2);
  const log = options.logger || console;

  const parsedCli = parseSimulationOptions(argv, env);
  const totalUsers =
    options.totalUsers !== undefined
      ? (() => {
          if (
            !Number.isInteger(options.totalUsers) ||
            options.totalUsers < 1 ||
            options.totalUsers > MAX_SIM_USERS
          ) {
            throw new RangeError(
              `User count ${options.totalUsers} is out of range. Must be an integer between 1 and ${MAX_SIM_USERS}.`
            );
          }
          return options.totalUsers;
        })()
      : parsedCli.totalUsers;

  const confirmed =
    options.confirmed !== undefined ? Boolean(options.confirmed) : parsedCli.confirmed;

  // Guard 1: Never run in production or without explicit confirmation
  if (!confirmed || config.isProduction) {
    const msg =
      'Synthetic traffic simulation is disabled by default to protect live experiments. ' +
      'Run in a non-production environment with ALLOW_SIMULATION=true or --confirm-simulate.';
    log.error(`❌ BLOCKED: ${msg}`);
    throw new Error(msg);
  }

  // Guard 2: Restrict simulation strictly to a local Flagsmith instance (never Flagsmith Cloud)
  if (!isLocalUrl(config.sdkApiUrl) || (config.eventsApiUrl && !isLocalUrl(config.eventsApiUrl))) {
    const msg =
      `Synthetic simulation is restricted to a local Flagsmith instance (e.g. http://localhost:8000/api/v1/ and http://localhost:8000/api/). ` +
      `Refused target SDK URL "${config.sdkApiUrl || 'Flagsmith Cloud default'}" / Events URL "${config.eventsApiUrl || 'Flagsmith Cloud default'}".`;
    log.error(`❌ BLOCKED: ${msg}`);
    throw new Error(msg);
  }

  // Guard 3: Require explicitly designated local test environment key
  const targetEnvironmentKey = config.localTestEnvironmentKey;
  if (isPlaceholderValue(targetEnvironmentKey)) {
    const msg =
      'FLAGSMITH_LOCAL_TEST_ENVIRONMENT_KEY is required for simulation so production or cloud environment keys cannot be targeted.';
    log.error(`❌ BLOCKED: ${msg}`);
    throw new Error(msg);
  }

  const sdkOptions = buildFlagsmithSdkOptions({
    environmentKey: targetEnvironmentKey,
    sdkApiUrl: config.sdkApiUrl,
    eventsApiUrl: config.eventsApiUrl,
    enableEvents: !config.demoMode,
  });

  log.log('====================================================');
  log.log('🧪 [SYNTHETIC SIMULATION — NOT ORGANIC TRAFFIC]');
  log.log(`   Flag Eval URL:  ${sdkOptions.apiUrl}`);
  log.log(`   Events URL:     ${sdkOptions.eventProcessorConfig?.eventsApiUrl || 'Events disabled or SDK default'}`);
  log.log(`   Mode:           ${config.demoMode ? 'DEMO_MODE (telemetry isolated)' : `${config.nodeEnv} (local test env)`}`);
  log.log(`   Flag Key:       ${config.experimentFlag}`);
  log.log(`   Simulating:     ${totalUsers} synthetic identities`);
  log.log(`   Baseline CTR:   ${(CONTROL_BASELINE_CTR * 100).toFixed(1)}% (simulated)`);
  log.log(`   Challenger CTR: ${(VARIANT_CHALLENGER_CTR * 100).toFixed(1)}% (simulated)`);
  log.log('====================================================\n');

  const flagsmith = options.flagsmith || new Flagsmith(sdkOptions);

  const stats = {
    control: { exposures: 0, clicks: 0 },
    variant_b: { exposures: 0, clicks: 0 },
    unenrolled: 0,
    errors: 0,
  };

  try {
    for (let i = 0; i < totalUsers; i++) {
      // Explicitly prefix simulated identities to segregate from genuine organic traffic
      const simId = `sim_realistic_${crypto.randomUUID().slice(0, 10)}`;

      try {
        // Use non-emitting getIdentityFlags().getFlag() in DEMO_MODE;
        // use getExperimentFlag() only for actual event-emitting simulation.
        const flag = await evaluateFlag(flagsmith, config.experimentFlag, simId, {
          emitExposure: !config.demoMode,
        });

        // Count synthetic users ONLY when successfully enrolled in the experiment.
        const isEnrolled = Boolean(flag && flag.enabled && flag.experiment?.inExperiment);
        if (!isEnrolled) {
          stats.unenrolled++;
          continue;
        }

        const isControl = flag.value !== config.variantBValue;
        const key = isControl ? 'control' : 'variant_b';
        stats[key].exposures++;

        const prob = isControl ? CONTROL_BASELINE_CTR : VARIANT_CHALLENGER_CTR;
        if (Math.random() < prob) {
          if (!config.demoMode) {
            await flagsmith.trackEvent(config.conversionEvent, {
              identifier: simId,
              traits: {
                is_simulated: true,
                traffic_type: 'synthetic',
                simulator: 'simulate-realistic',
                generated_at: new Date().toISOString(),
              },
            });
          }
          stats[key].clicks++;
        }
      } catch (err) {
        stats.errors++;
        log.error(`  ⚠️ Synthetic evaluation/tracking error for ${simId}: ${err.message}`);
      }
    }
  } finally {
    log.log('📡 Flushing synthetic telemetry buffer before exit…');
    if (typeof flagsmith.close === 'function') {
      await flagsmith.close();
    }
    log.log('✓ Flush complete.\n');
  }

  log.log('📊 SYNTHETIC SIMULATION RESULTS (ENROLLED ONLY — NOT ORGANIC DATA):');
  const cRate =
    stats.control.exposures > 0
      ? ((stats.control.clicks / stats.control.exposures) * 100).toFixed(2)
      : '0.00';
  const bRate =
    stats.variant_b.exposures > 0
      ? ((stats.variant_b.clicks / stats.variant_b.exposures) * 100).toFixed(2)
      : '0.00';
  log.log(`  • Control (sim):    ${stats.control.exposures} exposures, ${stats.control.clicks} clicks (${cRate}% CTR)`);
  log.log(`  • Variant B (sim):  ${stats.variant_b.exposures} exposures, ${stats.variant_b.clicks} clicks (${bRate}% CTR)`);
  log.log(`  • Unenrolled:       ${stats.unenrolled} (excluded from exposures & conversions)`);
  log.log(`  • Errors:           ${stats.errors}`);

  log.log('\n🔍 SYNTHETIC SAMPLE RATIO MISMATCH CHECK:');
  const srm = calculateSRM(stats.control.exposures, stats.variant_b.exposures, 0.5);
  log.log(`  • Chi-Square: ${srm.chiSquare}`);
  log.log(`  • p-value:    ${srm.pValue}`);
  log.log(`  • Status:     ${srm.srmDetected ? '🚨 SRM WARNING' : '✅ SRM Passed (Sample ratio valid)'}\n`);

  if (config.experimentId) {
    log.log('💡 Note: Refresh local test experiment results via Flagsmith CLI:');
    log.log(
      `  flagsmith api api/v1/environments/<LOCAL_TEST_ENV_KEY>/experiments/${config.experimentId}/results/refresh/ --method POST`
    );
  }

  const dashboardUrl = buildDashboardExperimentUrl({
    ...config,
    environmentKey: targetEnvironmentKey,
  });
  if (dashboardUrl) {
    log.log(`🔗 Dashboard: ${dashboardUrl}`);
  }

  return {
    isSimulated: true,
    trafficType: 'synthetic',
    sdkOptions,
    stats,
    srm,
  };
}

if (require.main === module) {
  simulateRealisticTraffic().catch(() => {
    process.exit(1);
  });
}

module.exports = {
  simulateRealisticTraffic,
  parseSimulationOptions,
  evaluateFlag,
  DEFAULT_TOTAL_USERS,
  MAX_SIM_USERS,
  CONTROL_BASELINE_CTR,
  VARIANT_CHALLENGER_CTR,
};
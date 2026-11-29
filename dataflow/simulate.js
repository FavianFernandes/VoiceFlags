require('dotenv').config();
const { Flagsmith } = require('@flagsmith/nodejs');
const crypto = require('crypto');
const { calculateSRM } = require('./scripts/srm-check');
const {
  getConfig,
  buildFlagsmithSdkOptions,
  buildDashboardExperimentUrl,
} = require('./lib/flagsmith-config');

const DEFAULT_TOTAL_USERS = 200;
const DEFAULT_CONVERT_RATE = 0.6; // Equal 60% conversion rate (A/A benchmark)

async function evaluateFlag(flagsmith, featureName, identifier, { emitExposure }) {
  if (emitExposure) {
    return flagsmith.getExperimentFlag(featureName, identifier);
  }
  const identityFlags = await flagsmith.getIdentityFlags(identifier);
  return identityFlags.getFlag(featureName);
}

function parseCliOptions(argv = process.argv.slice(2), env = process.env) {
  let totalUsers = parseInt(env.SIM_USERS || String(DEFAULT_TOTAL_USERS), 10);
  let convertRate = parseFloat(env.SIM_CONVERT_RATE || String(DEFAULT_CONVERT_RATE));
  const confirmed =
    String(env.ALLOW_SIMULATION || 'false').trim().toLowerCase() === 'true' ||
    argv.includes('--confirm-simulate');

  for (const arg of argv) {
    if (arg.startsWith('--users=')) totalUsers = parseInt(arg.split('=')[1], 10);
    if (arg.startsWith('--convert-rate=')) convertRate = parseFloat(arg.split('=')[1]);
  }

  return {
    totalUsers: Number.isFinite(totalUsers) && totalUsers > 0 ? totalUsers : DEFAULT_TOTAL_USERS,
    convertRate:
      Number.isFinite(convertRate) && convertRate >= 0 && convertRate <= 1
        ? convertRate
        : DEFAULT_CONVERT_RATE,
    confirmed,
  };
}

async function runSimulation(options = {}) {
  const config = options.config || getConfig(process.env);
  const cli = parseCliOptions(options.argv, process.env);
  const totalUsers = options.totalUsers ?? cli.totalUsers;
  const convertRate = options.convertRate ?? cli.convertRate;
  const confirmed = options.confirmed !== undefined ? options.confirmed : cli.confirmed;
  const log = options.logger || console;

  if (!confirmed || config.isProduction) {
    const msg =
      'Synthetic simulation is disabled by default to prevent production experiment contamination. ' +
      'Run in a non-production environment with ALLOW_SIMULATION=true or --confirm-simulate.';
    log.error(`❌ BLOCKED: ${msg}`);
    throw new Error(msg);
  }

  if (!options.flagsmith && !config.environmentKey) {
    const msg = 'FLAGSMITH_ENVIRONMENT_KEY is required.';
    log.error(`❌ FATAL: ${msg}`);
    throw new Error(msg);
  }

  const sdkOptions = buildFlagsmithSdkOptions({
    environmentKey: config.environmentKey,
    sdkApiUrl: config.sdkApiUrl,
    eventsApiUrl: config.eventsApiUrl,
    enableEvents: !config.demoMode,
  });

  log.log('====================================================');
  log.log('🧪 SYNTHETIC A/A PIPELINE SIMULATION');
  log.log(`   Flag Eval URL:   ${sdkOptions.apiUrl || 'https://edge.api.flagsmith.com/api/v1/ (default)'}`);
  log.log(`   Events URL:      ${sdkOptions.eventProcessorConfig?.eventsApiUrl || 'Events disabled or SDK default'}`);
  log.log(`   Mode:            ${config.demoMode ? 'DEMO_MODE (telemetry isolated)' : config.nodeEnv}`);
  log.log(`   Flag Key:        ${config.experimentFlag}`);
  log.log(`   Users:           ${totalUsers} | Flat Convert Rate: ${(convertRate * 100).toFixed(1)}%`);
  log.log('====================================================\n');

  const flagsmith = options.flagsmith || new Flagsmith(sdkOptions);

  const stats = {
    control: { exposures: 0, conversions: 0 },
    variant_b: { exposures: 0, conversions: 0 },
    unenrolled: 0,
    errors: 0,
  };

  try {
    for (let i = 0; i < totalUsers; i++) {
      const userId = `sim_${crypto.randomUUID().slice(0, 12)}`;

      try {
        // Use non-emitting getIdentityFlags().getFlag() in DEMO_MODE;
        // use getExperimentFlag() only for actual event-emitting simulation.
        const result = await evaluateFlag(flagsmith, config.experimentFlag, userId, {
          emitExposure: !config.demoMode,
        });

        // Count synthetic users ONLY when successfully enrolled in the experiment.
        const isEnrolled = Boolean(result && result.enabled && result.experiment?.inExperiment);
        if (!isEnrolled) {
          stats.unenrolled++;
          continue;
        }

        const isVariantB = result.value === config.variantBValue;
        const armKey = isVariantB ? 'variant_b' : 'control';
        stats[armKey].exposures++;

        if (Math.random() < convertRate) {
          if (!config.demoMode) {
            await flagsmith.trackEvent(config.conversionEvent, {
              identifier: userId,
              traits: { is_simulated: true },
            });
          }
          stats[armKey].conversions++;
        }
      } catch (err) {
        stats.errors++;
        log.error(`  ⚠️ Evaluation/tracking error for ${userId}: ${err.message}`);
      }
    }
  } finally {
    if (typeof flagsmith.close === 'function') {
      await flagsmith.close();
    }
  }

  const srm = calculateSRM(stats.control.exposures, stats.variant_b.exposures, 0.5);

  log.log('📊 ENROLLED SIMULATION RESULTS:');
  log.log(`  • Control:    ${stats.control.exposures} exposures, ${stats.control.conversions} conversions`);
  log.log(`  • Variant B:  ${stats.variant_b.exposures} exposures, ${stats.variant_b.conversions} conversions`);
  log.log(`  • Unenrolled: ${stats.unenrolled} (excluded from counts & conversions)`);
  log.log(`  • Errors:     ${stats.errors}`);
  log.log(`  • SRM Check:  chi2=${srm.chiSquare}, p=${srm.pValue} (${srm.srmDetected ? 'FAIL' : 'PASS'})`);
  log.log(
    config.demoMode
      ? '\nℹ️ DEMO_MODE=true: Zero events were sent to Flagsmith.'
      : '\n🚀 All enrolled events flushed to Flagsmith.'
  );

  if (config.experimentId) {
    log.log('\n📋 Next: refresh and fetch results via Management API / CLI:');
    log.log(
      `  flagsmith api api/v1/environments/<ENV_KEY>/experiments/${config.experimentId}/results/refresh/ --method POST`
    );
    log.log('  npm run report');
  }

  const dashboardUrl = buildDashboardExperimentUrl(config);
  if (dashboardUrl) {
    log.log(`\n🔗 Dashboard: ${dashboardUrl}`);
  }

  return { stats, srm, sdkOptions };
}

if (require.main === module) {
  runSimulation().catch(() => {
    process.exit(1);
  });
}

module.exports = { runSimulation, parseCliOptions, evaluateFlag };
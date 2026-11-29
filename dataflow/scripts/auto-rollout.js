require('dotenv').config();
const readline = require('readline');
const {
  ZERO_BASELINE,
  EFFECTIVE_BASELINE,
  computeBayesianPosterior,
} = require('./real-only-report');
const { calculateSRM } = require('./srm-check');
const { fetchLiveExperimentResults } = require('./fetch-results');
const { getConfig, normalizeApiUrl } = require('../lib/flagsmith-config');

const WIN_CONFIDENCE_THRESHOLD = 0.95; // Preregistered 95% Bayesian win probability threshold
const EXPECTED_CONTROL_RATIO = 0.5;

// Actual rollout API mutation remains disabled until the supported Flagsmith
// Management API rollout endpoint and request payload are formally verified.
const ROLLOUT_MUTATION_ENABLED = false;

async function promptApproval(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase());
    });
  });
}

/**
 * Pure statistical & governance gate evaluator enforcing PREREGISTRATION.md rules:
 * 1. Sample size threshold (total organic exposures >= minSample)
 * 2. Sample Ratio Mismatch guardrail (asymptotically valid & chi-square p >= 0.01)
 * 3. Bayesian win probability >= 95% AND 95% Credible Interval strictly excluding zero
 *    in the winning arm's direction (never hardcodes Control as winner).
 */
function evaluateRolloutDecision({
  cumControlN,
  cumControlK,
  cumVariantN,
  cumVariantK,
  baseline = EFFECTIVE_BASELINE,
  minSample = 2064,
  winConfidenceThreshold = WIN_CONFIDENCE_THRESHOLD,
  expectedControlRatio = EXPECTED_CONTROL_RATIO,
  controlLabel = 'Control ("Get Started")',
  variantLabel = 'Variant B ("Start Free Trial")',
  bayesDraws = 100000,
}) {
  const phase5ControlN = Math.max(0, cumControlN - (baseline?.control?.exposures || 0));
  const phase5ControlK = Math.min(
    phase5ControlN,
    Math.max(0, cumControlK - (baseline?.control?.conversions || 0))
  );
  const phase5VariantN = Math.max(0, cumVariantN - (baseline?.variant_b?.exposures || 0));
  const phase5VariantK = Math.min(
    phase5VariantN,
    Math.max(0, cumVariantK - (baseline?.variant_b?.conversions || 0))
  );

  const totalOrganicExposures = phase5ControlN + phase5VariantN;
  const srm = calculateSRM(phase5ControlN, phase5VariantN, expectedControlRatio);
  const bayes = computeBayesianPosterior(
    phase5ControlN,
    phase5ControlK,
    phase5VariantN,
    phase5VariantK,
    bayesDraws
  );

  const variantLeads = bayes.chanceToWin.variant_b >= bayes.chanceToWin.control;
  const winner = {
    key: variantLeads ? 'variant_b' : 'control',
    label: variantLeads ? variantLabel : controlLabel,
    winProbability: variantLeads ? bayes.chanceToWin.variant_b : bayes.chanceToWin.control,
  };

  const organic = {
    control: { exposures: phase5ControlN, conversions: phase5ControlK },
    variant_b: { exposures: phase5VariantN, conversions: phase5VariantK },
  };

  // Gate 1: Sample size
  if (totalOrganicExposures < minSample) {
    return {
      eligible: false,
      blockedBy: 'SAMPLE_SIZE',
      reason: `Organic sample (${totalOrganicExposures}) is below preregistered target (${minSample}).`,
      winner,
      organic,
      totalOrganicExposures,
      srm,
      bayes,
    };
  }

  // Gate 2: SRM Guardrail (PREREGISTRATION.md Section 4.1)
  if (!srm.isAsymptoticallyValid || srm.srmDetected) {
    return {
      eligible: false,
      blockedBy: 'SRM',
      reason: srm.srmDetected
        ? `Sample Ratio Mismatch detected (chi2=${srm.chiSquare}, p=${srm.pValue} < 0.01). Halting rollout.`
        : `SRM check invalid due to low expected arm count (${srm.warning}).`,
      winner,
      organic,
      totalOrganicExposures,
      srm,
      bayes,
    };
  }

  // Gate 3: Bayesian Confidence & Directional 95% Credible Interval (PREREGISTRATION.md Section 4.2)
  const ciExcludesZeroForWinner =
    winner.key === 'variant_b'
      ? bayes.relativeLift.ciLow95 > 0 && bayes.absoluteDifference.ciLow95 > 0
      : bayes.relativeLift.ciHigh95 < 0 && bayes.absoluteDifference.ciHigh95 < 0;

  if (bayes.isPriorOnly || !ciExcludesZeroForWinner || winner.winProbability < winConfidenceThreshold) {
    return {
      eligible: false,
      blockedBy: 'STATISTICAL_SIGNIFICANCE',
      reason: `95% Credible Interval spans zero or win probability (${(winner.winProbability * 100).toFixed(1)}%) < ${(winConfidenceThreshold * 100).toFixed(0)}%.`,
      winner,
      organic,
      totalOrganicExposures,
      srm,
      bayes,
    };
  }

  return {
    eligible: true,
    blockedBy: null,
    reason: `${winner.label} satisfied sample size, SRM, credible interval, and confidence gates.`,
    winner,
    organic,
    totalOrganicExposures,
    srm,
    bayes,
  };
}

/**
 * Guarded rollout mutation executor.
 * Remains disabled (zero HTTP mutations) until the Flagsmith Management API
 * rollout endpoint and payload contract are formally verified.
 */
async function executeRolloutMutation({
  managementApiUrl,
  environmentKey,
  apiToken,
  experimentId,
  winnerKey,
}) {
  const baseUrl = normalizeApiUrl(managementApiUrl) || 'https://api.flagsmith.com/api/v1/';
  const endpoint = `${baseUrl}environments/${encodeURIComponent(
    environmentKey || '<ENV_KEY>'
  )}/experiments/${encodeURIComponent(experimentId ?? '<EXPERIMENT_ID>')}/rollout/`;

  const payload = {
    winner: winnerKey,
    allocation_percentage: 100,
  };

  if (!ROLLOUT_MUTATION_ENABLED) {
    return {
      ok: false,
      disabled: true,
      status: null,
      endpoint,
      payload,
      error:
        'Actual rollout mutation is disabled until the supported Flagsmith Management API rollout endpoint and payload are verified. Complete rollout manually in the Flagsmith dashboard.',
    };
  }

  if (!environmentKey) {
    return { ok: false, disabled: false, status: null, error: 'FLAGSMITH_ENVIRONMENT_KEY is not configured.' };
  }
  if (!experimentId) {
    return { ok: false, disabled: false, status: null, error: 'FLAGSMITH_EXPERIMENT_ID is not configured.' };
  }
  if (!apiToken) {
    return {
      ok: false,
      disabled: false,
      status: null,
      error: 'FLAGSMITH_API_TOKEN is required to execute a Flagsmith Management API rollout.',
    };
  }

  return {
    ok: false,
    disabled: true,
    status: null,
    endpoint,
    payload,
    error: 'Rollout mutation endpoint is not enabled.',
  };
}

async function runRolloutDecisionPipeline(options = {}) {
  const config = options.config || getConfig(process.env);
  const argv = options.argv || process.argv.slice(2);
  const log = options.logger || console;
  const fetchImpl = options.fetchImpl || fetch;
  const promptApprovalImpl = options.promptApprovalImpl || promptApproval;

  const isDryRun = options.dryRun !== undefined ? Boolean(options.dryRun) : argv.includes('--dry-run');
  const useNoBaseline =
    options.noBaseline !== undefined
      ? Boolean(options.noBaseline)
      : argv.includes('--no-baseline') || Boolean(config.zeroBaseline);
  const useLiveApi = options.fromApi !== undefined ? Boolean(options.fromApi) : argv.includes('--from-api');
  const isSynthetic =
    options.isSynthetic !== undefined ? Boolean(options.isSynthetic) : argv.includes('--synthetic');

  let experimentId = options.experimentId ?? config.experimentId;
  let targetSampleSize = options.minSample ?? config.minSample;

  const hasManualOptionCounts =
    options.cumControlN !== undefined ||
    options.cumControlK !== undefined ||
    options.cumVariantN !== undefined ||
    options.cumVariantK !== undefined;

  let hasManualCliCounts = false;

  // Fresh zero-baseline experiments default to 0/0/0/0; historical Cloud defaults to Effective Baseline.
  let cumControlN = options.cumControlN ?? (useNoBaseline ? 0 : EFFECTIVE_BASELINE.control.exposures);
  let cumControlK = options.cumControlK ?? (useNoBaseline ? 0 : EFFECTIVE_BASELINE.control.conversions);
  let cumVariantN = options.cumVariantN ?? (useNoBaseline ? 0 : EFFECTIVE_BASELINE.variant_b.exposures);
  let cumVariantK = options.cumVariantK ?? (useNoBaseline ? 0 : EFFECTIVE_BASELINE.variant_b.conversions);

  for (const arg of argv) {
    if (arg.startsWith('--cum-control-n=')) {
      cumControlN = parseInt(arg.split('=')[1], 10);
      hasManualCliCounts = true;
    }
    if (arg.startsWith('--cum-control-k=')) {
      cumControlK = parseInt(arg.split('=')[1], 10);
      hasManualCliCounts = true;
    }
    if (arg.startsWith('--cum-variant-n=')) {
      cumVariantN = parseInt(arg.split('=')[1], 10);
      hasManualCliCounts = true;
    }
    if (arg.startsWith('--cum-variant-k=')) {
      cumVariantK = parseInt(arg.split('=')[1], 10);
      hasManualCliCounts = true;
    }
    if (arg.startsWith('--min-sample=')) targetSampleSize = parseInt(arg.split('=')[1], 10);
    if (arg.startsWith('--experiment-id=')) experimentId = parseInt(arg.split('=')[1], 10);
  }

  let dataOrigin = 'MANUAL';
  if (isSynthetic) {
    dataOrigin = 'SYNTHETIC';
  } else if (useLiveApi && !hasManualCliCounts && !hasManualOptionCounts) {
    const live = await fetchLiveExperimentResults({
      managementApiUrl: config.managementApiUrl,
      environmentKey: config.environmentKey,
      apiToken: config.apiToken,
      experimentId,
      fetchImpl,
      variantBValue: config.variantBValue,
      bayesDraws: options.bayesDraws,
    });
    cumControlN = live.data.exposures.control;
    cumControlK = live.data.conversions.control;
    cumVariantN = live.data.exposures.variant_b;
    cumVariantK = live.data.conversions.variant_b;
    dataOrigin = 'LIVE_API';
  }

  const baseline = useNoBaseline
    ? ZERO_BASELINE
    : options.baseline || EFFECTIVE_BASELINE;

  const decision = evaluateRolloutDecision({
    cumControlN,
    cumControlK,
    cumVariantN,
    cumVariantK,
    baseline,
    minSample: targetSampleSize,
    controlLabel: `Control ("${config.controlValue}")`,
    variantLabel: `Variant B ("${config.variantBValue}")`,
    bayesDraws: options.bayesDraws || 100000,
  });

  log.log('====================================================');
  log.log('🛡️ GOVERNED EXPERIMENT ROLLOUT ENGINE');
  log.log(`   Mode:               ${isDryRun ? 'DRY-RUN (Mutation-Free)' : 'LIVE GOVERNANCE CHECK'}`);
  log.log(`   Data Origin:        ${dataOrigin}`);
  log.log(`   Baseline Mode:      ${useNoBaseline ? 'ZERO_BASELINE (0 subtracted)' : `HISTORICAL_CLOUD (${baseline.total || 0} subtracted)`}`);
  log.log(`   API Base URL:       ${config.managementApiUrl}`);
  log.log(`   Experiment ID:      ${experimentId ?? 'NOT_CONFIGURED'}`);
  log.log(`   Preregistered N:    ${targetSampleSize} exposures (total across both arms)`);
  log.log(`   Target Confidence:  ${(WIN_CONFIDENCE_THRESHOLD * 100).toFixed(0)}% Win Probability`);
  log.log('====================================================\n');

  log.log('1. Checking Sample Size Against Pre-Registration Plan:');
  log.log(
    `   • Organic exposures: ${decision.totalOrganicExposures} (subtracted baseline: ${baseline.total || 0})`
  );
  log.log(`   • Pre-registered N:  ${targetSampleSize}`);

  if (decision.blockedBy === 'SAMPLE_SIZE') {
    log.log(`   ❌ BLOCKED: ${decision.reason}`);
    log.log(
      `   Analysis: Need ~${targetSampleSize - decision.totalOrganicExposures} more organic visitors to reach target.`
    );
    log.log('   Decision: Rollout halted. Continue collecting traffic.\n');
    return { status: 'BLOCKED', dataOrigin, decision, mutation: null };
  }
  log.log('   ✓ Sample size requirement satisfied.\n');

  log.log('2. Checking Sample Ratio Mismatch (SRM) Guardrail:');
  log.log(
    `   • Observed split: Control=${decision.srm.observed.control}, Variant B=${decision.srm.observed.variant_b}`
  );
  log.log(`   • Chi-Square:     ${decision.srm.chiSquare} (p=${decision.srm.pValue})`);
  if (decision.blockedBy === 'SRM') {
    log.log(`   ❌ BLOCKED: ${decision.reason}`);
    log.log('   Decision: Rollout halted pending tracking/bucketing investigation.\n');
    return { status: 'BLOCKED', dataOrigin, decision, mutation: null };
  }
  log.log('   ✓ SRM guardrail passed (p >= 0.01).\n');

  log.log('3. Evaluating Bayesian Statistical Significance:');
  log.log(`   • Leading Arm:            ${decision.winner.label}`);
  log.log(`   • Probability to be Best: ${(decision.winner.winProbability * 100).toFixed(1)}%`);
  log.log(
    `   • 95% Credible Interval:  [${(decision.bayes.relativeLift.ciLow95 * 100).toFixed(1)}%, ${(decision.bayes.relativeLift.ciHigh95 * 100).toFixed(1)}%]`
  );

  if (decision.blockedBy === 'STATISTICAL_SIGNIFICANCE') {
    log.log(`   ❌ BLOCKED: ${decision.reason}`);
    log.log('   Decision: Premature rollout prevented. Maintain experiment split.\n');
    return { status: 'BLOCKED', dataOrigin, decision, mutation: null };
  }
  log.log(`   ✓ Statistical significance satisfied. Eligible winner: ${decision.winner.label}\n`);

  // 4. Human Governance & Mutation Safety Gate
  log.log('4. Human Governance Gate:');
  if (isDryRun) {
    log.log(`   [DRY-RUN] Eligible winner: ${decision.winner.label} (dataOrigin=${dataOrigin}).`);
    log.log(`   [DRY-RUN] Would require live API results, human approval, and verified rollout API support.`);
    log.log('   ✓ Dry run completed with zero mutations.\n');
    return { status: 'DRY_RUN_ELIGIBLE', dataOrigin, decision, mutation: null };
  }

  // Never allow actual rollout mutations using manually supplied or synthetic statistics.
  if (dataOrigin !== 'LIVE_API') {
    log.error(
      `   ❌ BLOCKED: Actual rollout mutations are not allowed using ${dataOrigin.toLowerCase()} statistics.`
    );
    log.error(
      '   Use --dry-run to evaluate manual numbers, or re-run with --from-api on live organic results.\n'
    );
    return { status: 'BLOCKED_NON_LIVE_DATA', dataOrigin, decision, mutation: null };
  }

  const approval = await promptApprovalImpl(
    `   ⚠️ Do you approve rolling out ${decision.winner.label} to 100% of production traffic? (yes/no): `
  );
  if (approval !== 'yes' && approval !== 'y') {
    log.log('\n❌ Rollout aborted by engineer. Flag configuration unchanged.\n');
    return { status: 'ABORTED_BY_HUMAN', dataOrigin, decision, mutation: null };
  }

  const mutation = await executeRolloutMutation({
    managementApiUrl: config.managementApiUrl,
    environmentKey: config.environmentKey,
    apiToken: config.apiToken,
    experimentId,
    winnerKey: decision.winner.key,
    fetchImpl,
  });

  if (mutation.disabled) {
    log.log(`\n⚠️ NO MUTATION EXECUTED: ${mutation.error}`);
    log.log(`   Eligible Winner: ${decision.winner.label} (winner="${decision.winner.key}")\n`);
    return { status: 'MUTATION_DISABLED', dataOrigin, decision, mutation };
  }

  if (!mutation.ok) {
    log.error(`\n❌ ROLLOUT FAILED — NO VERIFIED MUTATION APPLIED: ${mutation.error}\n`);
    return { status: 'API_ERROR', dataOrigin, decision, mutation };
  }

  log.log(
    `\n✅ VERIFIED ROLLOUT COMPLETE: ${decision.winner.label} allocated to 100% (HTTP ${mutation.status}).\n`
  );
  return { status: 'ROLLED_OUT', dataOrigin, decision, mutation };
}

if (require.main === module) {
  runRolloutDecisionPipeline()
    .then((result) => {
      if (result.status === 'API_ERROR' || result.status === 'BLOCKED_NON_LIVE_DATA') {
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error('❌ Rollout pipeline error:', err.message);
      process.exit(1);
    });
}

module.exports = {
  WIN_CONFIDENCE_THRESHOLD,
  ROLLOUT_MUTATION_ENABLED,
  evaluateRolloutDecision,
  executeRolloutMutation,
  runRolloutDecisionPipeline,
};
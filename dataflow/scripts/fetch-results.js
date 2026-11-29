require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { calculateSRM } = require('./srm-check');
const { SNAPSHOT_1, computeBayesianPosterior } = require('./real-only-report');
const { getConfig, normalizeApiUrl } = require('../lib/flagsmith-config');

const DEFAULT_SNAPSHOT_PATH = path.join(
  __dirname,
  '../docs/snapshots/snapshot-1-phase1-synthetic.json'
);
const DEFAULT_REPORT_PATH = path.join(__dirname, '../docs/LATEST_EXPERIMENT_REPORT.md');

function toNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function pickArmCounts(armObj) {
  const exposures = toNumber(
    armObj?.exposures ??
      armObj?.evaluations ??
      armObj?.visitors ??
      armObj?.sample_size ??
      armObj?.n ??
      0,
    0
  );
  const conversions = toNumber(
    armObj?.conversions ??
      armObj?.events ??
      armObj?.clicks ??
      armObj?.occurrences ??
      armObj?.k ??
      0,
    0
  );
  return { exposures, conversions };
}

/**
 * Parse live Flagsmith Experiment Results API payloads into a normalized structure.
 * Supports variant arrays (variants / results / arms) as well as keyed objects.
 */
function parseExperimentResults(rawPayload, options = {}) {
  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new Error('Flagsmith API returned an empty or non-object payload.');
  }

  const variantBValue = String(options.variantBValue || 'Start Free Trial').toLowerCase();
  let control = null;
  let variantB = null;
  let providerInference = null;

  const listCandidate =
    (Array.isArray(rawPayload.variants) && rawPayload.variants) ||
    (Array.isArray(rawPayload.results) && rawPayload.results) ||
    (Array.isArray(rawPayload.arms) && rawPayload.arms) ||
    (Array.isArray(rawPayload.metrics?.[0]?.variants) && rawPayload.metrics[0].variants) ||
    null;

  if (listCandidate) {
    for (const entry of listCandidate) {
      const name = String(
        entry.name ?? entry.variant ?? entry.value ?? entry.key ?? ''
      ).toLowerCase();
      const isControl =
        entry.is_control === true ||
        name === 'control' ||
        name === 'baseline' ||
        name === 'get started';

      if (isControl && !control) {
        control = pickArmCounts(entry);
      } else if (
        !variantB &&
        (name.includes('variant') || name.includes(variantBValue) || !isControl)
      ) {
        variantB = pickArmCounts(entry);
        if (
          entry.lift !== undefined ||
          entry.relative_lift !== undefined ||
          entry.chance_to_win !== undefined
        ) {
          providerInference = {
            lift: toNumber(entry.relative_lift ?? entry.lift, NaN),
            ci_low: toNumber(
              entry.ci_low ?? entry.credible_interval?.[0] ?? entry.lift_ci_low,
              NaN
            ),
            ci_high: toNumber(
              entry.ci_high ?? entry.credible_interval?.[1] ?? entry.lift_ci_high,
              NaN
            ),
            chance_to_win_variant: toNumber(entry.chance_to_win, NaN),
          };
        }
      }
    }
  } else if (rawPayload.exposures && rawPayload.conversions) {
    control = {
      exposures: toNumber(rawPayload.exposures.control, 0),
      conversions: toNumber(rawPayload.conversions.control, 0),
    };
    variantB = {
      exposures: toNumber(rawPayload.exposures.variant_b ?? rawPayload.exposures.variant, 0),
      conversions: toNumber(
        rawPayload.conversions.variant_b ?? rawPayload.conversions.variant,
        0
      ),
    };
    if (rawPayload.inference) {
      providerInference = {
        lift: toNumber(rawPayload.inference.lift, NaN),
        ci_low: toNumber(rawPayload.inference.ci_low, NaN),
        ci_high: toNumber(rawPayload.inference.ci_high, NaN),
        chance_to_win_variant: toNumber(rawPayload.inference.chance_to_win?.variant_b, NaN),
      };
    }
  } else if (rawPayload.control && (rawPayload.variant_b || rawPayload.variant)) {
    control = pickArmCounts(rawPayload.control);
    variantB = pickArmCounts(rawPayload.variant_b || rawPayload.variant);
  }

  if (!control || !variantB) {
    throw new Error(
      'Unable to locate Control and Variant B exposure/conversion counts in Flagsmith API response.'
    );
  }

  const draws = options.bayesDraws || 50000;
  const bayes = computeBayesianPosterior(
    control.exposures,
    control.conversions,
    variantB.exposures,
    variantB.conversions,
    draws
  );

  const hasCompleteProviderInference =
    providerInference &&
    Number.isFinite(providerInference.lift) &&
    Number.isFinite(providerInference.ci_low) &&
    Number.isFinite(providerInference.ci_high) &&
    Number.isFinite(providerInference.chance_to_win_variant);

  const inference = hasCompleteProviderInference
    ? {
        source: 'Flagsmith API',
        lift: providerInference.lift,
        ci_low: providerInference.ci_low,
        ci_high: providerInference.ci_high,
        chance_to_win: {
          control: 1 - providerInference.chance_to_win_variant,
          variant_b: providerInference.chance_to_win_variant,
        },
        isPriorOnly: control.exposures === 0 || variantB.exposures === 0,
      }
    : {
        source: 'Local Beta-Binomial Posterior (computed from live API counts)',
        lift: bayes.relativeLift.mean,
        ci_low: bayes.relativeLift.ciLow95,
        ci_high: bayes.relativeLift.ciHigh95,
        chance_to_win: bayes.chanceToWin,
        isPriorOnly: bayes.isPriorOnly,
      };

  return {
    asOf: rawPayload.as_of || rawPayload.updated_at || new Date().toISOString(),
    exposures: { control: control.exposures, variant_b: variantB.exposures },
    conversions: { control: control.conversions, variant_b: variantB.conversions },
    inference,
  };
}

/**
 * Load an archived historical snapshot explicitly labeled with its original timestamp.
 */
function loadHistoricalSnapshot(snapshotPath = DEFAULT_SNAPSHOT_PATH, options = {}) {
  let raw = null;
  let sourceFile = null;

  if (snapshotPath && fs.existsSync(snapshotPath)) {
    raw = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    sourceFile = path.relative(path.join(__dirname, '..'), snapshotPath).replace(/\\/g, '/');
  }

  let parsed;
  if (raw) {
    try {
      parsed = parseExperimentResults(raw, options);
      if (raw.timestamp || raw.captured_at) {
        parsed.asOf = raw.timestamp || raw.captured_at;
      }
    } catch (_) {
      parsed = null;
    }
  }

  if (!parsed) {
    const bayes = computeBayesianPosterior(
      SNAPSHOT_1.control.exposures,
      SNAPSHOT_1.control.conversions,
      SNAPSHOT_1.variant_b.exposures,
      SNAPSHOT_1.variant_b.conversions,
      options.bayesDraws || 50000
    );
    parsed = {
      asOf: SNAPSHOT_1.timestamp,
      exposures: {
        control: SNAPSHOT_1.control.exposures,
        variant_b: SNAPSHOT_1.variant_b.exposures,
      },
      conversions: {
        control: SNAPSHOT_1.control.conversions,
        variant_b: SNAPSHOT_1.variant_b.conversions,
      },
      inference: {
        source: 'Local Beta-Binomial Posterior (from archived Snapshot 1)',
        lift: bayes.relativeLift.mean,
        ci_low: bayes.relativeLift.ciLow95,
        ci_high: bayes.relativeLift.ciHigh95,
        chance_to_win: bayes.chanceToWin,
        isPriorOnly: bayes.isPriorOnly,
      },
    };
    sourceFile = 'scripts/real-only-report.js (SNAPSHOT_1)';
  }

  return {
    ...parsed,
    snapshotFile: sourceFile,
    snapshotDescription:
      raw?.description || SNAPSHOT_1.description || 'Archived Historical Snapshot',
  };
}

/**
 * Perform authenticated GET against Flagsmith Management API experiment results endpoint.
 */
async function fetchLiveExperimentResults({
  managementApiUrl,
  environmentKey,
  apiToken,
  experimentId,
  fetchImpl = fetch,
  variantBValue,
  bayesDraws,
}) {
  if (!environmentKey) {
    throw new Error('FLAGSMITH_ENVIRONMENT_KEY is not configured.');
  }
  if (!experimentId) {
    throw new Error('FLAGSMITH_EXPERIMENT_ID is not configured.');
  }
  if (!apiToken) {
    throw new Error(
      'FLAGSMITH_API_TOKEN is required for authenticated Flagsmith Management API access.'
    );
  }

  const baseUrl = normalizeApiUrl(managementApiUrl) || 'https://api.flagsmith.com/api/v1/';
  const endpoint = `${baseUrl}environments/${encodeURIComponent(
    environmentKey
  )}/experiments/${encodeURIComponent(experimentId)}/results/`;

  const res = await fetchImpl(endpoint, {
    method: 'GET',
    headers: {
      Authorization: `Api-Key ${apiToken}`,
      Accept: 'application/json',
    },
  });

  if (!res.ok) {
    let bodySnippet = '';
    try {
      bodySnippet = (await res.text()).slice(0, 200);
    } catch (_) {
      // Ignore response read failure
    }
    throw new Error(
      `Flagsmith Management API returned HTTP ${res.status}${bodySnippet ? `: ${bodySnippet}` : ''}`
    );
  }

  const rawPayload = await res.json();
  const parsed = parseExperimentResults(rawPayload, { variantBValue, bayesDraws });
  return {
    endpoint,
    data: parsed,
  };
}

function formatPct(numerator, denominator) {
  if (!denominator || denominator <= 0) return 'N/A';
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

function formatSignedPct(decimal) {
  const pct = (decimal * 100).toFixed(2);
  return decimal >= 0 ? `+${pct}%` : `${pct}%`;
}

function buildReportMarkdown({
  dataSource,
  data,
  srm,
  environmentKey,
  experimentId,
  apiUrl,
  fallbackReason = null,
  snapshotFile = null,
  snapshotDescription = null,
  generatedAt = new Date().toUTCString(),
}) {
  const isLive = dataSource === 'LIVE_API';
  const keyDisplay =
    environmentKey && environmentKey.length > 10
      ? `${environmentKey.slice(0, 6)}...${environmentKey.slice(-4)}`
      : environmentKey
        ? 'CONFIGURED'
        : 'NOT_CONFIGURED';

  const totalN = data.exposures.control + data.exposures.variant_b;
  const titleSuffix = isLive
    ? '(Live Authenticated API Results)'
    : '(HISTORICAL SNAPSHOT — NOT LIVE DATA)';

  const provenanceBanner = isLive
    ? `> **Data Provenance:** \`LIVE_API\` — Freshly retrieved from authenticated Flagsmith Management API (\`${apiUrl}\`).`
    : `> **WARNING — HISTORICAL SNAPSHOT (NOT LIVE API DATA):** Live API retrieval was unavailable (${fallbackReason}). The figures below come from archived snapshot \`${snapshotFile}\` (${snapshotDescription}) recorded at \`${data.asOf}\` and must NOT be treated as freshly retrieved live telemetry.`;

  const inferenceSummary = data.inference.isPriorOnly
    ? `- **Status:** Insufficient exposures in at least one arm ($N = ${totalN}$); empirical inference is not yet available.`
    : `- **Inference Source:** ${data.inference.source}
- **Estimated Relative Lift:** \`${formatSignedPct(data.inference.lift)}\`
- **95% Credible Interval:** \`[${formatSignedPct(data.inference.ci_low)}, ${formatSignedPct(data.inference.ci_high)}]\`
- **Statistical Interpretation:** ${
        data.inference.ci_low > 0
          ? `95% Credible Interval is strictly positive at $N=${totalN}$.`
          : data.inference.ci_high < 0
            ? `95% Credible Interval is strictly negative (Control ahead) at $N=${totalN}$.`
            : `The 95% Credible Interval spans zero at $N=${totalN}$; data is inconclusive and does not support declaring a winner.`
      }`;

  return `# Experiment Report: Button Copy Test ${titleSuffix}

${provenanceBanner}

**Report Generated:** ${generatedAt}  
**Data Source:** \`${dataSource}\`  
**Data As-Of Timestamp:** \`${data.asOf}\`  
**Environment Key:** \`${keyDisplay}\`  
**Experiment ID:** \`${experimentId ?? 'NOT_CONFIGURED'}\`

---

## 1. Sample Ratio Mismatch (SRM) Validation

| Metric | Value | Reference / Standard |
|---|---|---|
| **Observed Control Exposures** | ${data.exposures.control} | 50.0% expected |
| **Observed Variant B Exposures** | ${data.exposures.variant_b} | 50.0% expected |
| **Chi-Square Statistic ($\\chi^2$)** | **${srm.chiSquare}** | df = 1 |
| **p-value** | **${srm.pValue}** | Threshold $\\alpha = 0.01$ |
| **SRM Status** | **${!srm.isAsymptoticallyValid ? 'INCONCLUSIVE (Low N)' : srm.srmDetected ? 'FAIL (Biased)' : 'PASS (Valid)'}** | ${srm.warning || 'No sample ratio mismatch detected'} |

---

## 2. Ingestion & Conversion Metrics

| Arm | Exposures ($N$) | Conversions ($k$) | Conversion Rate ($p$) | Win Probability |
|---|---|---|---|---|
| **Control ("Get Started")** | ${data.exposures.control} | ${data.conversions.control} | **${formatPct(data.conversions.control, data.exposures.control)}** | **${(data.inference.chance_to_win.control * 100).toFixed(1)}%** |
| **Variant B ("Start Free Trial")** | ${data.exposures.variant_b} | ${data.conversions.variant_b} | **${formatPct(data.conversions.variant_b, data.exposures.variant_b)}** | **${(data.inference.chance_to_win.variant_b * 100).toFixed(1)}%** |

---

## 3. Bayesian Inference

${inferenceSummary}

*Generated by \`scripts/fetch-results.js\` (Provenance: \`${dataSource}\`).*
`;
}

async function fetchAndGenerateReport(options = {}) {
  const config = options.config || getConfig(process.env);
  const fetchImpl = options.fetchImpl || fetch;
  const outputPath = options.outputPath === undefined ? DEFAULT_REPORT_PATH : options.outputPath;
  const snapshotPath = options.snapshotPath || DEFAULT_SNAPSHOT_PATH;
  const forceSnapshot = Boolean(options.forceSnapshot);
  const strict = Boolean(options.strict);
  const log = options.logger || console;

  const experimentId = options.experimentId ?? config.experimentId;
  const environmentKey = options.environmentKey ?? config.environmentKey;
  const apiToken = options.apiToken ?? config.apiToken;
  const managementApiUrl = options.managementApiUrl ?? config.managementApiUrl;

  log.log('====================================================');
  log.log('📊 AUTOMATED EXPERIMENT REPORT GENERATOR');
  log.log('====================================================\n');

  let dataSource = 'LIVE_API';
  let data = null;
  let fallbackReason = null;
  let snapshotMeta = {};

  if (forceSnapshot) {
    dataSource = 'HISTORICAL_SNAPSHOT';
    fallbackReason = 'Historical snapshot mode requested via --snapshot';
    snapshotMeta = loadHistoricalSnapshot(snapshotPath, { bayesDraws: options.bayesDraws });
    data = snapshotMeta;
  } else {
    log.log(
      `📡 Fetching live experiment results from ${managementApiUrl} (Exp #${experimentId ?? 'UNSET'})…`
    );
    try {
      const live = await fetchLiveExperimentResults({
        managementApiUrl,
        environmentKey,
        apiToken,
        experimentId,
        fetchImpl,
        variantBValue: config.variantBValue,
        bayesDraws: options.bayesDraws,
      });
      data = live.data;
      log.log('✓ Authenticated live API results retrieved successfully.');
    } catch (err) {
      if (strict) {
        throw err;
      }
      dataSource = 'HISTORICAL_SNAPSHOT';
      fallbackReason = err.message;
      log.log(`⚠️ Live API unavailable: ${err.message}`);
      log.log('ℹ️ Generating report explicitly labeled as HISTORICAL_SNAPSHOT (NOT live data).');
      snapshotMeta = loadHistoricalSnapshot(snapshotPath, { bayesDraws: options.bayesDraws });
      data = snapshotMeta;
    }
  }

  const srm = calculateSRM(data.exposures.control, data.exposures.variant_b, 0.5);
  const reportMarkdown = buildReportMarkdown({
    dataSource,
    data,
    srm,
    environmentKey,
    experimentId,
    apiUrl: managementApiUrl,
    fallbackReason,
    snapshotFile: snapshotMeta.snapshotFile || null,
    snapshotDescription: snapshotMeta.snapshotDescription || null,
    generatedAt: options.generatedAt || new Date().toUTCString(),
  });

  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, reportMarkdown, 'utf8');
    log.log(`✅ Report (${dataSource}) written to: ${outputPath}`);
  }

  return {
    dataSource,
    fallbackReason,
    data,
    srm,
    reportMarkdown,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const forceSnapshot = args.includes('--snapshot');
  const strict = args.includes('--strict');
  let experimentId;
  for (const arg of args) {
    if (arg.startsWith('--experiment-id=')) {
      experimentId = parseInt(arg.split('=')[1], 10);
    }
  }

  fetchAndGenerateReport({ forceSnapshot, strict, experimentId }).catch((err) => {
    console.error('❌ Error generating report:', err.message);
    process.exit(1);
  });
}

module.exports = {
  parseExperimentResults,
  loadHistoricalSnapshot,
  fetchLiveExperimentResults,
  buildReportMarkdown,
  fetchAndGenerateReport,
};

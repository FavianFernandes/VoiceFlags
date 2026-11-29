/**
 * Independent Real-Traffic Analytics & Bayesian Evaluation Engine
 *
 * Supports:
 * 1. Historical Flagsmith Cloud Phase 5 evaluation via dual-snapshot baseline subtraction
 *    (preserving Snapshot 1, Snapshot 2, Phase 2, and Amendment 2 records intact).
 * 2. Fresh local / self-hosted experiments with a zero historical baseline (--no-baseline
 *    or ZERO_BASELINE=true), writing to docs/LOCAL_EXPERIMENT_REPORT.md by default so
 *    historical cloud experiment reports are never overwritten accidentally.
 *
 * Statistical Integrity Guard:
 * Phase 5 (50/50 balanced split) is the PRIMARY analysis for historical Cloud real traffic.
 * Phase 2 (85/15 runtime reallocation test) is reported separately to prevent Simpson's Paradox.
 */

const fs = require('fs');
const path = require('path');
const { calculateSRM, exactBinomialProb } = require('./srm-check');

// Standard Marsaglia & Tsang (2000) Gamma distribution sampler
function sampleGamma(alpha) {
  if (!Number.isFinite(alpha) || alpha <= 0) {
    throw new RangeError(`Gamma shape parameter alpha must be positive (received ${alpha}).`);
  }

  if (alpha < 1) {
    const u = Math.max(Number.MIN_VALUE, Math.random());
    return sampleGamma(alpha + 1) * Math.pow(u, 1.0 / alpha);
  }

  const d = alpha - 1.0 / 3.0;
  const c = 1.0 / Math.sqrt(9.0 * d);

  while (true) {
    const u1 = Math.max(Number.MIN_VALUE, Math.random());
    const u2 = Math.random();
    const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);

    const v = Math.pow(1.0 + c * z, 3);
    if (v <= 0) continue;

    const u = Math.max(Number.MIN_VALUE, Math.random());
    if (u < 1.0 - 0.0331 * Math.pow(z, 4)) {
      return d * v;
    }
    if (Math.log(u) < 0.5 * z * z + d * (1.0 - v + Math.log(v))) {
      return d * v;
    }
  }
}

// Sample from Beta(alpha, beta) using Gamma variates
function sampleBeta(alpha, beta) {
  const x = sampleGamma(alpha);
  const y = sampleGamma(beta);
  return x / (x + y);
}

// Zero baseline for fresh local / self-hosted experiments
const ZERO_BASELINE = {
  description: 'Zero Historical Baseline (Fresh Local / Self-Hosted Experiment)',
  timestamp: null,
  control: { exposures: 0, conversions: 0 },
  variant_b: { exposures: 0, conversions: 0 },
  total: 0,
};

// Snapshot 1: Pre-launch Synthetic A/A Baseline (concluded 27 Nov 2026, 21:20 IST)
const SNAPSHOT_1 = {
  description: 'Phase 1 Synthetic Benchmark (simulate.js)',
  timestamp: '2026-11-27T21:20:00+05:30',
  dashboardRefreshTimestamp: '2026-11-27T21:18:00+05:30',
  control: { exposures: 107, conversions: 71 },
  variant_b: { exposures: 94, conversions: 56 },
  total: 201,
};

// Snapshot 2: Conclusion of Phase 2 Window / Start of Phase 5 (recorded 28 Nov 2026, 00:30 IST)
// Flagsmith Cloud warehouse refresh delay: Dashboard showed data settled up to 00:25 IST.
const SNAPSHOT_2 = {
  description:
    'Cumulative Baseline at Phase 5 Reallocation Switch (00:30 IST, Dashboard data settled as of 00:25 IST)',
  timestamp: '2026-11-28T00:30:00+05:30',
  dashboardRefreshTimestamp: '2026-11-28T00:25:00+05:30',
  control: { exposures: 116, conversions: 73 },
  variant_b: { exposures: 94, conversions: 56 },
  total: 210,
};

// Pre-Registration Amendment 2: Internal Developer Smoke Tests on Replacement Service (02:25 IST)
// Formally excluded from organic Phase 5 evaluation based on actor identity
const AMENDMENT_2_INTERNAL_TESTS = {
  description:
    'Developer Verification Traffic on Replacement Service (02:25 IST, Excluded per Amendment 2)',
  timestamp: '2026-11-28T02:25:00+05:30',
  control: { exposures: 4, conversions: 3 },
  variant_b: { exposures: 0, conversions: 0 },
};

// Effective Baseline Subtracted (Snapshot 2 + Amendment 2 Internal Developer Smoke Tests)
// Total subtracted for Phase 5 primary organic analysis: 120 Control (76 clicks), 94 Variant B (56 clicks)
const EFFECTIVE_BASELINE = {
  description:
    'Effective Subtraction Baseline: Snapshot 2 (116/73/94/56) + Amendment 2 Smoke Tests (4/3/0/0)',
  timestamp: '2026-11-28T02:45:00+05:30',
  control: { exposures: 120, conversions: 76 },
  variant_b: { exposures: 94, conversions: 56 },
  total: 214,
};

// Phase 2 Window Net Traffic (85/15 Runtime Allocation Test)
const PHASE_2_WINDOW = {
  description: 'Phase 2 Runtime Allocation Window (85/15 target)',
  timeWindow: '27 Nov 21:41 IST ➔ 28 Nov 00:30 IST (Dashboard data settled up to 00:25 IST)',
  targetSplit: { control: 0.85, variant_b: 0.15 },
  control: { exposures: 9, conversions: 2 },
  variant_b: { exposures: 0, conversions: 0 },
  internalSmokeTests: {
    exposures: 4, // 4 exposures between Render deploy (22:45) and PREREGISTRATION.md commit (23:48)
    clicks: 2, // Both 2 clicks were internal conversion-dedupe and cookie verification tests
  },
  externalVisits: {
    exposures: 5,
    clicks: 0,
  },
};

function formatSigned(value, decimals = 1) {
  const num = Number(value);
  const fixed = num.toFixed(decimals);
  return num >= 0 ? `+${fixed}` : fixed;
}

/**
 * Perform Bayesian Beta-Binomial inference via Monte Carlo simulation.
 * Computes both relative lift (%) and absolute difference in percentage points (pp).
 */
function computeBayesianPosterior(controlN, controlK, variantN, variantK, draws = 100000) {
  const safeControlN = Math.max(0, Math.floor(Number(controlN) || 0));
  const safeVariantN = Math.max(0, Math.floor(Number(variantN) || 0));
  const safeControlK = Math.min(safeControlN, Math.max(0, Math.floor(Number(controlK) || 0)));
  const safeVariantK = Math.min(safeVariantN, Math.max(0, Math.floor(Number(variantK) || 0)));

  const isPriorOnly = safeControlN === 0 || safeVariantN === 0;

  const priorAlpha = 1;
  const priorBeta = 1;

  const cAlpha = priorAlpha + safeControlK;
  const cBeta = priorBeta + (safeControlN - safeControlK);

  const vAlpha = priorAlpha + safeVariantK;
  const vBeta = priorBeta + (safeVariantN - safeVariantK);

  let variantWins = 0;
  const relativeLifts = new Float64Array(draws);
  const absoluteDiffs = new Float64Array(draws); // pv - pc in decimal

  for (let i = 0; i < draws; i++) {
    const pc = Math.max(1e-12, sampleBeta(cAlpha, cBeta));
    const pv = sampleBeta(vAlpha, vBeta);

    if (pv > pc) variantWins++;
    relativeLifts[i] = (pv - pc) / pc;
    absoluteDiffs[i] = pv - pc;
  }

  relativeLifts.sort();
  absoluteDiffs.sort();

  const relLow = relativeLifts[Math.floor(draws * 0.025)];
  const relMedian = relativeLifts[Math.floor(draws * 0.5)];
  const relHigh = relativeLifts[Math.floor(draws * 0.975)];
  const relMean = relativeLifts.reduce((sum, val) => sum + val, 0) / draws;

  const absLow = absoluteDiffs[Math.floor(draws * 0.025)];
  const absMedian = absoluteDiffs[Math.floor(draws * 0.5)];
  const absHigh = absoluteDiffs[Math.floor(draws * 0.975)];
  const absMean = absoluteDiffs.reduce((sum, val) => sum + val, 0) / draws;

  return {
    isPriorOnly,
    controlMean: cAlpha / (cAlpha + cBeta),
    variantMean: vAlpha / (vAlpha + vBeta),
    empiricalControlRate: safeControlN > 0 ? safeControlK / safeControlN : null,
    empiricalVariantRate: safeVariantN > 0 ? safeVariantK / safeVariantN : null,
    chanceToWin: {
      variant_b: isPriorOnly ? 0.5 : variantWins / draws,
      control: isPriorOnly ? 0.5 : 1.0 - variantWins / draws,
    },
    relativeLift: {
      mean: relMean,
      median: relMedian,
      ciLow95: relLow,
      ciHigh95: relHigh,
    },
    absoluteDifference: {
      mean: absMean,
      median: absMedian,
      ciLow95: absLow,
      ciHigh95: absHigh,
    },
    draws,
  };
}

/**
 * Generate full markdown report and print diagnostics.
 * Pass { noBaseline: true } for fresh local/self-hosted experiments with zero historical baseline.
 */
function generateRealOnlyReport(options = {}) {
  const useZeroBaseline = Boolean(options.noBaseline);
  const activeBaseline = useZeroBaseline
    ? ZERO_BASELINE
    : options.baseline || EFFECTIVE_BASELINE;

  const cumulative = options.cumulative || (
    useZeroBaseline
      ? { control: { exposures: 0, conversions: 0 }, variant_b: { exposures: 0, conversions: 0 } }
      : {
          control: { exposures: EFFECTIVE_BASELINE.control.exposures, conversions: EFFECTIVE_BASELINE.control.conversions },
          variant_b: { exposures: EFFECTIVE_BASELINE.variant_b.exposures, conversions: EFFECTIVE_BASELINE.variant_b.conversions },
        }
  );

  const phase5Control = {
    exposures: Math.max(0, cumulative.control.exposures - activeBaseline.control.exposures),
    conversions: Math.max(0, cumulative.control.conversions - activeBaseline.control.conversions),
  };

  const phase5Variant = {
    exposures: Math.max(0, cumulative.variant_b.exposures - activeBaseline.variant_b.exposures),
    conversions: Math.max(0, cumulative.variant_b.conversions - activeBaseline.variant_b.conversions),
  };

  // Clamp conversions to exposures after baseline subtraction for statistical validity
  phase5Control.conversions = Math.min(phase5Control.exposures, phase5Control.conversions);
  phase5Variant.conversions = Math.min(phase5Variant.exposures, phase5Variant.conversions);

  const totalPhase5Exposures = phase5Control.exposures + phase5Variant.exposures;
  const srmPhase5 = calculateSRM(phase5Control.exposures, phase5Variant.exposures, 0.5);
  const bayesPhase5 = computeBayesianPosterior(
    phase5Control.exposures,
    phase5Control.conversions,
    phase5Variant.exposures,
    phase5Variant.conversions,
    options.draws || 100000
  );

  const srmLabel = !srmPhase5.isAsymptoticallyValid
    ? 'INCONCLUSIVE (Low N)'
    : srmPhase5.srmDetected
      ? 'ALERT (Biased, p < 0.01)'
      : 'PASSED (p >= 0.01)';

  const findingText = bayesPhase5.isPriorOnly
    ? 'Awaiting exposures in both arms.'
    : bayesPhase5.relativeLift.ciLow95 > 0
      ? '95% Credible Interval is strictly positive (Variant B ahead).'
      : bayesPhase5.relativeLift.ciHigh95 < 0
        ? '95% Credible Interval is strictly negative (Control ahead).'
        : '95% Credible Interval spans zero (inconclusive).';

  console.log('===============================================================');
  console.log(
    useZeroBaseline
      ? '📊 LOCAL EXPERIMENT TELEMETRY & BAYESIAN ANALYSIS (ZERO BASELINE)'
      : '📊 INDEPENDENT REAL-TRAFFIC TELEMETRY & BAYESIAN ANALYSIS'
  );
  console.log('===============================================================\n');

  if (useZeroBaseline) {
    console.log('1. ZERO-BASELINE LOCAL EXPERIMENT COUNTS:');
    console.log(`   • Subtracted Baseline: 0 exposures (fresh local/self-hosted experiment)`);
    console.log(
      `   • Observed Counts:     ${totalPhase5Exposures} exposures (${phase5Control.exposures} Control / ${phase5Variant.exposures} Variant B)\n`
    );
  } else {
    console.log('1. TIMELINE & PARTITIONED ACCOUNTING:');
    console.log(`   • Snapshot 1 (Phase 1 Synthetic Baseline, 21:20 IST):       201 exposures (107 Control / 94 Variant B)`);
    console.log(`   • Phase 2 Window (85/15 Target, 21:41 - 00:30 IST):          9 exposures (9 Control / 0 Variant B)`);
    console.log(`     └─ Timing note: 4 of the 9 exposures arrived prior to PREREGISTRATION commit (internal smoke tests).`);
    console.log(`   • Snapshot 2 (Cumulative at 50/50 Switch, 00:30 IST):        210 exposures (116 Control / 94 Variant B)`);
    console.log(`   • Developer Smoke Tests (02:25 IST, per Amendment 2):        4 exposures (4 Control / 0 Variant B, 3 clicks)`);
    console.log(`   • Effective Subtraction Baseline:                            214 exposures (120 Control / 94 Variant B, 132 clicks)`);
    console.log(`   • Phase 5 Primary Organic Analysis (50/50 Target):           ${totalPhase5Exposures} exposures (${phase5Control.exposures} Control / ${phase5Variant.exposures} Variant B)\n`);
  }

  console.log('2. SAMPLE RATIO MISMATCH (SRM) AUDIT:');
  if (!useZeroBaseline) {
    console.log('   Phase 2 Context (85/15 Target, N=9):');
    const exactP0 = exactBinomialProb(9, 0, 0.15);
    console.log(`   • Observed: 9 Control / 0 Variant B (Expected: 7.65 vs 1.35)`);
    console.log(`   • Exact Binomial P(X=0 | p=0.15): ${(exactP0 * 100).toFixed(2)}%`);
    console.log(`   • Status: Too few visitors for chi-square asymptotics (E_variant < 5); consistent with random draw.\n`);
  }
  console.log(`   Primary 50/50 Balanced Analysis:`);
  console.log(`   • Observed: ${srmPhase5.observed.control} Control / ${srmPhase5.observed.variant_b} Variant B (Total: ${srmPhase5.total})`);
  console.log(`   • Chi-Square: ${srmPhase5.chiSquare} (p=${srmPhase5.pValue})`);
  console.log(`   • Status: ${srmLabel}\n`);

  console.log('3. BAYESIAN POSTERIOR INFERENCE:');
  if (bayesPhase5.isPriorOnly) {
    console.log('   • Status: Insufficient exposures in at least one arm (prior-only state).');
    console.log('   • Inference: Empirical Bayesian rates and credible intervals will compute once both arms have data.\n');
  } else {
    console.log(`   • Control Empirical CTR:   ${(bayesPhase5.empiricalControlRate * 100).toFixed(1)}% (${phase5Control.conversions}/${phase5Control.exposures})`);
    console.log(`   • Variant B Empirical CTR: ${(bayesPhase5.empiricalVariantRate * 100).toFixed(1)}% (${phase5Variant.conversions}/${phase5Variant.exposures})`);
    console.log(`   • Absolute Difference:     ${formatSigned(bayesPhase5.absoluteDifference.mean * 100, 1)} pp [${formatSigned(bayesPhase5.absoluteDifference.ciLow95 * 100, 1)} pp, ${formatSigned(bayesPhase5.absoluteDifference.ciHigh95 * 100, 1)} pp] (95% CI)`);
    console.log(`   • Relative Lift:           ${formatSigned(bayesPhase5.relativeLift.mean * 100, 1)}% [${formatSigned(bayesPhase5.relativeLift.ciLow95 * 100, 1)}%, ${formatSigned(bayesPhase5.relativeLift.ciHigh95 * 100, 1)}%] (95% CI)`);
    console.log(`   • Statistical Finding:     ${findingText}\n`);
  }

  let section3Md;
  if (bayesPhase5.isPriorOnly) {
    section3Md = `*Status: No complete two-arm sample recorded yet as of ${new Date().toUTCString()}. Empirical conversion rates and credible intervals will compute once exposures accumulate in both arms.*`;
  } else {
    section3Md = `*Prior Specification: Uniform flat prior $Beta(1, 1)$.*

- **Empirical Rates:**
  - Control: **${(bayesPhase5.empiricalControlRate * 100).toFixed(1)}%** (${phase5Control.conversions}/${phase5Control.exposures})
  - Variant B: **${(bayesPhase5.empiricalVariantRate * 100).toFixed(1)}%** (${phase5Variant.conversions}/${phase5Variant.exposures})
- **Absolute Difference ($p_b - p_c$):** **${formatSigned(bayesPhase5.absoluteDifference.mean * 100, 1)} pp** (95% Credible Interval: \`[${formatSigned(bayesPhase5.absoluteDifference.ciLow95 * 100, 1)} pp, ${formatSigned(bayesPhase5.absoluteDifference.ciHigh95 * 100, 1)} pp]\`)
- **Relative Lift ($p_b / p_c - 1$):** \`${formatSigned(bayesPhase5.relativeLift.mean * 100, 1)}%\` (95% Credible Interval: \`[${formatSigned(bayesPhase5.relativeLift.ciLow95 * 100, 1)}%, ${formatSigned(bayesPhase5.relativeLift.ciHigh95 * 100, 1)}%]\`)
- **Win Probability ($P(p_b > p_c)$):** **${(bayesPhase5.chanceToWin.variant_b * 100).toFixed(1)}%**
- **Interpretation:** ${findingText}`;
  }

  const reportMd = useZeroBaseline
    ? `# Local Experiment Telemetry & Independent Bayesian Report (Zero Baseline)

**Evaluation Timestamp:** ${new Date().toUTCString()}  
**Baseline Mode:** \`ZERO_BASELINE\` (No historical Cloud baseline subtracted)  
**Analytical Framework:** Independent Beta-Binomial conjugate posterior simulation

---

## 1. Observed Experiment Counts

| Arm | Exposures ($N$) | Conversions ($k$) | Conversion Rate ($p$) |
|---|---|---|---|
| **Control** | ${phase5Control.exposures} | ${phase5Control.conversions} | ${phase5Control.exposures > 0 ? `**${((phase5Control.conversions / phase5Control.exposures) * 100).toFixed(1)}%**` : 'N/A'} |
| **Variant B** | ${phase5Variant.exposures} | ${phase5Variant.conversions} | ${phase5Variant.exposures > 0 ? `**${((phase5Variant.conversions / phase5Variant.exposures) * 100).toFixed(1)}%**` : 'N/A'} |
| **Total** | **${totalPhase5Exposures}** | **${phase5Control.conversions + phase5Variant.conversions}** | — |

---

## 2. Sample Ratio Mismatch (SRM)

- **Observed:** ${srmPhase5.observed.control} Control / ${srmPhase5.observed.variant_b} Variant B
- **Chi-Square:** \`${srmPhase5.chiSquare}\` ($p = ${srmPhase5.pValue}$)
- **Status:** **${srmLabel}**

---

## 3. Independent Bayesian Inference

${section3Md}

---

*Generated by \`scripts/real-only-report.js --no-baseline\`.*
`
    : `# Real-Traffic Telemetry & Independent Bayesian Report

**Evaluation Timestamp:** ${new Date().toUTCString()}  
**Analytical Framework:** Independent Beta-Binomial conjugate posterior simulation with dual-snapshot baseline subtraction  
**Simpson's Paradox Guardrail:** Phase 5 (50/50 balanced allocation) is the **primary analysis**. Phase 2 (85/15 allocation) is partitioned and reported separately as historical context to avoid mixing differing time periods.

---

## 1. Dual-Snapshot Accounting & Data Provenance

| Data Layer | Period / Source | Control ($N_c$) | Control Clicks ($K_c$) | Variant B ($N_b$) | Variant B Clicks ($K_b$) | Total ($N$) | Allocation |
|---|---|---|---|---|---|---|---|
| **Snapshot 1** | Phase 1 Synthetic Baseline (27 Nov, 21:20 IST) | 107 | 71 | 94 | 56 | **201** | 50/50 (Simulated) |
| **Phase 2 Window** | Runtime Reallocation Window (21:41 ➔ 00:30 IST) | 9 | 2 | 0 | 0 | **9** | 85/15 (Runtime Test) |
| **Snapshot 2** | Cumulative Baseline at 50/50 Switch (00:30 IST) | 116 | 73 | 94 | 56 | **210** | Reference Snapshot |
| **Developer Tests** | Migration Smoke Tests (02:25 IST, per Amendment 2) | 4 | 3 | 0 | 0 | **4** | Excluded Internal |
| **Effective Baseline** | **Total Baseline Subtracted ($N_{\\text{Snap 2}} + N_{\\text{Internal}}$)** | **120** | **76** | **94** | **56** | **214** | **Subtracted Baseline** |
| **Cumulative Telemetry** | Flagsmith Cloud Warehouse (Current) | ${cumulative.control.exposures} | ${cumulative.control.conversions} | ${cumulative.variant_b.exposures} | ${cumulative.variant_b.conversions} | **${cumulative.control.exposures + cumulative.variant_b.exposures}** | Pooled |
| **Phase 5 Organic** | **Net Organic Traffic ($N_{\\text{cum}} - N_{\\text{Effective Baseline}}$)** | **${phase5Control.exposures}** | **${phase5Control.conversions}** | **${phase5Variant.exposures}** | **${phase5Variant.conversions}** | **${totalPhase5Exposures}** | **50/50 Balanced** |

### Timing, Telemetry Latency & Smoke Test Disclosures
1. **Dashboard Refresh Timestamp:** Snapshot 2 was recorded at wall-clock 00:30 IST on 28 Nov, reflecting Flagsmith Cloud telemetry processed and settled up to **00:25 IST** (due to warehouse ingestion latency). Phase 5 strictly counts events accumulating after this boundary.
2. **Phase 2 Internal Smoke Tests & Clicks:** Render deployment went live at 22:45 IST; \`PREREGISTRATION.md\` was formally committed at 23:48 IST. Of the 9 Phase 2 exposures, **4 were internal deployment smoke tests** (verifying cookie issuance, bot filtering, and conversion deduplication endpoints), and **both (2) Phase 2 clicks were internal tests** validating the deduplication mechanism. The remaining 5 visits (0 clicks) were early external visits arriving prior to the Phase 5 50/50 rebalance.
3. **Amendment 2 Developer Verification Exclusion:** At 02:25 IST on 28 Nov, 4 developer smoke test visits (3 clicks) were conducted on the replacement Render instance to verify container routing and conversion deduplication. In accordance with Pre-Registration Amendment 2, these internal tests are explicitly partitioned and excluded from organic Phase 5 evaluation based on actor identity.
4. **Team Testing Guardrail:** Internal contributors test strictly with \`DEMO_MODE=true\` in local environments. Team members are instructed not to browse the production Render URL during the live evaluation window to avoid distorting organic real-traffic counts.
5. **Simpson's Paradox Prevention:** Because Phase 2 operated at 85/15 with 0 Variant B exposures, pooling Phase 2 with Phase 5 would compare Control exposures from two distinct periods against Variant B from one. We strictly partition the analysis and report **Phase 5 as the primary evaluation**.

---

## 2. Partitioned Sample Ratio Mismatch (SRM)

### Phase 2 Window (85/15 Target, N=9)
- **Observed:** 9 Control / 0 Variant B
- **Expected:** 7.65 Control / 1.35 Variant B
- **Asymptotic Validity:** **FALSE** ($E_{\\text{variant}} = 1.35 < 5$). The chi-square approximation is mathematically invalid for this sample size.
- **Exact Binomial Probability:** $P(X = 0 \\mid p=0.15) = (0.85)^9 \\approx \\mathbf{23.2\\%}$. Having 0 Variant B visits is fully consistent with an 85/15 draw, but the sample is too small for statistical hypothesis testing.

### Phase 5 Primary Window (50/50 Balanced Target)
- **Observed:** ${phase5Control.exposures} Control / ${phase5Variant.exposures} Variant B
- **Chi-Square:** \`${srmPhase5.chiSquare}\` ($p = ${srmPhase5.pValue}$)
- **Status:** **${srmLabel}**

---

## 3. Independent Bayesian Inference (Phase 5 Primary Traffic)

${section3Md}

---

*Generated independently by \`scripts/real-only-report.js\` to guarantee transparent statistical partitioning.*
`;

  const defaultOut = useZeroBaseline
    ? path.join(__dirname, '../docs/LOCAL_EXPERIMENT_REPORT.md')
    : path.join(__dirname, '../docs/REAL_TRAFFIC_REPORT.md');
  const outputPath = options.outputPath === undefined ? defaultOut : options.outputPath;

  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, reportMd, 'utf8');
    console.log(`✅ Success! Report written to: ${outputPath}\n`);
  }

  return { phase5Control, phase5Variant, srmPhase5, bayesPhase5, reportMd };
}

if (require.main === module) {
  // Examples:
  //   Cloud Phase 5:  node scripts/real-only-report.js --cum-control-n=180 --cum-control-k=25 --cum-variant-n=175 --cum-variant-k=30
  //   Local zero base: node scripts/real-only-report.js --no-baseline --cum-control-n=60 --cum-control-k=9 --cum-variant-n=58 --cum-variant-k=14
  const args = process.argv.slice(2);
  const options = {
    noBaseline:
      args.includes('--no-baseline') ||
      String(process.env.ZERO_BASELINE || 'false').trim().toLowerCase() === 'true',
  };

  let cumControlN;
  let cumControlK;
  let cumVariantN;
  let cumVariantK;
  for (const arg of args) {
    if (arg.startsWith('--cum-control-n=')) cumControlN = parseInt(arg.split('=')[1], 10);
    if (arg.startsWith('--cum-control-k=')) cumControlK = parseInt(arg.split('=')[1], 10);
    if (arg.startsWith('--cum-variant-n=')) cumVariantN = parseInt(arg.split('=')[1], 10);
    if (arg.startsWith('--cum-variant-k=')) cumVariantK = parseInt(arg.split('=')[1], 10);
    if (arg.startsWith('--output=')) options.outputPath = arg.split('=')[1];
  }

  if (!Number.isNaN(cumControlN) && cumControlN !== undefined && !Number.isNaN(cumVariantN) && cumVariantN !== undefined) {
    options.cumulative = {
      control: { exposures: cumControlN, conversions: cumControlK || 0 },
      variant_b: { exposures: cumVariantN, conversions: cumVariantK || 0 },
    };
  }

  generateRealOnlyReport(options);
}

module.exports = {
  sampleBeta,
  sampleGamma,
  computeBayesianPosterior,
  generateRealOnlyReport,
  ZERO_BASELINE,
  SNAPSHOT_1,
  SNAPSHOT_2,
  PHASE_2_WINDOW,
  AMENDMENT_2_INTERNAL_TESTS,
  EFFECTIVE_BASELINE,
};

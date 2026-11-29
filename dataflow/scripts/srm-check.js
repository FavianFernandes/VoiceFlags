/**
 * Sample Ratio Mismatch (SRM) Diagnostic Utility
 * 
 * Performs a Pearson's Chi-Square Goodness-of-Fit test on observed variant counts
 * against the configured traffic split. Flags sample ratio mismatches that indicate
 * caching issues, bot filtering anomalies, or bucketing defects.
 */

// Approximate complementary error function for df=1 chi-square p-value
function erf(x) {
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741;
  const a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const sign = x < 0 ? -1 : 1;
  x = Math.abs(x);
  const t = 1.0 / (1.0 + p * x);
  const y = 1.0 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return sign * y;
}

// Exact binomial probability P(X = k) = (n choose k) * p^k * (1-p)^(n-k)
function exactBinomialProb(n, k, p) {
  if (k < 0 || k > n) return 0;
  let logComb = 0;
  for (let i = 1; i <= k; i++) {
    logComb += Math.log(n - i + 1) - Math.log(i);
  }
  return Math.exp(logComb + k * Math.log(p) + (n - k) * Math.log(1 - p));
}

function calculateSRM(observedControl, observedVariant, expectedControlRatio = 0.50) {
  const total = observedControl + observedVariant;
  if (total === 0) {
    return {
      total: 0,
      observed: { control: 0, variant_b: 0 },
      expected: { control: 0, variant_b: 0 },
      chiSquare: 0,
      pValue: 1,
      srmDetected: false,
      isAsymptoticallyValid: false,
      warning: 'Zero exposures',
    };
  }

  const expectedVariantRatio = 1.0 - expectedControlRatio;
  const expectedControl = total * expectedControlRatio;
  const expectedVariant = total * expectedVariantRatio;

  const chiSquare =
    Math.pow(observedControl - expectedControl, 2) / expectedControl +
    Math.pow(observedVariant - expectedVariant, 2) / expectedVariant;

  // With 1 degree of freedom (2 variants), p-value = 1 - erf(sqrt(chi2 / 2))
  const pValue = 1.0 - erf(Math.sqrt(chiSquare / 2.0));
  const srmDetected = pValue < 0.01; // Alpha = 0.01 threshold for SRM
  const isAsymptoticallyValid = expectedControl >= 5 && expectedVariant >= 5;

  let warning = null;
  if (!isAsymptoticallyValid) {
    warning = `Expected cell count < 5 (Control: ${expectedControl.toFixed(2)}, Variant: ${expectedVariant.toFixed(2)}). Asymptotic chi-square test is invalid; exact binomial evaluation required.`;
  }

  return {
    total,
    observed: { control: observedControl, variant_b: observedVariant },
    expected: { control: Number(expectedControl.toFixed(2)), variant_b: Number(expectedVariant.toFixed(2)) },
    chiSquare: Number(chiSquare.toFixed(4)),
    pValue: Number(pValue.toFixed(6)),
    srmDetected,
    isAsymptoticallyValid,
    warning,
  };
}

// Standalone execution runner
if (require.main === module) {
  console.log('====================================================');
  console.log('📊 SAMPLE RATIO MISMATCH (SRM) DIAGNOSTIC');
  console.log('====================================================\n');

  // Test case 1: Initial 50/50 test run (107 vs 94)
  console.log('Evaluating Run 1 (Phase 1 Baseline, 50/50 target, Observed: 107 vs 94):');
  const run1 = calculateSRM(107, 94, 0.50);
  console.log(`  • Total Exposures: ${run1.total}`);
  console.log(`  • Expected Counts: ${run1.expected.control} Control / ${run1.expected.variant_b} Variant B`);
  console.log(`  • Chi-Square Stat: ${run1.chiSquare}`);
  console.log(`  • p-value:         ${run1.pValue}`);
  if (run1.srmDetected) {
    console.log('  ❌ RESULT: Severe SRM Detected (p < 0.01)! Data invalid.\n');
  } else {
    console.log('  ✅ RESULT: No SRM detected (p >= 0.01). Sample ratio is statistically valid.\n');
  }

  // Test case 2: Phase 2 Real Traffic Allocation Window (85/15 target, observed: 9 vs 0)
  console.log('Evaluating Phase 2 Runtime Allocation Window (85/15 target, Observed: 9 vs 0):');
  const run2 = calculateSRM(9, 0, 0.85);
  const exactP0 = exactBinomialProb(9, 0, 0.15);
  console.log(`  • Total Exposures: ${run2.total}`);
  console.log(`  • Expected Counts: ${run2.expected.control} Control / ${run2.expected.variant_b} Variant B`);
  console.log(`  • Chi-Square Stat: ${run2.chiSquare} (Asymptotic validity: FALSE, E_variant = 1.35 < 5)`);
  console.log(`  • Exact Binomial P(X=0 | p=0.15): ${(exactP0 * 100).toFixed(2)}%`);
  console.log('  ⚠️ NOTE: Expected Variant B is 1.35 (< 5), so chi-square asymptotic approximation is invalid.');
  console.log(`  ✅ RESULT: 0 of 9 is consistent with an 85/15 binomial draw (P=23.2%), but sample size is too small for asymptotic testing.\n`);
}

module.exports = { calculateSRM, exactBinomialProb };

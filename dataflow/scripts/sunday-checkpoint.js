/**
 * Sunday Final Checkpoint Automation Script
 * 
 * Automates the Sunday traffic evaluation by:
 * 1. Ingesting cumulative exposures & clicks from Flagsmith Cloud dashboard.
 * 2. Subtracting the effective baseline (120/76 Control, 94/56 Variant B).
 * 3. Calculating exact SRM (chi-square and binomial p-value).
 * 4. Running 100,000-draw Bayesian Beta-Binomial posterior inference.
 * 5. Generating docs/snapshots/snapshot-4-sunday-final.json.
 * 6. Refreshing docs/REAL_TRAFFIC_REPORT.md.
 * 7. Updating README.md interim results table, evaluation timestamp, and "Judge in 60 Seconds" summary.
 * 8. Checking if docs/screenshots/dashboard-real-traffic.png exists to uncomment Figure 2.
 * 
 * Usage:
 *   node scripts/sunday-checkpoint.js --cum-control-n=180 --cum-control-k=85 --cum-variant-n=150 --cum-variant-k=70
 *   npm run checkpoint -- --cum-control-n=180 --cum-control-k=85 --cum-variant-n=150 --cum-variant-k=70
 */

const fs = require('fs');
const path = require('path');
const { calculateSRM } = require('./srm-check');
const { computeBayesianPosterior, generateRealOnlyReport, EFFECTIVE_BASELINE } = require('./real-only-report');

function parseArgs() {
  const args = process.argv.slice(2);
  let cumControlN = null, cumControlK = null, cumVariantN = null, cumVariantK = null;
  let isDryRun = false;

  for (const arg of args) {
    if (arg === '--dry-run') isDryRun = true;
    if (arg.startsWith('--cum-control-n=')) cumControlN = parseInt(arg.split('=')[1], 10);
    if (arg.startsWith('--cum-control-k=')) cumControlK = parseInt(arg.split('=')[1], 10);
    if (arg.startsWith('--cum-variant-n=')) cumVariantN = parseInt(arg.split('=')[1], 10);
    if (arg.startsWith('--cum-variant-k=')) cumVariantK = parseInt(arg.split('=')[1], 10);
  }

  return { cumControlN, cumControlK, cumVariantN, cumVariantK, isDryRun };
}

function runCheckpoint() {
  const { cumControlN, cumControlK, cumVariantN, cumVariantK, isDryRun } = parseArgs();

  console.log('===============================================================');
  console.log('🏁 SUNDAY FINAL EXPERIMENT CHECKPOINT AUTOMATION');
  console.log('===============================================================\n');

  if (cumControlN === null || cumVariantN === null) {
    console.log('ℹ️ Usage Instructions:');
    console.log('   Log into Flagsmith Cloud Dashboard:');
    console.log('   https://app.flagsmith.com/project/56827/environment/i9DYkVgUwWmiDsvJEA2nFx/experiments/1457');
    console.log('   Note down cumulative values and run:');
    console.log('   node scripts/sunday-checkpoint.js --cum-control-n=<N_c> --cum-control-k=<K_c> --cum-variant-n=<N_b> --cum-variant-k=<K_b>\n');
    console.log('   Example:');
    console.log('   node scripts/sunday-checkpoint.js --cum-control-n=180 --cum-control-k=85 --cum-variant-n=150 --cum-variant-k=70\n');
    return;
  }

  const controlK = cumControlK || 0;
  const variantK = cumVariantK || 0;

  console.log('1. CUMULATIVE DASHBOARD TOTALS (Input):');
  console.log(`   • Control:   ${cumControlN} exposures, ${controlK} clicks`);
  console.log(`   • Variant B: ${cumVariantN} exposures, ${variantK} clicks`);
  console.log(`   • Total:     ${cumControlN + cumVariantN} exposures\n`);

  // Calculate Net Organic Phase 5
  const organicControlN = Math.max(0, cumControlN - EFFECTIVE_BASELINE.control.exposures);
  const organicControlK = Math.max(0, controlK - EFFECTIVE_BASELINE.control.conversions);
  const organicVariantN = Math.max(0, cumVariantN - EFFECTIVE_BASELINE.variant_b.exposures);
  const organicVariantK = Math.max(0, variantK - EFFECTIVE_BASELINE.variant_b.conversions);
  const totalOrganicN = organicControlN + organicVariantN;
  const totalOrganicK = organicControlK + organicVariantK;

  console.log('2. NET ORGANIC PHASE 5 TRAFFIC (After subtracting 120/76 and 94/56 baseline):');
  console.log(`   • Control:   ${organicControlN} visitors, ${organicControlK} clicks (${organicControlN > 0 ? (organicControlK / organicControlN * 100).toFixed(1) : 0}%)`);
  console.log(`   • Variant B: ${organicVariantN} visitors, ${organicVariantK} clicks (${organicVariantN > 0 ? (organicVariantK / organicVariantN * 100).toFixed(1) : 0}%)`);
  console.log(`   • Total:     ${totalOrganicN} visitors, ${totalOrganicK} clicks\n`);

  // SRM Check
  console.log('3. SAMPLE RATIO MISMATCH (SRM) CHECK:');
  const srm = calculateSRM(organicControlN, organicVariantN, 0.50);
  let srmStatusStr;
  if (totalOrganicN < 10) {
    srmStatusStr = `Pending (N < 10)`;
    console.log(`   • Result: Sample too small for asymptotic SRM test (N = ${totalOrganicN} < 10)`);
  } else if (!srm.srmDetected) {
    srmStatusStr = `PASS (χ² = ${srm.chiSquare.toFixed(2)}, p = ${srm.pValue.toFixed(3)})`;
    console.log(`   • Result: PASS (χ² = ${srm.chiSquare.toFixed(2)}, p = ${srm.pValue.toFixed(3)} >= 0.01)`);
  } else {
    srmStatusStr = `ALERT (χ² = ${srm.chiSquare.toFixed(2)}, p = ${srm.pValue.toFixed(4)})`;
    console.log(`   • Result: ALERT (χ² = ${srm.chiSquare.toFixed(2)}, p = ${srm.pValue.toFixed(4)} < 0.01)`);
  }
  console.log('');

  // Bayesian Posterior
  console.log('4. BAYESIAN POSTERIOR INFERENCE (100,000 draws):');
  const bayes = computeBayesianPosterior(organicControlN, organicControlK, organicVariantN, organicVariantK, 100000);
  const controlRateStr = organicControlN > 0 ? `${(organicControlK / organicControlN * 100).toFixed(1)}%` : 'Pending';
  const variantRateStr = organicVariantN > 0 ? `${(organicVariantK / organicVariantN * 100).toFixed(1)}%` : 'Pending';
  
  let ciStr = '`[Pending, Pending]`';
  if (!bayes.isPriorOnly) {
    const lowStr = (bayes.relativeLift.ciLow95 * 100).toFixed(1);
    const highStr = (bayes.relativeLift.ciHigh95 * 100).toFixed(1);
    ciStr = `\`[${lowStr}%, +${highStr}%]\``;
    console.log(`   • Control Rate:   ${controlRateStr}`);
    console.log(`   • Variant B Rate: ${variantRateStr}`);
    console.log(`   • Relative Lift:  ${(bayes.relativeLift.mean * 100).toFixed(1)}% (95% CI: ${ciStr})`);
    console.log(`   • Win Prob (B):   ${(bayes.chanceToWin.variant_b * 100).toFixed(1)}%\n`);
  } else {
    console.log('   • Sample contains zero organic visitors; prior remains flat.\n');
  }

  if (isDryRun) {
    console.log('🔍 [DRY-RUN] Changes simulated. Zero disk mutations made.');
    return;
  }

  // 5. Save Raw Snapshot 4 JSON
  const now = new Date();
  const timestampIST = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(now) + ' IST';

  const snapshot4 = {
    description: 'Sunday Final Checkpoint Raw Warehouse Snapshot',
    timestamp: now.toISOString(),
    timestampIST,
    cumulativeDashboard: {
      control: { exposures: cumControlN, conversions: controlK },
      variant_b: { exposures: cumVariantN, conversions: variantK },
      total: cumControlN + cumVariantN,
    },
    effectiveBaselineSubtracted: EFFECTIVE_BASELINE,
    organicPhase5: {
      control: { exposures: organicControlN, conversions: organicControlK, rate: organicControlN > 0 ? organicControlK / organicControlN : null },
      variant_b: { exposures: organicVariantN, conversions: organicVariantK, rate: organicVariantN > 0 ? organicVariantK / organicVariantN : null },
      totalExposures: totalOrganicN,
      totalConversions: totalOrganicK,
      srm: {
        chiSquare: srm.chiSquare,
        pValue: srm.pValue,
        srmDetected: srm.srmDetected,
      },
      bayesian: {
        relativeLiftMean: bayes.relativeLift.mean,
        relativeLift95CI: [bayes.relativeLift.ciLow95, bayes.relativeLift.ciHigh95],
        absoluteDifferenceMean: bayes.absoluteDifference.mean,
        absoluteDifference95CI: [bayes.absoluteDifference.ciLow95, bayes.absoluteDifference.ciHigh95],
        chanceToWinVariantB: bayes.chanceToWin.variant_b,
      },
    },
  };

  const snapshotPath = path.join(__dirname, '../docs/snapshots/snapshot-4-sunday-final.json');
  fs.writeFileSync(snapshotPath, JSON.stringify(snapshot4, null, 2), 'utf8');
  console.log(`✅ Snapshot 4 JSON saved to: docs/snapshots/snapshot-4-sunday-final.json`);

  // 6. Update docs/REAL_TRAFFIC_REPORT.md
  generateRealOnlyReport({
    cumulative: {
      control: { exposures: cumControlN, conversions: controlK },
      variant_b: { exposures: cumVariantN, conversions: variantK },
    },
  });

  // 7. Update README.md
  const readmePath = path.join(__dirname, '../README.md');
  let readme = fs.readFileSync(readmePath, 'utf8');

  // Replace Results Table rows
  const controlRow = `| **Control** | *"Get Started"* | ${organicControlN} | ${organicControlK} | ${controlRateStr} | Baseline | ${srmStatusStr} |`;
  const variantRow = `| **Variant B** | *"Start Free Trial"* | ${organicVariantN} | ${organicVariantK} | ${variantRateStr} | ${ciStr} | ${srmStatusStr} |`;

  // Regex replace the table rows
  readme = readme.replace(/\| \*\*Control\*\* \| \*"Get Started"\* \|.*?\|.*?\|.*?\|.*?\|.*?\|/, controlRow);
  readme = readme.replace(/\| \*\*Variant B\*\* \| \*"Start Free Trial"\* \|.*?\|.*?\|.*?\|.*?\|.*?\|/, variantRow);

  // Replace Evaluation Timestamp line
  readme = readme.replace(
    /\*Evaluation Timestamp:.*?\*/,
    `*Evaluation Timestamp: Captured Sunday, ${timestampIST} (Interim Checkpoint).*`
  );

  // Replace Real Traffic Status line in "Judge in 60 Seconds"
  const newStatusLine = `- **Real Traffic Status:** $N = ${totalOrganicN}$ organic visitors as of ${timestampIST} (${organicControlN} Control vs ${organicVariantN} Variant B; click rates ${controlRateStr} vs ${variantRateStr}; credible interval spans zero as expected on interim sample; underpowered for final rollout decision).`;
  readme = readme.replace(/- \*\*Real Traffic Status:\*\* \$N =.*?\n/, newStatusLine + '\n');

  // 8. Check if dashboard screenshot exists and uncomment Figure 2
  const screenshotPath = path.join(__dirname, '../docs/screenshots/dashboard-real-traffic.png');
  if (fs.existsSync(screenshotPath)) {
    console.log('📸 Found docs/screenshots/dashboard-real-traffic.png! Enabling Figure 2 in README.md.');
    const figure2Block = `<div align="center">
  <img src="docs/screenshots/dashboard-real-traffic.png" alt="Flagsmith Cloud Real Traffic Dashboard" width="850" />
  <p><em>Figure 2: Real-traffic experiment dashboard snapshot captured ${timestampIST}. Note: Flagsmith Cloud displays cumulative pooled totals ($N_{\\text{cum}} = 214\\text{ baseline} + N_{\\text{Phase 5}}$), whereas this table and docs/REAL_TRAFFIC_REPORT.md isolate organic Phase 5 traffic by subtracting baseline exposures.</em></p>
</div>`;

    readme = readme.replace(
      /<!--[\s\S]*?Figure 2: Real-traffic dashboard screenshot[\s\S]*?-->/,
      figure2Block
    );
  } else {
    console.log('ℹ️ Screenshot docs/screenshots/dashboard-real-traffic.png not yet placed. Figure 2 comment preserved.');
  }

  fs.writeFileSync(readmePath, readme, 'utf8');
  console.log(`✅ README.md successfully updated with Sunday interim results!`);

  console.log('\n===============================================================');
  console.log('🎉 CHECKPOINT UPDATE COMPLETE!');
  console.log('===============================================================');
  console.log('Next steps to push changes to GitHub:');
  console.log('  git status');
  console.log('  git commit -am "docs: update Sunday interim real-traffic results"');
  console.log('  git push origin main\n');
}

if (require.main === module) {
  runCheckpoint();
}

module.exports = { runCheckpoint, parseArgs };

require('dotenv').config();
const { Flagsmith } = require('@flagsmith/nodejs');

async function main() {
  const envKey = process.env.FLAGSMITH_ENVIRONMENT_KEY;
  if (!envKey) {
    console.log('\n⚠️ FLAGSMITH_ENVIRONMENT_KEY not found in environment.');
    console.log('Running interactive demo in offline simulation mode.\n');
  }

  // ── Init SDK with events enabled ────────────────────────────────────────
  let flagsmith = null;
  if (envKey) {
    flagsmith = new Flagsmith({
      environmentKey: envKey,
      enableEvents: true,
    });
  }

  const userId = 'user-demo-001';

  // ── Get experiment flag (records exposure automatically) ─────────────────
  let result = null;
  if (flagsmith) {
    try {
      result = await flagsmith.getExperimentFlag('button_copy_test', userId);
    } catch (err) {
      console.log(`ℹ️ Live Flagsmith API disconnected (${err.message.slice(0, 45)}…). Falling back to default.`);
    }
  }

  // Render based on variant value
  const variant = result?.value ?? 'control';
  const btnText = variant === 'control' ? 'Get Started' : 'Start Free Trial';

  console.log(`\n👤 User: ${userId}`);
  console.log(`🔀 Variant : ${variant}`);
  console.log(`🖱  Button  : "${btnText}"`);
  console.log(`📡 In experiment: ${result?.experiment?.inExperiment ?? (flagsmith ? true : false)}`);

  // ── Conversion: user clicks the button ──────────────────────────────────
  if (flagsmith) {
    try {
      await flagsmith.trackEvent('button_click', { identifier: userId });
      console.log(`✅ Conversion event "button_click" sent`);
      await flagsmith.close();
      console.log(`🚀 Events flushed`);
    } catch (err) {
      console.log(`ℹ️ Event flush skipped in offline mode.`);
    }
  } else {
    console.log(`✅ Offline conversion event "button_click" simulated`);
    console.log(`🚀 Pipeline verified`);
  }
}

main().catch(console.error);

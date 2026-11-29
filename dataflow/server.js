require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const crypto = require('crypto');
const { Flagsmith } = require('@flagsmith/nodejs');
const {
  getConfig,
  buildFlagsmithSdkOptions,
  buildDashboardExperimentUrl,
} = require('./lib/flagsmith-config');
const {
  DEFAULT_UI_FLAGS,
  hexToRgbTuple,
  createUiFlagsService,
} = require('./lib/ui-flags');

// ── Security & Formatting Helpers ────────────────────────────────────────────
const UID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BOT_UA_RE =
  /bot|googlebot|crawler|spider|robot|crawling|headless|whatsapp|facebookexternalhit|slack|preview|curl|wget|python|urllib|axios|fetch/i;
const isBot = (ua) => BOT_UA_RE.test(ua || '');

const MAX_TRACKED_SESSIONS = 50000;

const rate = (conversions, exposures) =>
  exposures > 0 ? ((conversions / exposures) * 100).toFixed(1) : '0.0';

const esc = (str) =>
  String(str ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function isVoiceFlagsWidgetEnabled(config, env = process.env) {
  const rawEnabled =
    config && config.voiceflagsWidgetEnabled !== undefined
      ? config.voiceflagsWidgetEnabled
      : String(env.VOICEFLAGS_WIDGET_ENABLED || 'false').trim().toLowerCase() === 'true';
  const optedIn = String(rawEnabled).trim().toLowerCase() === 'true';
  return Boolean(optedIn && config && config.demoMode === true && !config.isProduction &&
    String(config.nodeEnv || env.NODE_ENV || '').trim().toLowerCase() !== 'production');
}

/**
 * Evaluate a feature flag using @flagsmith/nodejs v9.5.0 semantics:
 * - emitExposure=true:  calls getExperimentFlag() (requires enableEvents=true)
 *                       and records an experiment exposure event.
 * - emitExposure=false: calls getIdentityFlags(identifier) then getFlag(featureName),
 *                       returning flag, variant, and experiment enrollment metadata
 *                       without emitting exposure telemetry.
 */
async function evaluateExperimentFlag(sdkClient, featureName, identifier, { emitExposure }) {
  if (emitExposure) {
    return sdkClient.getExperimentFlag(featureName, identifier);
  }
  const identityFlags = await sdkClient.getIdentityFlags(identifier);
  return identityFlags.getFlag(featureName);
}

/**
 * Bounded Map setter to prevent unbounded in-memory growth.
 *
 * IN-MEMORY STORAGE LIMITATIONS:
 * 1. Session exposure and conversion deduplication maps live inside this Node.js
 *    process and reset on container restart/redeploy.
 * 2. State is not shared across multiple horizontal replicas/workers.
 * 3. Entries beyond MAX_TRACKED_SESSIONS are evicted FIFO.
 * For multi-replica production deployments, back exposedSessions and
 * conversionState with Redis or a persistent database with atomic SETNX/UNIQUE locks.
 */
function boundedMapSet(map, key, value, maxEntries = MAX_TRACKED_SESSIONS) {
  if (!map.has(key) && map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

function createApp(options = {}) {
  const config = options.config || getConfig(process.env);
  const envKey = config.environmentKey;

  if (!options.flagsmith && !envKey) {
    throw new Error('FLAGSMITH_ENVIRONMENT_KEY is missing from environment.');
  }

  // Primary Experiment SDK client (Experiment Sandbox):
  // Supports configurable flag evaluation (apiUrl) and nested eventProcessorConfig.eventsApiUrl.
  // When DEMO_MODE=true, enableEvents is false and routes use getIdentityFlags().getFlag()
  // instead of getExperimentFlag() so zero exposure telemetry is emitted.
  const flagsmith =
    options.flagsmith ||
    new Flagsmith(
      buildFlagsmithSdkOptions({
        environmentKey: envKey,
        sdkApiUrl: config.sdkApiUrl,
        eventsApiUrl: config.eventsApiUrl,
        enableEvents: !config.demoMode,
      })
    );

  // Separate non-emitting SDK client strictly for candidate identity probing
  // in /api/test-variant/:target and DEMO_MODE simulation (dev/test mode only).
  const probeFlagsmith =
    options.probeFlagsmith ||
    (options.flagsmith
      ? options.flagsmith
      : new Flagsmith(
          buildFlagsmithSdkOptions({
            environmentKey: envKey,
            sdkApiUrl: config.sdkApiUrl,
            eventsApiUrl: config.eventsApiUrl,
            enableEvents: false,
          })
        ));

  // Independent UI Feature Flag client (DataFlow Development):
  // Uses FLAGSMITH_UI_ENVIRONMENT_KEY with enableEvents: false and getEnvironmentFlags().
  const uiFlagsService =
    options.uiFlagsService ||
    createUiFlagsService({
      config,
      flagsmith: options.uiFlagsmith || null,
    });

  const COOKIE = {
    maxAge: 30 * 864e5, // 30 days
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProduction,
  };

  const dashboardUrl = buildDashboardExperimentUrl(config);
  const voiceflagsWidgetEnabled = isVoiceFlagsWidgetEnabled(
    config,
    options.env || process.env
  );

  const app = express();
  app.use(cookieParser());
  app.use(express.json());

  // Anti-caching: prevents CDNs or browsers from caching variant assignments across users
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  });

  // ── In-Memory Session Telemetry & Authoritative Server-Side State ───────────
  const appStats = {
    control: { exposures: 0, conversions: 0 },
    variant_b: { exposures: 0, conversions: 0 },
    sources: {},
  };

  // Authoritative server-side exposure registry: uid -> { variantKey, isEnrolled, exposedAt }
  const exposedSessions = new Map();
  // Atomic conversion deduplication guard: uid -> 'pending' | 'converted'
  const conversionState = new Map();

  // Circular buffer for real events only (max 8)
  const realEventLog = [];
  function logRealEvent(type, identifier, details = '') {
    realEventLog.unshift({
      type,
      id: identifier ? `${identifier.slice(0, 8)}…` : 'anonymous',
      details,
      time: new Date().toLocaleTimeString(),
    });
    if (realEventLog.length > 8) realEventLog.pop();
  }

  // ── Route: Main Landing Page ────────────────────────────────────────────────
  app.get('/', async (req, res) => {
    const userAgent = req.headers['user-agent'] || '';

    // Bot filtering: Exclude crawlers from telemetry and cookie assignment
    if (isBot(userAgent)) {
      return res.send(
        renderHTML({
          userId: 'bot-crawler-session',
          variantKey: 'control',
          buttonText: config.controlValue,
          isEnrolled: false,
          flagReason: 'BOT_EXCLUDED',
          alreadyClicked: false,
          appStats,
          realEventLog,
          config,
          dashboardUrl,
          initialUiFlags: { ...DEFAULT_UI_FLAGS },
        })
      );
    }

    let userId = req.cookies?.uid;

    // Validate cookie against UUID pattern
    if (!UID_RE.test(userId || '')) {
      userId = crypto.randomUUID();
      res.cookie('uid', userId, COOKIE);
    }

    let variantKey = 'control';
    let buttonText = config.controlValue;
    let isEnrolled = false;
    let flagReason = 'EVALUATION_PENDING';
    let evaluationSuccess = false;

    try {
      const flag = await evaluateExperimentFlag(flagsmith, config.experimentFlag, userId, {
        emitExposure: !config.demoMode,
      });
      if (flag && flag.enabled) {
        evaluationSuccess = true;
        variantKey = flag.value === config.variantBValue ? 'variant_b' : 'control';
        buttonText = variantKey === 'variant_b' ? config.variantBValue : config.controlValue;
        isEnrolled = !!flag.experiment?.inExperiment;
        flagReason = flag.reason || (isEnrolled ? 'TARGETING_MATCH' : 'NOT_ENROLLED');
      }
    } catch (err) {
      console.error(
        `⚠️ Flagsmith evaluation failed for ${userId} (falling back to control):`,
        err.message
      );
      flagReason = 'FALLBACK_CONTROL';
    }

    // Record authoritative server-side exposure once per identity session
    if (evaluationSuccess && isEnrolled) {
      if (!exposedSessions.has(userId)) {
        boundedMapSet(exposedSessions, userId, {
          variantKey,
          isEnrolled: true,
          exposedAt: Date.now(),
        });
        appStats[variantKey].exposures++;
        const sourceKey =
          String(req.query?.src || 'direct')
            .replace(/[^a-z0-9_-]/gi, '')
            .slice(0, 32) || 'direct';
        appStats.sources[sourceKey] = (appStats.sources[sourceKey] || 0) + 1;
        logRealEvent(
          config.demoMode ? 'demo_exposure' : 'exposure',
          userId,
          `Arm: ${variantKey}${config.demoMode ? ' (demo)' : ''}`
        );
      } else {
        const existing = exposedSessions.get(userId);
        existing.variantKey = variantKey;
      }
    }

    // Retrieve independent UI feature flags without touching experiment client or telemetry
    const uiState = await uiFlagsService.getUiFlags();
    const alreadyClicked = conversionState.get(userId) === 'converted';

    res.send(
      renderHTML({
        userId,
        variantKey,
        buttonText,
        isEnrolled,
        flagReason,
        alreadyClicked,
        appStats,
        realEventLog,
        config,
        dashboardUrl,
        initialUiFlags: uiState.flags,
        voiceflagsWidgetEnabled,
      })
    );
  });

  // ── Route: Live UI Feature Flags Endpoint (Sanitized, Zero Credentials) ────
  app.get('/api/ui-flags', async (_req, res) => {
    const uiState = await uiFlagsService.getUiFlags();
    return res.json({
      ok: Boolean(uiState.ok),
      configured: Boolean(uiState.configured),
      source: uiState.source,
      flags: {
        dark_mode: Boolean(uiState.flags.dark_mode),
        announcement_banner: Boolean(uiState.flags.announcement_banner),
        announcement_text: String(uiState.flags.announcement_text || DEFAULT_UI_FLAGS.announcement_text),
        analytics_panel: Boolean(uiState.flags.analytics_panel),
        accent_color: String(uiState.flags.accent_color || DEFAULT_UI_FLAGS.accent_color),
        chat_widget: Boolean(uiState.flags.chat_widget),
      },
      updatedAt: uiState.updatedAt,
    });
  });

  // ── Route: Conversion Endpoint (Server-side eligibility & atomic dedupe) ───
  app.post('/api/convert', async (req, res) => {
    const userId = req.cookies?.uid;

    // Zero-trust validation: never trust client-supplied exposed/variant/clicked cookies.
    if (!UID_RE.test(userId || '')) {
      return res.status(400).json({
        error: 'Invalid or missing session identity. Conversion rejected.',
      });
    }

    const sessionRecord = exposedSessions.get(userId);
    if (!sessionRecord || !sessionRecord.isEnrolled) {
      return res.status(400).json({
        error:
          'No verified server-side exposure found for this session. Reload the page before converting.',
      });
    }

    const vKey = sessionRecord.variantKey === 'variant_b' ? 'variant_b' : 'control';

    // Atomic in-process deduplication (prevents concurrent double-submissions and cookie clearing)
    const currentState = conversionState.get(userId);
    if (currentState === 'converted' || currentState === 'pending') {
      return res.json({
        ok: true,
        deduped: true,
        demoMode: config.demoMode,
        appStats,
        variant: vKey,
      });
    }

    // Reserve conversion synchronously BEFORE awaiting external telemetry I/O
    boundedMapSet(conversionState, userId, 'pending');

    try {
      if (config.demoMode) {
        console.log(
          `[DEMO MODE] Conversion recorded locally for ${userId} (Flagsmith telemetry bypassed)`
        );
      } else {
        await flagsmith.trackEvent(config.conversionEvent, { identifier: userId });
      }

      conversionState.set(userId, 'converted');
      appStats[vKey].conversions++;
      res.cookie('clicked', '1', COOKIE);
      logRealEvent(
        config.demoMode ? 'demo_conversion' : config.conversionEvent,
        userId,
        `Goal: ${config.conversionEvent} on ${vKey}${config.demoMode ? ' (demo)' : ''}`
      );

      return res.json({
        ok: true,
        deduped: false,
        demoMode: config.demoMode,
        appStats,
        variant: vKey,
      });
    } catch (err) {
      // Release lock on transient tracking failure so a legitimate retry can succeed
      conversionState.delete(userId);
      console.error('Error tracking conversion event:', err.message);
      return res.status(500).json({ error: 'Failed to record conversion event' });
    }
  });

  // ── Route: Reset Identity (Restricted to dev/test modes) ───────────────────
  app.get('/api/reset-identity', (req, res) => {
    if (!config.allowDevEndpoints) {
      return res.status(403).json({
        error: 'Identity reset endpoint is restricted to development and testing modes.',
      });
    }

    const prevUid = req.cookies?.uid;
    if (prevUid) {
      exposedSessions.delete(prevUid);
      conversionState.delete(prevUid);
    }

    const newUserId = crypto.randomUUID();
    res.cookie('uid', newUserId, COOKIE);
    res.clearCookie('clicked');
    return res.redirect('/');
  });

  // ── Route: Dedicated Variant Switcher (Dev/test only; non-emitting probe) ──
  app.get('/api/test-variant/:target', async (req, res) => {
    if (!config.allowDevEndpoints) {
      return res.status(403).json({
        error: 'Forced variant selection is restricted to development and testing modes.',
      });
    }

    const target = req.params.target === 'variant_b' ? 'variant_b' : 'control';
    let foundId = crypto.randomUUID();

    // Probe candidate identities using non-emitting getIdentityFlags().getFlag()
    // so probing never generates unwanted experiment exposures.
    for (let i = 0; i < 30; i++) {
      const candidateId = crypto.randomUUID();
      try {
        const flag = await evaluateExperimentFlag(
          probeFlagsmith,
          config.experimentFlag,
          candidateId,
          { emitExposure: false }
        );
        const isVB = flag?.value === config.variantBValue;
        if ((target === 'variant_b' && isVB) || (target === 'control' && !isVB)) {
          foundId = candidateId;
          break;
        }
      } catch (_) {
        break;
      }
    }

    const prevUid = req.cookies?.uid;
    if (prevUid) {
      exposedSessions.delete(prevUid);
      conversionState.delete(prevUid);
    }

    res.cookie('uid', foundId, COOKIE);
    res.clearCookie('clicked');
    return res.redirect('/');
  });

  // ── Route: Live Telemetry API ──────────────────────────────────────────────
  app.get('/api/telemetry', (_req, res) => {
    res.json({
      demoMode: config.demoMode,
      appStats,
      rates: {
        control: rate(appStats.control.conversions, appStats.control.exposures),
        variant_b: rate(appStats.variant_b.conversions, appStats.variant_b.exposures),
      },
      realEventLog,
    });
  });

  // ── Route: Gated Simulator (Dev/test + ENABLE_SIM=true only) ───────────────
  app.post('/api/simulate-batch', async (req, res) => {
    if (!config.enableSim) {
      return res.status(403).json({
        error: 'Simulation endpoint is disabled outside explicit development/testing modes.',
      });
    }

    const rawCount = parseInt(req.body?.count, 10);
    const count = Math.min(Math.max(Number.isNaN(rawCount) ? 10 : rawCount, 1), 50);

    const simulatedControl = { exposures: 0, conversions: 0 };
    const simulatedVariant = { exposures: 0, conversions: 0 };
    let unenrolled = 0;
    let errors = 0;

    // In DEMO_MODE, use non-emitting getIdentityFlags().getFlag() on probeFlagsmith;
    // in live non-production simulation, use event-emitting getExperimentFlag().
    const simClient = config.demoMode ? probeFlagsmith : flagsmith;

    for (let i = 0; i < count; i++) {
      const simUserId = `sim_${crypto.randomUUID()}`;
      try {
        const flag = await evaluateExperimentFlag(
          simClient,
          config.experimentFlag,
          simUserId,
          { emitExposure: !config.demoMode }
        );

        // Count synthetic users ONLY when successfully enrolled in the experiment.
        const isEnrolled = Boolean(flag && flag.enabled && flag.experiment?.inExperiment);
        if (!isEnrolled) {
          unenrolled++;
          continue;
        }

        const isVariant = flag.value === config.variantBValue;
        if (isVariant) {
          simulatedVariant.exposures++;
          if (Math.random() < 0.6) {
            if (!config.demoMode) {
              await simClient.trackEvent(config.conversionEvent, { identifier: simUserId });
            }
            simulatedVariant.conversions++;
          }
        } else {
          simulatedControl.exposures++;
          if (Math.random() < 0.6) {
            if (!config.demoMode) {
              await simClient.trackEvent(config.conversionEvent, { identifier: simUserId });
            }
            simulatedControl.conversions++;
          }
        }
      } catch (err) {
        errors++;
        console.error('Simulation event failure:', err.message);
      }
    }

    return res.json({
      ok: true,
      demoMode: config.demoMode,
      count,
      simulatedControl,
      simulatedVariant,
      unenrolled,
      errors,
    });
  });

  // ── Route: System Health Check ─────────────────────────────────────────────
  app.get('/health', async (_req, res) => {
    let flagsmithConnected = false;
    try {
      const testFlags = await flagsmith.getEnvironmentFlags();
      flagsmithConnected = !!testFlags;
    } catch (_) {
      flagsmithConnected = false;
    }

    res.json({
      status: 'healthy',
      flagsmith: flagsmithConnected ? 'connected' : 'disconnected',
      uiFlagsConfigured: uiFlagsService.isConfigured(),
      demoMode: config.demoMode,
      devEndpointsEnabled: config.allowDevEndpoints,
      uptimeSeconds: Math.floor(process.uptime()),
      sessionStats: {
        control: appStats.control,
        variant_b: appStats.variant_b,
      },
    });
  });

  async function closeClients() {
    const clients = new Set([flagsmith, probeFlagsmith]);
    for (const client of clients) {
      if (client && typeof client.close === 'function') {
        await client.close();
      }
    }
    if (uiFlagsService && typeof uiFlagsService.close === 'function') {
      await uiFlagsService.close();
    }
  }

  return {
    app,
    config,
    flagsmith,
    probeFlagsmith,
    uiFlagsService,
    voiceflagsWidgetEnabled,
    appStats,
    exposedSessions,
    conversionState,
    closeClients,
  };
}

// ── HTML UI Template (Original DataFlow Design + Polished Light Theme & Live UI Flags) ──
function renderHTML({
  userId,
  variantKey,
  buttonText,
  alreadyClicked,
  appStats,
  config,
  dashboardUrl,
  initialUiFlags = DEFAULT_UI_FLAGS,
  voiceflagsWidgetEnabled = false,
}) {
  const voiceflagsWidgetScript = voiceflagsWidgetEnabled
    ? '\n<script src="http://localhost:3000/widget.js" data-mode="split" data-width="40" defer></script>'
    : '';
  const uiFlags = { ...DEFAULT_UI_FLAGS, ...(initialUiFlags || {}) };
  const initialTheme = uiFlags.dark_mode ? 'dark' : 'light';
  const initialAccent = uiFlags.accent_color || DEFAULT_UI_FLAGS.accent_color;
  const initialAccentRgb = hexToRgbTuple(initialAccent);

  const isControl = variantKey === 'control';
  const controlRate = rate(appStats.control.conversions, appStats.control.exposures);
  const variantRate = rate(appStats.variant_b.conversions, appStats.variant_b.exposures);
  const experimentLabel = config.experimentId
    ? `Experiment #${esc(config.experimentId)}`
    : `Flag: ${esc(config.experimentFlag)}`;
  const announcementText = config.demoMode
    ? 'Flagsmith Demo Mode Active (Telemetry Isolated)'
    : 'Flagsmith Experimentation Active';

  const navDashboardLink = dashboardUrl
    ? `<a href="${esc(dashboardUrl)}" target="_blank" class="btn-nav-primary">Flagsmith Dashboard ↗</a>`
    : '';

  const hubDashboardLink = dashboardUrl
    ? `<a href="${esc(dashboardUrl)}" target="_blank" class="btn-hub">View Flagsmith Dashboard ↗</a>`
    : '';

  const devActionsHtml = config.allowDevEndpoints
    ? `
      <a href="/api/reset-identity" class="btn-hub">🎲 Re-roll Identity (Random UUID)</a>
      <a href="/api/test-variant/control" class="btn-hub primary">⚡ Test Control ("${esc(config.controlValue)}")</a>
      <a href="/api/test-variant/variant_b" class="btn-hub primary">⚡ Test Variant B ("${esc(config.variantBValue)}")</a>`
    : `<span class="prod-isolation-note">Production isolation active: identity reset and variant override routes are disabled.</span>`;

  return `<!DOCTYPE html>
<html lang="en" data-theme="${initialTheme}" style="--primary: ${esc(initialAccent)}; --primary-rgb: ${esc(initialAccentRgb)};">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DataFlow — Real-Time A/B Experimentation Engine</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    :root {
      --bg: #07090e;
      --nav-bg: rgba(7, 9, 14, 0.85);
      --card-bg: rgba(18, 24, 38, 0.75);
      --panel-bg: rgba(15, 23, 42, 0.8);
      --panel-header-bg: rgba(30, 41, 59, 0.6);
      --surface-subtle: rgba(2, 6, 23, 0.55);
      --tab-track-bg: rgba(0, 0, 0, 0.4);
      --tab-active-bg: rgba(255, 255, 255, 0.12);
      --btn-hub-bg: rgba(255, 255, 255, 0.05);
      --btn-hub-hover: rgba(255, 255, 255, 0.1);
      --btn-hub-text: #e2e8f0;
      --progress-track: rgba(255, 255, 255, 0.06);
      --grid-dot: rgba(255, 255, 255, 0.07);
      --border: rgba(255, 255, 255, 0.08);
      --border-strong: rgba(255, 255, 255, 0.12);
      --primary: #8b5cf6;
      --primary-rgb: 139, 92, 246;
      --primary-end: color-mix(in srgb, var(--primary) 72%, #38bdf8);
      --accent: #38bdf8;
      --amber: #f59e0b;
      --emerald: #10b981;
      --text: #f8fafc;
      --heading: #ffffff;
      --text-muted: #94a3b8;
      --micro-text: #64748b;
      --toast-bg: #0f172a;
      --toast-text: #ffffff;
      --success-bg: rgba(34, 197, 94, 0.08);
      --success-border: rgba(34, 197, 94, 0.3);
      --success-title: #4ade80;
      --success-sub: #cbd5e1;
      --shadow-panel: 0 30px 80px rgba(0, 0, 0, 0.7), 0 0 50px rgba(var(--primary-rgb), 0.12);
      --shadow-card-hover: 0 15px 35px rgba(0, 0, 0, 0.4);
    }

    html[data-theme="light"] {
      --bg: #f6f8fc;
      --nav-bg: rgba(255, 255, 255, 0.88);
      --card-bg: rgba(255, 255, 255, 0.88);
      --panel-bg: rgba(255, 255, 255, 0.92);
      --panel-header-bg: rgba(241, 245, 249, 0.85);
      --surface-subtle: #f8fafc;
      --tab-track-bg: #e2e8f0;
      --tab-active-bg: #ffffff;
      --btn-hub-bg: #f1f5f9;
      --btn-hub-hover: #e2e8f0;
      --btn-hub-text: #1e293b;
      --progress-track: #e2e8f0;
      --grid-dot: rgba(15, 23, 42, 0.07);
      --border: rgba(15, 23, 42, 0.09);
      --border-strong: rgba(15, 23, 42, 0.14);
      --text: #0f172a;
      --heading: #0f172a;
      --text-muted: #475569;
      --micro-text: #64748b;
      --toast-bg: #ffffff;
      --toast-text: #0f172a;
      --success-bg: rgba(16, 185, 129, 0.1);
      --success-border: rgba(16, 185, 129, 0.35);
      --success-title: #047857;
      --success-sub: #334155;
      --shadow-panel: 0 22px 55px rgba(15, 23, 42, 0.09), 0 0 40px rgba(var(--primary-rgb), 0.1);
      --shadow-card-hover: 0 14px 32px rgba(15, 23, 42, 0.1);
    }

    body {
      ${voiceflagsWidgetEnabled ? 'position: relative; container-type: inline-size; container-name: dataflow-body;' : ''}
      font-family: 'Plus Jakarta Sans', -apple-system, sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      overflow-x: hidden;
      line-height: 1.5;
      transition: background-color 0.25s ease, color 0.25s ease;
    }

    .mesh-glow {
      position: absolute;
      top: -200px;
      left: 50%;
      transform: translateX(-50%);
      width: ${voiceflagsWidgetEnabled ? 'min(1000px, 100%)' : '1000px'};
      height: 550px;
      background: radial-gradient(circle, rgba(var(--primary-rgb), 0.28) 0%, rgba(56, 189, 248, 0.15) 35%, transparent 70%);
      filter: blur(100px);
      z-index: 0;
      pointer-events: none;
      transition: background 0.3s ease;
    }

    html[data-theme="light"] .mesh-glow {
      opacity: 0.55;
    }

    .bg-grid {
      position: absolute;
      inset: 0;
      background-image: radial-gradient(var(--grid-dot) 1px, transparent 1px);
      background-size: 28px 28px;
      mask-image: linear-gradient(to bottom, black 30%, transparent 90%);
      z-index: 0;
      pointer-events: none;
    }

    /* ── Live Announcement Banner (Flag: announcement_banner) ── */
    .announcement-banner {
      position: relative;
      z-index: 60;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.65rem;
      padding: 0.62rem 1.25rem;
      background: linear-gradient(90deg, var(--primary), var(--primary-end));
      color: #ffffff;
      font-size: 0.85rem;
      font-weight: 600;
      text-align: center;
      box-shadow: 0 6px 24px rgba(var(--primary-rgb), 0.28);
      transition: background 0.25s ease;
    }
    .announcement-banner.is-hidden {
      display: none;
    }
    .announcement-pill {
      font-size: 0.7rem;
      font-weight: 800;
      letter-spacing: 0.7px;
      text-transform: uppercase;
      padding: 0.15rem 0.55rem;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.2);
      border: 1px solid rgba(255, 255, 255, 0.32);
    }

    nav {
      position: sticky;
      top: 0;
      z-index: 50;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 1.1rem 3.5rem;
      border-bottom: 1px solid var(--border);
      background: var(--nav-bg);
      backdrop-filter: blur(16px);
      transition: background-color 0.25s ease, border-color 0.25s ease;
    }
    @media (max-width: 720px) {
      nav { padding: 1rem 1.25rem; }
    }
    .logo {
      font-size: 1.35rem;
      font-weight: 800;
      letter-spacing: -0.5px;
      display: flex;
      align-items: center;
      gap: 0.6rem;
      color: var(--heading);
    }
    .logo-badge {
      background: linear-gradient(135deg, var(--primary), #38bdf8);
      width: 28px;
      height: 28px;
      border-radius: 8px;
      display: grid;
      place-items: center;
      font-size: 0.9rem;
      font-weight: 800;
      color: #fff;
      box-shadow: 0 0 16px rgba(var(--primary-rgb), 0.45);
    }
    .nav-links { display: flex; gap: 2.2rem; align-items: center; }
    .nav-links a { color: var(--text-muted); text-decoration: none; font-size: 0.9rem; font-weight: 600; transition: color .2s; }
    .nav-links a:hover { color: var(--heading); }

    .btn-nav-primary {
      background: linear-gradient(135deg, rgba(var(--primary-rgb), 0.2), rgba(56, 189, 248, 0.15));
      border: 1px solid rgba(var(--primary-rgb), 0.42);
      color: var(--heading) !important;
      padding: 0.5rem 1.1rem;
      border-radius: 8px;
      font-size: 0.85rem;
      font-weight: 600;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      transition: all .2s;
    }
    .btn-nav-primary:hover {
      background: linear-gradient(135deg, rgba(var(--primary-rgb), 0.34), rgba(56, 189, 248, 0.24));
      border-color: rgba(var(--primary-rgb), 0.65);
      transform: translateY(-1px);
    }

    .hero {
      position: relative;
      z-index: 10;
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      padding: 5rem 1.5rem 2.5rem;
      gap: 1.6rem;
    }

    .pill-announcement {
      display: inline-flex;
      align-items: center;
      gap: 0.6rem;
      background: rgba(var(--primary-rgb), 0.12);
      border: 1px solid rgba(var(--primary-rgb), 0.35);
      border-radius: 999px;
      padding: 0.35rem 1rem;
      font-size: 0.82rem;
      font-weight: 600;
      color: var(--primary);
      box-shadow: 0 0 20px rgba(var(--primary-rgb), 0.16);
    }
    .live-pulse {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: ${config.demoMode ? '#f59e0b' : '#22c55e'};
      box-shadow: 0 0 10px ${config.demoMode ? '#f59e0b' : '#22c55e'};
    }

    h1 {
      font-size: clamp(2.8rem, 6vw, 4.5rem);
      font-weight: 800;
      line-height: 1.1;
      letter-spacing: -2px;
      max-width: 860px;
      color: var(--heading);
    }
    .grad-text {
      background: linear-gradient(135deg, var(--primary) 0%, #38bdf8 55%, #10b981 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }

    .sub {
      font-size: 1.25rem;
      color: var(--text-muted);
      max-width: 620px;
      line-height: 1.6;
      font-weight: 400;
    }

    .cta-zone {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.85rem;
      margin-top: 0.5rem;
    }
    #cta-btn {
      position: relative;
      padding: 1.25rem 3.5rem;
      font-size: 1.25rem;
      font-weight: 800;
      border: none;
      border-radius: 14px;
      cursor: pointer;
      background: linear-gradient(135deg, var(--primary) 0%, var(--primary-end) 100%);
      color: #fff;
      box-shadow: 0 0 40px rgba(var(--primary-rgb), 0.45);
      transition: all .25s cubic-bezier(0.16, 1, 0.3, 1);
      letter-spacing: -0.2px;
    }
    #cta-btn:hover {
      transform: translateY(-2px);
      box-shadow: 0 0 60px rgba(var(--primary-rgb), 0.7);
    }
    #cta-btn:active { transform: translateY(0); }
    #cta-btn:disabled { opacity: 0.6; cursor: not-allowed; transform: none; }

    .micro-trust {
      display: flex;
      align-items: center;
      gap: 1.2rem;
      font-size: 0.82rem;
      color: var(--micro-text);
      margin-top: 0.2rem;
    }

    #final-success {
      display: ${alreadyClicked ? 'flex' : 'none'};
      flex-direction: column;
      align-items: center;
      gap: 0.6rem;
      background: var(--success-bg);
      border: 1px solid var(--success-border);
      padding: 1.6rem 2.8rem;
      border-radius: 16px;
    }
    .success-icon { font-size: 2.8rem; }
    .success-title { font-size: 1.4rem; font-weight: 800; color: var(--success-title); }
    .success-sub { color: var(--success-sub); font-size: 0.92rem; }

    /* ── Experiment Telemetry Hub (Flag: analytics_panel) ── */
    .dashboard-preview {
      position: relative;
      z-index: 10;
      max-width: 980px;
      width: 92%;
      margin: 2.5rem auto 3rem;
      background: var(--panel-bg);
      border: 1px solid var(--border-strong);
      border-radius: 18px;
      box-shadow: var(--shadow-panel);
      overflow: hidden;
      backdrop-filter: blur(20px);
      transition: background-color 0.25s ease, border-color 0.25s ease, box-shadow 0.25s ease;
    }
    .dashboard-preview.is-hidden {
      display: none;
    }
    .dashboard-header {
      background: var(--panel-header-bg);
      border-bottom: 1px solid var(--border);
      padding: 1.2rem 1.6rem;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 1rem;
    }
    .dashboard-title {
      font-size: 1.15rem;
      font-weight: 800;
      color: var(--heading);
    }
    .dashboard-subtitle {
      font-size: 0.82rem;
      color: var(--text-muted);
      margin-top: 0.2rem;
    }
    .dashboard-tabs {
      display: flex;
      gap: 0.4rem;
      background: var(--tab-track-bg);
      padding: 0.3rem;
      border-radius: 10px;
      border: 1px solid var(--border);
    }
    .tab-btn {
      background: transparent;
      border: none;
      color: var(--text-muted);
      padding: 0.45rem 1rem;
      border-radius: 7px;
      font-size: 0.82rem;
      font-weight: 600;
      cursor: pointer;
      transition: all .2s;
    }
    .tab-btn.active {
      background: var(--tab-active-bg);
      color: var(--heading);
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.12);
    }
    .tab-btn:hover:not(.active) { color: var(--heading); }

    .tab-content { display: none; padding: 1.8rem; }
    .tab-content.active { display: block; }

    /* Telemetry Grid */
    .telemetry-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 1.5rem;
    }
    @media (max-width: 720px) {
      .telemetry-grid { grid-template-columns: 1fr; }
    }
    .telemetry-arm {
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 1.5rem;
      transition: all .25s ease;
      position: relative;
    }
    .telemetry-arm.active-arm {
      border-color: rgba(var(--primary-rgb), 0.55);
      box-shadow: 0 0 25px rgba(var(--primary-rgb), 0.15);
    }
    .arm-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 0.8rem;
    }
    .arm-name { font-weight: 700; font-size: 0.95rem; color: var(--heading); display: flex; align-items: center; gap: 0.5rem; }
    .arm-pill {
      font-size: 0.72rem;
      font-weight: 700;
      padding: 0.2rem 0.55rem;
      border-radius: 6px;
      letter-spacing: 0.3px;
    }
    .arm-stat-big {
      font-size: 2.4rem;
      font-weight: 800;
      letter-spacing: -1px;
      margin-bottom: 0.3rem;
      font-family: 'JetBrains Mono', monospace;
    }
    .arm-stat-sub { font-size: 0.82rem; color: var(--text-muted); margin-bottom: 1rem; }
    .progress-track {
      height: 8px;
      background: var(--progress-track);
      border-radius: 999px;
      overflow: hidden;
    }
    .progress-fill {
      height: 100%;
      border-radius: 999px;
      transition: width .6s ease;
    }

    .telemetry-actions {
      display: flex;
      gap: 0.8rem;
      margin-top: 1.4rem;
      flex-wrap: wrap;
      align-items: center;
    }
    .prod-isolation-note {
      font-size: 0.8rem;
      color: var(--micro-text);
    }
    .btn-hub {
      background: var(--btn-hub-bg);
      color: var(--btn-hub-text);
      border: 1px solid var(--border);
      padding: 0.55rem 1rem;
      border-radius: 8px;
      font-size: 0.82rem;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      transition: all .2s;
    }
    .btn-hub:hover {
      background: var(--btn-hub-hover);
      border-color: var(--border-strong);
    }
    .btn-hub.primary {
      background: linear-gradient(135deg, rgba(var(--primary-rgb), 0.24), rgba(56, 189, 248, 0.16));
      border-color: rgba(var(--primary-rgb), 0.48);
      color: var(--heading);
    }

    /* Pipeline Architecture Tab */
    .flow-steps {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.8rem;
      flex-wrap: wrap;
    }
    .flow-step {
      flex: 1;
      min-width: 170px;
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1.2rem;
      text-align: center;
    }
    .flow-step-icon { font-size: 1.8rem; margin-bottom: 0.5rem; }
    .flow-step-title { font-weight: 700; font-size: 0.88rem; color: var(--heading); margin-bottom: 0.3rem; }
    .flow-step-sub { font-size: 0.76rem; color: var(--text-muted); line-height: 1.4; }
    .flow-arrow { color: var(--micro-text); font-size: 1.2rem; }

    /* Governance Cards */
    .governance-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 1rem;
    }
    .governance-card {
      background: var(--surface-subtle);
      padding: 1.2rem;
      border-radius: 12px;
      border: 1px solid var(--border);
    }
    .governance-title {
      color: #10b981;
      font-weight: 700;
      margin-bottom: 0.4rem;
    }
    .governance-desc {
      font-size: 0.8rem;
      color: var(--text-muted);
      line-height: 1.5;
    }

    /* Features Grid */
    .features {
      position: relative;
      z-index: 10;
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 1.5rem;
      max-width: 1040px;
      margin: 2rem auto 5rem;
      padding: 0 1.5rem;
      width: 100%;
    }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 2rem;
      transition: all .25s ease;
      backdrop-filter: blur(12px);
    }
    .card:hover {
      border-color: rgba(var(--primary-rgb), 0.45);
      transform: translateY(-4px);
      box-shadow: var(--shadow-card-hover);
    }
    .card-icon {
      width: 44px;
      height: 44px;
      border-radius: 10px;
      display: grid;
      place-items: center;
      font-size: 1.4rem;
      margin-bottom: 1.2rem;
      background: rgba(var(--primary-rgb), 0.12);
      border: 1px solid rgba(var(--primary-rgb), 0.32);
    }
    .card h3 { font-size: 1.15rem; margin-bottom: 0.6rem; color: var(--heading); font-weight: 700; }
    .card p { font-size: 0.92rem; color: var(--text-muted); line-height: 1.6; }

    /* Toast Notification */
    #toast {
      position: fixed;
      bottom: 2rem;
      left: 50%;
      transform: translateX(-50%);
      background: var(--toast-bg);
      border: 1px solid rgba(var(--primary-rgb), 0.45);
      box-shadow: 0 10px 40px rgba(0, 0, 0, 0.35), 0 0 20px rgba(var(--primary-rgb), 0.2);
      color: var(--toast-text);
      padding: 0.8rem 1.6rem;
      border-radius: 12px;
      font-size: 0.88rem;
      font-weight: 600;
      z-index: 1000;
      display: none;
      align-items: center;
      gap: 0.6rem;
    }

    /* ── Demonstration Customer Support Chat Widget (Flag: chat_widget, bottom-left) ── */
    .demo-chat-widget {
      position: fixed;
      left: 1.5rem;
      bottom: 1.5rem;
      z-index: 900;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.65rem;
    }
    .demo-chat-widget.is-hidden {
      display: none;
    }
    .demo-chat-panel {
      width: 310px;
      max-width: calc(100vw - 3rem);
      background: var(--panel-bg);
      border: 1px solid var(--border-strong);
      border-radius: 16px;
      box-shadow: var(--shadow-panel);
      backdrop-filter: blur(18px);
      overflow: hidden;
      display: none;
    }
    .demo-chat-panel.open {
      display: block;
    }
    .demo-chat-header {
      background: linear-gradient(135deg, var(--primary), var(--primary-end));
      color: #ffffff;
      padding: 0.85rem 1rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }
    .demo-chat-title-wrap {
      display: flex;
      flex-direction: column;
      gap: 0.15rem;
    }
    .demo-chat-badge {
      display: inline-block;
      width: fit-content;
      font-size: 0.64rem;
      font-weight: 800;
      letter-spacing: 0.7px;
      text-transform: uppercase;
      padding: 0.1rem 0.45rem;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.22);
    }
    .demo-chat-header h4 {
      font-size: 0.9rem;
      font-weight: 700;
    }
    .demo-chat-header span {
      font-size: 0.72rem;
      opacity: 0.9;
    }
    .demo-chat-close {
      background: none;
      border: none;
      color: #ffffff;
      font-size: 1.35rem;
      cursor: pointer;
      line-height: 1;
    }
    .demo-chat-messages {
      padding: 0.9rem;
      display: flex;
      flex-direction: column;
      gap: 0.55rem;
      max-height: 195px;
      overflow-y: auto;
      font-size: 0.82rem;
    }
    .demo-chat-bubble {
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 0.55rem 0.75rem;
      border-radius: 10px;
      max-width: 90%;
      line-height: 1.4;
    }
    .demo-chat-bubble.user {
      align-self: flex-end;
      background: var(--primary);
      border-color: transparent;
      color: #ffffff;
    }
    .demo-chat-form {
      display: flex;
      gap: 0.45rem;
      padding: 0.7rem;
      border-top: 1px solid var(--border);
      background: var(--panel-header-bg);
    }
    .demo-chat-input {
      flex: 1;
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.45rem 0.65rem;
      color: var(--text);
      font-size: 0.8rem;
      font-family: inherit;
      outline: none;
    }
    .demo-chat-input:focus {
      border-color: var(--primary);
    }
    .demo-chat-send {
      background: var(--primary);
      color: #ffffff;
      border: none;
      border-radius: 8px;
      padding: 0.45rem 0.85rem;
      font-size: 0.78rem;
      font-weight: 700;
      cursor: pointer;
    }
    .demo-chat-fab {
      display: inline-flex;
      align-items: center;
      gap: 0.55rem;
      padding: 0.72rem 1.15rem;
      border-radius: 999px;
      border: none;
      cursor: pointer;
      background: linear-gradient(135deg, var(--primary), var(--primary-end));
      color: #ffffff;
      font-family: inherit;
      font-size: 0.84rem;
      font-weight: 700;
      box-shadow: 0 12px 30px rgba(var(--primary-rgb), 0.42);
      transition: transform 0.2s ease, box-shadow 0.2s ease;
    }
    .demo-chat-fab:hover {
      transform: translateY(-2px);
      box-shadow: 0 16px 36px rgba(var(--primary-rgb), 0.55);
    }

    footer {
      border-top: 1px solid var(--border);
      padding: 2rem;
      text-align: center;
      font-size: 0.84rem;
      color: var(--text-muted);
      margin-top: auto;
    }
    footer a { color: var(--primary); text-decoration: none; }

    ${voiceflagsWidgetEnabled ? `
    /* Container-responsive overflow guards when body width shrinks in split-screen mode */
    .announcement-banner { flex-wrap: wrap; }
    nav { flex-wrap: wrap; gap: 0.75rem 1.25rem; }
    .nav-links { flex-wrap: wrap; }
    .micro-trust { flex-wrap: wrap; justify-content: center; }
    #final-success { max-width: 100%; }
    .success-sub { word-break: break-word; }
    .dashboard-tabs { flex-wrap: wrap; }
    .telemetry-arm, .flow-step, .governance-card, .card { min-width: 0; }
    .arm-header { flex-wrap: wrap; gap: 0.5rem; }
    .governance-grid { grid-template-columns: repeat(auto-fit, minmax(min(220px, 100%), 1fr)); }
    .features { grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr)); }

    @container dataflow-body (max-width: 960px) {
      nav { padding: 0.95rem 1.5rem; }
      .nav-links { gap: 1.2rem; }
      .hero { padding: 3.5rem 1.25rem 2rem; gap: 1.3rem; }
      h1 { font-size: clamp(2.1rem, 6.8cqi, 3.4rem); letter-spacing: -1.2px; }
      .sub { font-size: 1.08rem; }
    }

    @container dataflow-body (max-width: 760px) {
      .dashboard-preview { width: calc(100% - 2rem); margin: 1.75rem auto 2.25rem; }
      .dashboard-header { padding: 1rem 1.15rem; }
      .tab-content { padding: 1.2rem; }
      .telemetry-grid { grid-template-columns: 1fr; gap: 1rem; }
      .tab-btn { padding: 0.4rem 0.75rem; font-size: 0.78rem; }
      #toast { left: 1rem; right: auto; transform: none; max-width: calc(100cqi - 2rem); }
    }

    @container dataflow-body (max-width: 560px) {
      nav { padding: 0.85rem 1rem; }
      .nav-links { gap: 0.65rem 1rem; }
      .nav-links a { font-size: 0.82rem; }
      .btn-nav-primary { padding: 0.4rem 0.75rem; font-size: 0.78rem; }
      .hero { padding: 2.25rem 1rem 1.5rem; }
      h1 { font-size: clamp(1.7rem, 8cqi, 2.3rem); letter-spacing: -0.8px; }
      .sub { font-size: 0.95rem; }
      #cta-btn { padding: 0.95rem 1.85rem; font-size: 1.05rem; max-width: 100%; }
      #final-success { padding: 1.2rem 1.25rem; }
      .dashboard-preview { width: calc(100% - 1.5rem); }
      .flow-steps { flex-direction: column; align-items: stretch; }
      .flow-step { width: 100%; }
      .flow-arrow { transform: rotate(90deg); align-self: center; }
      .features { padding: 0 1rem; margin: 1.5rem auto 3.5rem; gap: 1rem; }
      .card { padding: 1.35rem; }
      .demo-chat-widget { left: 0.75rem; bottom: 0.75rem; }
      .demo-chat-panel { width: min(310px, calc(100cqi - 1.5rem)); }
    }
    ` : ''}
  </style>
</head>
<body>

<canvas id="confetti-canvas" style="position:fixed;top:0;left:0;width:100vw;height:100vh;pointer-events:none;z-index:999;"></canvas>
<div class="mesh-glow"></div>
<div class="bg-grid"></div>

<!-- Live Announcement Banner (controlled by Flagsmith UI flag: announcement_banner) -->
<div
  class="announcement-banner${uiFlags.announcement_banner ? '' : ' is-hidden'}"
  id="announcement-banner"
  role="status"
>
  <span class="announcement-pill">Announcement</span>
  <span id="announcement-banner-text">${esc(uiFlags.announcement_text)}</span>
</div>

<nav>
  <div class="logo">
    <div class="logo-badge">◈</div>
    DataFlow
  </div>
  <div class="nav-links">
    <a href="#features">Features</a>
    <a href="#telemetry-hub">Telemetry Hub</a>
    ${navDashboardLink}
  </div>
</nav>

<section class="hero">
  <div class="pill-announcement">
    <span class="live-pulse"></span> ${esc(announcementText)}
  </div>

  <h1>Turn raw events into <br><span class="grad-text">empirical growth</span></h1>

  <p class="sub">
    Connect your telemetry pipeline in minutes. Run Bayesian A/B tests, measure conversion events with data warehouse storage, and roll out winning features without code redeploys.
  </p>

  <div class="cta-zone">
    <button id="cta-btn" onclick="executeConversion()" style="${alreadyClicked ? 'display:none;' : ''}">
      ${esc(buttonText)}
    </button>
    <div class="micro-trust" id="cta-hint" style="${alreadyClicked ? 'display:none;' : ''}">
      <span>Variant: <strong>${esc(buttonText)}</strong></span>
      <span>•</span>
      <span>Assigned to cookie session</span>
    </div>

    <div id="final-success">
      <div class="success-icon">🎉</div>
      <div class="success-title">Conversion Recorded!</div>
      <div class="success-sub">Goal event <code>${esc(config.conversionEvent)}</code> ${config.demoMode ? 'recorded locally (demo mode)' : 'ingested by Flagsmith warehouse'} for identity <code>${esc(userId.slice(0, 12))}…</code>.</div>
    </div>
  </div>
</section>

<!-- ── Experiment Telemetry Hub (controlled by Flagsmith UI flag: analytics_panel) ── -->
<section class="dashboard-preview${uiFlags.analytics_panel ? '' : ' is-hidden'}" id="telemetry-hub">
  <div class="dashboard-header">
    <div>
      <h2 class="dashboard-title">Experiment Telemetry Hub</h2>
      <p class="dashboard-subtitle">Live session counters and pipeline architecture for ${experimentLabel}</p>
    </div>
    <div class="dashboard-tabs">
      <button class="tab-btn active" id="btn-tab-telemetry" onclick="switchTab('telemetry', this)">📊 Live Counters</button>
      <button class="tab-btn" id="btn-tab-architecture" onclick="switchTab('architecture', this)">⚡ Event Pipeline</button>
      <button class="tab-btn" id="btn-tab-governance" onclick="switchTab('governance', this)">🛡️ Rigor Gates</button>
    </div>
  </div>

  <!-- Tab 1: Live Counters -->
  <div class="tab-content active" id="tab-telemetry">
    <div class="telemetry-grid">
      <!-- Control Arm Card -->
      <div class="telemetry-arm ${isControl ? 'active-arm' : ''}" id="card-control">
        <div class="arm-header">
          <div class="arm-name">
            <span style="color: #38bdf8;">◈</span> Control ("${esc(config.controlValue)}")
          </div>
          <span class="arm-pill" style="background: rgba(56,189,248,0.15); color: #38bdf8;">
            ${isControl ? 'YOUR ASSIGNED ARM' : 'Baseline'}
          </span>
        </div>
        <div class="arm-stat-big" id="control-rate-val" style="color: #38bdf8;">${controlRate}%</div>
        <div class="arm-stat-sub" id="control-sub-val">
          <strong>${appStats.control.conversions}</strong> conversions from <strong>${appStats.control.exposures}</strong> session exposures
        </div>
        <div class="progress-track">
          <div class="progress-fill" id="control-bar-val" style="width: ${controlRate}%; background: #38bdf8;"></div>
        </div>
      </div>

      <!-- Variant B Arm Card -->
      <div class="telemetry-arm ${!isControl ? 'active-arm' : ''}" id="card-variant">
        <div class="arm-header">
          <div class="arm-name">
            <span style="color: #f59e0b;">◈</span> Variant B ("${esc(config.variantBValue)}")
          </div>
          <span class="arm-pill" style="background: rgba(245,158,11,0.15); color: #f59e0b;">
            ${!isControl ? 'YOUR ASSIGNED ARM' : 'Challenger'}
          </span>
        </div>
        <div class="arm-stat-big" id="variant-rate-val" style="color: #f59e0b;">${variantRate}%</div>
        <div class="arm-stat-sub" id="variant-sub-val">
          <strong>${appStats.variant_b.conversions}</strong> conversions from <strong>${appStats.variant_b.exposures}</strong> session exposures
        </div>
        <div class="progress-track">
          <div class="progress-fill" id="variant-bar-val" style="width: ${variantRate}%; background: #f59e0b;"></div>
        </div>
      </div>
    </div>

    <div class="telemetry-actions">
      ${devActionsHtml}
      ${hubDashboardLink}
    </div>
  </div>

  <!-- Tab 2: Architecture Pipeline -->
  <div class="tab-content" id="tab-architecture">
    <div class="flow-steps">
      <div class="flow-step">
        <div class="flow-step-icon">🍪</div>
        <div class="flow-step-title">1. Cookie Identity</div>
        <div class="flow-step-sub">30-day UUID bound via HTTP-only secure cookie</div>
      </div>
      <div class="flow-arrow">➔</div>
      <div class="flow-step">
        <div class="flow-step-icon">⚙️</div>
        <div class="flow-step-title">2. Node.js SDK</div>
        <div class="flow-step-sub">Deterministic evaluation with single-exposure guard</div>
      </div>
      <div class="flow-arrow">➔</div>
      <div class="flow-step">
        <div class="flow-step-icon">🎯</div>
        <div class="flow-step-title">3. Ingestion API</div>
        <div class="flow-step-sub">Protected <code>/api/convert</code> with server-side atomic dedupe</div>
      </div>
      <div class="flow-arrow">➔</div>
      <div class="flow-step">
        <div class="flow-step-icon">📊</div>
        <div class="flow-step-title">4. Warehouse &amp; Stats</div>
        <div class="flow-step-sub">Bayesian conjugate posteriors &amp; SRM diagnostic</div>
      </div>
    </div>
  </div>

  <!-- Tab 3: Rigor & Governance -->
  <div class="tab-content" id="tab-governance">
    <div class="governance-grid">
      <div class="governance-card">
        <div class="governance-title">✓ SRM Guardrail</div>
        <p class="governance-desc">Pearson's &chi;&sup2; test ensures observed traffic matches configured 50/50 ratio without sample delivery bias.</p>
      </div>
      <div class="governance-card">
        <div class="governance-title">✓ Zero-Trust Identity</div>
        <p class="governance-desc">Conversions strictly require server-recorded exposure and atomic deduplication to prevent spoofing and double-counting.</p>
      </div>
      <div class="governance-card">
        <div class="governance-title">✓ Governed Rollouts</div>
        <p class="governance-desc">Automated gates enforce sample size thresholds (N &ge; ${esc(config.minSample)}), SRM validity, and 95% Bayesian win probability before graduation.</p>
      </div>
    </div>
  </div>
</section>

<section class="features" id="features">
  <div class="card">
    <div class="card-icon">⚡</div>
    <h3>Remote Evaluation</h3>
    <p>Evaluated per-identity via Flagsmith's Node.js SDK with multivariate deterministic bucketing.</p>
  </div>
  <div class="card">
    <div class="card-icon">📊</div>
    <h3>Bayesian Statistics</h3>
    <p>Flagsmith analytical warehouse computes conversion lift, credible intervals, and chance-to-win probability.</p>
  </div>
  <div class="card">
    <div class="card-icon">🎯</div>
    <h3>Zero-Redeploy Rollout</h3>
    <p>Graduate winning variants directly from the Flagsmith dashboard or automated governance scripts.</p>
  </div>
</section>

<!-- Demonstration Customer Support Widget (controlled by Flagsmith UI flag: chat_widget) -->
<div class="demo-chat-widget${uiFlags.chat_widget ? '' : ' is-hidden'}" id="demo-chat-widget">
  <div class="demo-chat-panel" id="demo-chat-panel" role="dialog" aria-label="Demonstration Customer Support Widget">
    <div class="demo-chat-header">
      <div class="demo-chat-title-wrap">
        <span class="demo-chat-badge">Demo Widget</span>
        <h4>DataFlow Support</h4>
        <span>Demonstration customer support widget</span>
      </div>
      <button class="demo-chat-close" id="demo-chat-close" type="button" aria-label="Close demonstration chat">&times;</button>
    </div>
    <div class="demo-chat-messages" id="demo-chat-messages">
      <div class="demo-chat-bubble">
        This is a <strong>demonstration customer support widget</strong> toggled live by Flagsmith's <code>chat_widget</code> flag. Messages stay local in your browser.
      </div>
    </div>
    <form class="demo-chat-form" id="demo-chat-form">
      <input class="demo-chat-input" id="demo-chat-input" type="text" placeholder="Type a demo message…" autocomplete="off" />
      <button class="demo-chat-send" type="submit">Send</button>
    </form>
  </div>

  <button class="demo-chat-fab" id="demo-chat-fab" type="button" aria-expanded="false">
    <span>💬</span>
    <span>Support (Demo)</span>
  </button>
</div>

<div id="toast">
  <span>✓</span>
  <span id="toast-msg">Event tracked successfully</span>
</div>

<footer>
  <p>
    DataFlow Experimentation Platform • Built for <strong>Toggle Wars: The Flagsmith Experimentation Hackathon</strong> •
    <a href="https://github.com/Abhishek-ias/DataFlow-Flagsmith-A-B-Experimentation" target="_blank">GitHub Repository</a> •
    <a href="/health">Health API</a>
  </p>
</footer>

<script>
  let isConverting = false;

  // ── Live UI Feature Flag Polling (Non-Overlapping, 2s Interval) ────────────
  // Strictly updates visual presentation only; never resets experiment identity,
  // never alters assigned CTA copy, and never triggers exposure/conversion events.
  const UI_POLL_INTERVAL_MS = 2000;
  const SAFE_DEFAULT_UI_FLAGS = {
    dark_mode: true,
    announcement_banner: false,
    announcement_text: 'Live feature flags active — DataFlow UI is controlled in real time via Flagsmith.',
    analytics_panel: true,
    accent_color: '#8b5cf6',
    chat_widget: false,
  };
  const SAFE_HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

  let uiPollInFlight = false;
  let lastValidUiFlags = null;

  function safeHexColor(value) {
    if (typeof value !== 'string') return SAFE_DEFAULT_UI_FLAGS.accent_color;
    const trimmed = value.trim();
    const match = SAFE_HEX_RE.exec(trimmed);
    if (!match) return SAFE_DEFAULT_UI_FLAGS.accent_color;
    const body = match[1].toLowerCase();
    if (body.length === 3) {
      return '#' + body[0] + body[0] + body[1] + body[1] + body[2] + body[2];
    }
    return '#' + body;
  }

  function hexToRgbString(hex) {
    const clean = safeHexColor(hex);
    return (
      parseInt(clean.slice(1, 3), 16) + ', ' +
      parseInt(clean.slice(3, 5), 16) + ', ' +
      parseInt(clean.slice(5, 7), 16)
    );
  }

  function applyUiFlags(flags) {
    const f = flags || SAFE_DEFAULT_UI_FLAGS;

    // 1. dark_mode: enabled -> dark theme, disabled -> light theme
    document.documentElement.setAttribute('data-theme', f.dark_mode ? 'dark' : 'light');

    // 2. accent_color: validated hex applied to CSS variables
    const accent = safeHexColor(f.accent_color);
    document.documentElement.style.setProperty('--primary', accent);
    document.documentElement.style.setProperty('--primary-rgb', hexToRgbString(accent));

    // 3. announcement_banner
    const bannerEl = document.getElementById('announcement-banner');
    const bannerTextEl = document.getElementById('announcement-banner-text');
    if (bannerEl) {
      bannerEl.classList.toggle('is-hidden', !f.announcement_banner);
    }
    if (bannerTextEl && typeof f.announcement_text === 'string' && f.announcement_text.trim()) {
      bannerTextEl.textContent = f.announcement_text;
    }

    // 4. analytics_panel (Experiment Telemetry Hub visibility)
    const hubEl = document.getElementById('telemetry-hub');
    if (hubEl) {
      hubEl.classList.toggle('is-hidden', !f.analytics_panel);
    }

    // 5. chat_widget (Bottom-left demonstration support widget)
    const chatEl = document.getElementById('demo-chat-widget');
    const chatPanelEl = document.getElementById('demo-chat-panel');
    const chatFabEl = document.getElementById('demo-chat-fab');
    if (chatEl) {
      chatEl.classList.toggle('is-hidden', !f.chat_widget);
      if (!f.chat_widget && chatPanelEl && chatFabEl) {
        chatPanelEl.classList.remove('open');
        chatFabEl.setAttribute('aria-expanded', 'false');
      }
    }
  }

  async function pollUiFlags() {
    if (uiPollInFlight) return;
    uiPollInFlight = true;

    try {
      const res = await fetch('/api/ui-flags', { cache: 'no-store' });
      if (!res.ok) {
        if (!lastValidUiFlags) applyUiFlags(SAFE_DEFAULT_UI_FLAGS);
        return;
      }

      const payload = await res.json();
      if (payload && payload.flags) {
        if (payload.ok) {
          lastValidUiFlags = payload.flags;
          applyUiFlags(payload.flags);
        } else if (lastValidUiFlags) {
          // Preserve last known valid UI state during temporary connection failures
          applyUiFlags(lastValidUiFlags);
        } else {
          applyUiFlags(payload.flags);
        }
      }
    } catch (_) {
      if (lastValidUiFlags) {
        applyUiFlags(lastValidUiFlags);
      }
    } finally {
      uiPollInFlight = false;
    }
  }

  // Demonstration chat widget interactions (local-only, zero backend mutations)
  (function initDemoChatWidget() {
    const fab = document.getElementById('demo-chat-fab');
    const panel = document.getElementById('demo-chat-panel');
    const closeBtn = document.getElementById('demo-chat-close');
    const form = document.getElementById('demo-chat-form');
    const input = document.getElementById('demo-chat-input');
    const messages = document.getElementById('demo-chat-messages');
    if (!fab || !panel || !closeBtn || !form || !input || !messages) return;

    fab.addEventListener('click', () => {
      const open = panel.classList.toggle('open');
      fab.setAttribute('aria-expanded', String(open));
      if (open) input.focus();
    });

    closeBtn.addEventListener('click', () => {
      panel.classList.remove('open');
      fab.setAttribute('aria-expanded', 'false');
    });

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;

      const userMsg = document.createElement('div');
      userMsg.className = 'demo-chat-bubble user';
      userMsg.textContent = text;
      messages.appendChild(userMsg);
      input.value = '';
      messages.scrollTop = messages.scrollHeight;

      setTimeout(() => {
        const reply = document.createElement('div');
        reply.className = 'demo-chat-bubble';
        reply.textContent = 'Demo reply: Thanks for testing the Flagsmith-controlled support widget!';
        messages.appendChild(reply);
        messages.scrollTop = messages.scrollHeight;
      }, 300);
    });
  })();

  pollUiFlags();
  setInterval(pollUiFlags, UI_POLL_INTERVAL_MS);

  // ── Existing Experiment Conversion & Telemetry Hub Functions ───────────────
  function showToast(message) {
    const toast = document.getElementById('toast');
    const msg = document.getElementById('toast-msg');
    msg.textContent = message;
    toast.style.display = 'flex';
    setTimeout(() => { toast.style.display = 'none'; }, 4000);
  }

  function launchConfetti() {
    const canvas = document.getElementById('confetti-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;

    const accent = getComputedStyle(document.documentElement).getPropertyValue('--primary').trim() || '#8b5cf6';
    const particles = [];
    const colors = [accent, '#38bdf8', '#34d399', '#f59e0b', '#ec4899'];

    for (let i = 0; i < 50; i++) {
      particles.push({
        x: canvas.width / 2,
        y: canvas.height * 0.45,
        vx: (Math.random() - 0.5) * 14,
        vy: (Math.random() - 0.7) * 16,
        size: Math.random() * 8 + 4,
        color: colors[Math.floor(Math.random() * colors.length)],
        alpha: 1,
        decay: Math.random() * 0.02 + 0.015,
      });
    }

    function animate() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      let alive = false;

      particles.forEach(p => {
        p.x += p.vx;
        p.y += p.vy;
        p.vy += 0.4;
        p.alpha -= p.decay;

        if (p.alpha > 0) {
          alive = true;
          ctx.save();
          ctx.globalAlpha = p.alpha;
          ctx.fillStyle = p.color;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.size / 2, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      });

      if (alive) {
        requestAnimationFrame(animate);
      } else {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    }
    animate();
  }

  function updateTelemetryCards(stats) {
    if (!stats) return;
    const cExp = stats.control.exposures;
    const cConv = stats.control.conversions;
    const cRate = cExp > 0 ? ((cConv / cExp) * 100).toFixed(1) : '0.0';

    const vExp = stats.variant_b.exposures;
    const vConv = stats.variant_b.conversions;
    const vRate = vExp > 0 ? ((vConv / vExp) * 100).toFixed(1) : '0.0';

    const cRateEl = document.getElementById('control-rate-val');
    if (cRateEl) cRateEl.textContent = cRate + '%';
    const cSubEl = document.getElementById('control-sub-val');
    if (cSubEl) cSubEl.innerHTML = '<strong>' + cConv + '</strong> conversions from <strong>' + cExp + '</strong> session exposures';
    const cBarEl = document.getElementById('control-bar-val');
    if (cBarEl) cBarEl.style.width = cRate + '%';

    const vRateEl = document.getElementById('variant-rate-val');
    if (vRateEl) vRateEl.textContent = vRate + '%';
    const vSubEl = document.getElementById('variant-sub-val');
    if (vSubEl) vSubEl.innerHTML = '<strong>' + vConv + '</strong> conversions from <strong>' + vExp + '</strong> session exposures';
    const vBarEl = document.getElementById('variant-bar-val');
    if (vBarEl) vBarEl.style.width = vRate + '%';
  }

  async function executeConversion() {
    if (isConverting) return;
    isConverting = true;

    const btn = document.getElementById('cta-btn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Recording conversion…';
    }

    try {
      const res = await fetch('/api/convert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json();
      if (data.ok) {
        if (btn) btn.style.display = 'none';
        const hint = document.getElementById('cta-hint');
        if (hint) hint.style.display = 'none';
        document.getElementById('final-success').style.display = 'flex';

        if (data.appStats) {
          updateTelemetryCards(data.appStats);
        }

        launchConfetti();
        showToast('Goal event tracked for ' + (data.variant === 'variant_b' ? 'Variant B' : 'Control') + '!');
      } else {
        if (btn) {
          btn.disabled = false;
          btn.textContent = 'Try Again';
        }
        isConverting = false;
      }
    } catch (err) {
      console.error('Conversion tracking error:', err);
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Try Again';
      }
      isConverting = false;
    }
  }

  function switchTab(tabId, btn) {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
    btn.classList.add('active');
    const target = document.getElementById('tab-' + tabId);
    if (target) target.classList.add('active');
  }
</script>${voiceflagsWidgetScript}

</body>
</html>`;
}

if (require.main === module) {
  let instance;
  try {
    instance = createApp();
  } catch (err) {
    console.error(`❌ FATAL: ${err.message}`);
    process.exit(1);
  }

  const { app, config, uiFlagsService, voiceflagsWidgetEnabled, closeClients } = instance;
  const bindHost = voiceflagsWidgetEnabled ? '127.0.0.1' : undefined;

  const shutdown = async (signal) => {
    console.log(`\nReceived ${signal}. Flushing Flagsmith event buffers before exit…`);
    try {
      await closeClients();
      console.log('✓ Flagsmith buffers flushed successfully.');
    } catch (err) {
      console.error('Error during buffer flush:', err.message);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  const onServerListening = () => {
    const displayHost = bindHost || 'localhost';
    console.log(`\n🚀  DataFlow Web App running at http://${displayHost}:${config.port}`);
    console.log(`    Mode: ${config.demoMode ? 'DEMO_MODE (telemetry isolated)' : config.nodeEnv}`);
    console.log(`    SDK API URL:       ${config.sdkApiUrl || 'https://edge.api.flagsmith.com/api/v1/ (default)'}`);
    console.log(`    Events API URL:    ${config.eventsApiUrl || 'Flagsmith SDK default'}`);
    console.log(`    UI Flags Client:   ${uiFlagsService.isConfigured() ? 'ENABLED (events disabled)' : `SAFE DEFAULTS (${uiFlagsService.getConfigIssue()})`}`);
    console.log(`    VoiceFlags Widget: ${voiceflagsWidgetEnabled ? 'ENABLED (split mode, bound to 127.0.0.1)' : 'DISABLED'}`);
    console.log(`    Dev/Test Routes:   ${config.allowDevEndpoints ? 'ENABLED' : 'DISABLED'}`);
    console.log(`    Simulation Route:  ${config.enableSim ? 'ENABLED' : 'DISABLED'}\n`);
  };

  if (bindHost) {
    app.listen(config.port, bindHost, onServerListening);
  } else {
    app.listen(config.port, onServerListening);
  }
}

module.exports = {
  createApp,
  evaluateExperimentFlag,
  isBot,
  UID_RE,
  MAX_TRACKED_SESSIONS,
};
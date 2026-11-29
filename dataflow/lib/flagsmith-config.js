/**
 * Centralized Flagsmith & DataFlow runtime configuration.
 *
 * Supports Flagsmith Cloud and self-hosted Flagsmith.
 *
 * Flag evaluation: http://localhost:8000/api/v1/
 * Event ingestion: http://localhost:8000/api/
 *
 * SDK event ingestion configuration:
 * eventProcessorConfig: { eventsApiUrl }
 */

function normalizeApiUrl(rawUrl) {
  if (!rawUrl || !String(rawUrl).trim()) return null;

  const trimmed = String(rawUrl).trim();

  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function parseOptionalInt(rawValue) {
  if (
    rawValue === undefined ||
    rawValue === null ||
    String(rawValue).trim() === ''
  ) {
    return null;
  }

  const parsed = parseInt(String(rawValue).trim(), 10);

  return Number.isFinite(parsed) ? parsed : null;
}

function isFlagsmithCloudUrl(rawUrl) {
  if (!rawUrl) return true;

  try {
    const { hostname } = new URL(rawUrl);
    const lower = hostname.toLowerCase();

    return (
      lower === 'flagsmith.com' ||
      lower.endsWith('.flagsmith.com')
    );
  } catch (_) {
    return false;
  }
}

function isLocalUrl(rawUrl) {
  if (!rawUrl) return false;

  try {
    const { hostname } = new URL(rawUrl);

    const lower = hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '');

    return (
      lower === 'localhost' ||
      lower === '127.0.0.1' ||
      lower === '::1' ||
      lower.endsWith('.localhost') ||
      lower.endsWith('.local')
    );
  } catch (_) {
    return false;
  }
}

/**
 * Derive the self-hosted event ingestion URL.
 *
 * Example:
 * http://localhost:8000/api/v1/
 * becomes:
 * http://localhost:8000/api/
 */
function deriveSelfHostedEventsApiUrl(rawSdkUrl) {
  const normalized = normalizeApiUrl(rawSdkUrl);

  if (!normalized) return null;

  const parsed = new URL(normalized);
  const cleanPath = parsed.pathname.replace(/\/+$/, '');

  if (/\/api\/v\d+$/i.test(cleanPath)) {
    parsed.pathname =
      `${cleanPath.replace(/\/v\d+$/i, '')}/`;
  } else if (/\/api$/i.test(cleanPath)) {
    parsed.pathname = `${cleanPath}/`;
  } else {
    parsed.pathname = `${cleanPath}/api/`;
  }

  parsed.search = '';
  parsed.hash = '';

  return parsed.toString();
}

function isPlaceholderValue(value) {
  const cleaned = String(value || '').trim();

  return (
    !cleaned ||
    cleaned.toLowerCase().startsWith('your_')
  );
}

/**
 * Load DataFlow configuration from environment variables.
 */
function getConfig(env = process.env) {
  const nodeEnv = String(
    env.NODE_ENV || 'development'
  ).trim().toLowerCase();

  const isProduction = nodeEnv === 'production';

  const demoMode =
    String(env.DEMO_MODE || 'false')
      .trim()
      .toLowerCase() === 'true';

  const allowTestEndpoints =
    String(env.ALLOW_TEST_ENDPOINTS || 'false')
      .trim()
      .toLowerCase() === 'true';

  const zeroBaseline =
    String(env.ZERO_BASELINE || 'false')
      .trim()
      .toLowerCase() === 'true';

  // Dev/testing endpoints are disabled in production.
  const allowDevEndpoints =
    !isProduction &&
    (
      demoMode ||
      allowTestEndpoints ||
      nodeEnv === 'development' ||
      nodeEnv === 'test'
    );

  const enableSim =
    allowDevEndpoints &&
    String(env.ENABLE_SIM || 'false')
      .trim()
      .toLowerCase() === 'true';

  // Flagsmith Management API.
  const managementApiUrl =
    normalizeApiUrl(env.FLAGSMITH_API_URL) ||
    'https://api.flagsmith.com/api/v1/';

  // SDK flag evaluation API.
  const sdkApiUrl =
    normalizeApiUrl(env.FLAGSMITH_SDK_API_URL) ||
    normalizeApiUrl(env.FLAGSMITH_API_URL) ||
    undefined;

  // Experimentation event ingestion API.
  const explicitEventsApiUrl =
    normalizeApiUrl(env.FLAGSMITH_EVENTS_API_URL);

  const isSelfHosted = Boolean(
    sdkApiUrl && !isFlagsmithCloudUrl(sdkApiUrl)
  );

  // Prevent self-hosted SDK instances from sending
  // experimental events to Flagsmith Cloud.
  if (
    isSelfHosted &&
    explicitEventsApiUrl &&
    isFlagsmithCloudUrl(explicitEventsApiUrl)
  ) {
    throw new Error(
      `Invalid configuration: self-hosted SDK URL ` +
      `(${sdkApiUrl}) cannot use Flagsmith Cloud ` +
      `events API URL (${explicitEventsApiUrl}). ` +
      `Set FLAGSMITH_EVENTS_API_URL to ` +
      `${deriveSelfHostedEventsApiUrl(sdkApiUrl)}.`
    );
  }

  const eventsApiUrl =
    explicitEventsApiUrl ||
    (
      isSelfHosted
        ? deriveSelfHostedEventsApiUrl(sdkApiUrl)
        : undefined
    );

  // Dashboard configuration.
  const dashboardBaseUrl =
    env.FLAGSMITH_DASHBOARD_URL
      ? String(env.FLAGSMITH_DASHBOARD_URL)
          .trim()
          .replace(/\/+$/, '')
      : null;

  // Experiment Sandbox environment key.
  const environmentKey =
    env.FLAGSMITH_ENVIRONMENT_KEY
      ? String(env.FLAGSMITH_ENVIRONMENT_KEY).trim()
      : '';

  // Independent DataFlow UI feature environment key (never falls back to environmentKey).
  const uiEnvironmentKey =
    env.FLAGSMITH_UI_ENVIRONMENT_KEY
      ? String(env.FLAGSMITH_UI_ENVIRONMENT_KEY).trim()
      : '';

  // Dedicated simulation environment key.
  const localTestEnvironmentKey =
    env.FLAGSMITH_LOCAL_TEST_ENVIRONMENT_KEY
      ? String(
          env.FLAGSMITH_LOCAL_TEST_ENVIRONMENT_KEY
        ).trim()
      : '';

  // Management API token.
  const apiToken =
    env.FLAGSMITH_API_TOKEN
      ? String(env.FLAGSMITH_API_TOKEN).trim()
      : '';

  const experimentId =
    parseOptionalInt(env.FLAGSMITH_EXPERIMENT_ID);

  const projectId =
    parseOptionalInt(env.FLAGSMITH_PROJECT_ID);

  const port = parseOptionalInt(env.PORT) || 5000;

  return {
    nodeEnv,
    isProduction,
    port,
    demoMode,
    zeroBaseline,
    isSelfHosted,
    allowDevEndpoints,
    enableSim,

    environmentKey,
    uiEnvironmentKey,
    localTestEnvironmentKey,
    apiToken,

    sdkApiUrl,
    eventsApiUrl,
    managementApiUrl,

    dashboardBaseUrl,
    projectId,
    experimentId,

    experimentFlag: String(
      env.FLAGSMITH_EXPERIMENT_FLAG ||
      'button_copy_test'
    ).trim(),

    conversionEvent: String(
      env.FLAGSMITH_CONVERSION_EVENT ||
      'button_click'
    ).trim(),

    controlValue: String(
      env.FLAGSMITH_CONTROL_VALUE ||
      'Get Started'
    ),

    variantBValue: String(
      env.FLAGSMITH_VARIANT_B_VALUE ||
      'Start Free Trial'
    ),

    minSample:
      parseOptionalInt(env.MIN_SAMPLE) || 2064,
  };
}

/**
 * Build Flagsmith SDK constructor options.
 *
 * Flag evaluation uses apiUrl.
 *
 * Experimentation event ingestion uses:
 *
 * eventProcessorConfig: {
 *   eventsApiUrl: "http://localhost:8000/api/"
 * }
 *
 * Demo mode and UI feature clients disable SDK event emission.
 */
function buildFlagsmithSdkOptions({
  environmentKey,
  sdkApiUrl,
  eventsApiUrl,
  enableEvents,
}) {
  const normalizedApiUrl =
    normalizeApiUrl(sdkApiUrl);

  const normalizedEventsUrl =
    normalizeApiUrl(eventsApiUrl);

  const isSelfHosted = Boolean(
    normalizedApiUrl &&
    !isFlagsmithCloudUrl(normalizedApiUrl)
  );

  // Reject accidental cloud event ingestion
  // when using a self-hosted SDK.
  if (
    isSelfHosted &&
    normalizedEventsUrl &&
    isFlagsmithCloudUrl(normalizedEventsUrl)
  ) {
    throw new Error(
      `Refusing to send events from self-hosted SDK ` +
      `(${normalizedApiUrl}) to Flagsmith Cloud ` +
      `(${normalizedEventsUrl}).`
    );
  }

  const options = {
    environmentKey,
    enableEvents: Boolean(enableEvents),
  };

  // Configure flag evaluation endpoint.
  if (normalizedApiUrl) {
    options.apiUrl = normalizedApiUrl;
  }

  // Configure event ingestion endpoint using the
  // nested SDK event processor configuration.
  if (enableEvents) {
    const resolvedEventsUrl =
      normalizedEventsUrl ||
      (
        isSelfHosted
          ? deriveSelfHostedEventsApiUrl(normalizedApiUrl)
          : null
      );

    if (resolvedEventsUrl) {
      options.eventProcessorConfig = {
        eventsApiUrl: resolvedEventsUrl,
      };
    }
  }

  return options;
}

/**
 * Build an optional Flagsmith experiment dashboard link.
 */
function buildDashboardExperimentUrl(config) {
  if (
    !config.dashboardBaseUrl ||
    !config.projectId ||
    !config.environmentKey ||
    !config.experimentId
  ) {
    return null;
  }

  return (
    `${config.dashboardBaseUrl}` +
    `/project/${config.projectId}` +
    `/environment/${encodeURIComponent(config.environmentKey)}` +
    `/experiments/${config.experimentId}`
  );
}

module.exports = {
  normalizeApiUrl,
  parseOptionalInt,
  isFlagsmithCloudUrl,
  isLocalUrl,
  isPlaceholderValue,
  deriveSelfHostedEventsApiUrl,
  getConfig,
  buildFlagsmithSdkOptions,
  buildDashboardExperimentUrl,
};
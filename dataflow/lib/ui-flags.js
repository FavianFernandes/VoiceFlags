
/**
 * Independent UI Feature Flag Evaluation Module for DataFlow
 * ==========================================================
 * Connects exclusively to the DataFlow Development UI environment using
 * FLAGSMITH_UI_ENVIRONMENT_KEY and the self-hosted Flagsmith API.
 *
 * Isolation & Safety Guarantees:
 * - Uses a dedicated @flagsmith/nodejs client initialized with enableEvents: false.
 * - Evaluates environment-level flags solely via getEnvironmentFlags()
 *   (never calls getExperimentFlag() or trackEvent()).
 * - Never falls back to FLAGSMITH_ENVIRONMENT_KEY or Flagsmith Cloud APIs.
 * - Strictly validates remote config values (accent_color, announcement text).
 * - Preserves last known valid UI state across temporary SDK/network failures,
 *   and falls back to safe defaults when no valid state has ever been retrieved.
 */

const { Flagsmith } = require('@flagsmith/nodejs');
const {
  buildFlagsmithSdkOptions,
  isFlagsmithCloudUrl,
  isPlaceholderValue,
} = require('./flagsmith-config');

const DEFAULT_ACCENT_COLOR = '#8b5cf6';

const DEFAULT_ANNOUNCEMENT_TEXT =
  'Live feature flags active: DataFlow UI is controlled in real time via Flagsmith.';

const MAX_ANNOUNCEMENT_LENGTH = 200;

const DEFAULT_UI_FLAGS = Object.freeze({
  dark_mode: true,
  announcement_banner: false,
  announcement_text: DEFAULT_ANNOUNCEMENT_TEXT,
  analytics_panel: true,
  accent_color: DEFAULT_ACCENT_COLOR,
  chat_widget: false,
});

// Strict allow-list of common named colours mapped to normalized hex values
const NAMED_ACCENT_COLORS = Object.freeze({
  purple: '#8b5cf6',
  violet: '#7c3aed',
  indigo: '#6366f1',
  blue: '#3b82f6',
  sky: '#0ea5e9',
  cyan: '#06b6d4',
  teal: '#14b8a6',
  green: '#22c55e',
  emerald: '#10b981',
  yellow: '#eab308',
  amber: '#f59e0b',
  orange: '#f97316',
  red: '#ef4444',
  rose: '#f43f5e',
  pink: '#ec4899',
});

const HEX_COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

/**
 * Validate and normalize an accent colour string to lowercase #rrggbb.
 * Rejects CSS injection, invalid hex lengths, unknown names, and non-strings.
 */
function validateAccentColor(rawValue, fallback = DEFAULT_ACCENT_COLOR) {
  if (typeof rawValue !== 'string') {
    return fallback;
  }

  const trimmed = rawValue.trim();

  if (!trimmed) {
    return fallback;
  }

  const hexMatch = HEX_COLOR_RE.exec(trimmed);

  if (hexMatch) {
    const hexBody = hexMatch[1].toLowerCase();

    if (hexBody.length === 3) {
      return `#${hexBody[0]}${hexBody[0]}${hexBody[1]}${hexBody[1]}${hexBody[2]}${hexBody[2]}`;
    }

    return `#${hexBody}`;
  }

  const named = NAMED_ACCENT_COLORS[trimmed.toLowerCase()];

  // FIX 1: Reject inherited object properties and non-string values.
  if (typeof named === 'string') {
    return named;
  }

  return fallback;
}

/**
 * Convert a validated #rrggbb hex string into "r, g, b" for CSS rgba() variables.
 */
function hexToRgbTuple(hexColor) {
  const safeHex = validateAccentColor(hexColor, DEFAULT_ACCENT_COLOR);

  const r = parseInt(safeHex.slice(1, 3), 16);
  const g = parseInt(safeHex.slice(3, 5), 16);
  const b = parseInt(safeHex.slice(5, 7), 16);

  return `${r}, ${g}, ${b}`;
}

/**
 * Sanitize optional banner remote config text to plain, bounded text.
 */
function sanitizeAnnouncementText(
  rawValue,
  fallback = DEFAULT_ANNOUNCEMENT_TEXT
) {
  if (typeof rawValue !== 'string') {
    return fallback;
  }

  const cleaned = rawValue
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return fallback;
  }

  return cleaned.slice(0, MAX_ANNOUNCEMENT_LENGTH);
}

/**
 * Read a single feature flag from a Flagsmith Flags collection without
 * confusing missing DefaultFlag entries with explicitly disabled flags.
 */
function readFlag(flagsCollection, featureName) {
  if (!flagsCollection || typeof flagsCollection !== 'object') {
    return null;
  }

  if (typeof flagsCollection.getFlag === 'function') {
    const flag = flagsCollection.getFlag(featureName);

    if (!flag || flag.isDefault === true) {
      return null;
    }

    return {
      enabled: Boolean(flag.enabled),
      value: flag.value ?? null,
    };
  }

  if (
    flagsCollection.flags &&
    typeof flagsCollection.flags === 'object'
  ) {
    const direct = flagsCollection.flags[featureName];

    if (!direct || direct.isDefault === true) {
      return null;
    }

    return {
      enabled: Boolean(direct.enabled),
      value: direct.value ?? null,
    };
  }

  return null;
}

/**
 * Map a Flagsmith environment Flags response into sanitized DataFlow UI flag states.
 */
function mapUiFlags(flagsCollection) {
  const darkFlag = readFlag(flagsCollection, 'dark_mode');
  const bannerFlag = readFlag(flagsCollection, 'announcement_banner');
  const analyticsFlag = readFlag(flagsCollection, 'analytics_panel');
  const accentFlag = readFlag(flagsCollection, 'accent_color');
  const chatFlag = readFlag(flagsCollection, 'chat_widget');

  // FIX 2: Apply the configured colour only when the flag is enabled.
  const accentColor =
    accentFlag &&
    accentFlag.enabled &&
    accentFlag.value !== null &&
    accentFlag.value !== undefined
      ? validateAccentColor(accentFlag.value, DEFAULT_ACCENT_COLOR)
      : DEFAULT_ACCENT_COLOR;

  return {
    dark_mode:
      darkFlag !== null
        ? darkFlag.enabled
        : DEFAULT_UI_FLAGS.dark_mode,

    announcement_banner:
      bannerFlag !== null
        ? bannerFlag.enabled
        : DEFAULT_UI_FLAGS.announcement_banner,

    announcement_text:
      bannerFlag !== null
        ? sanitizeAnnouncementText(
            bannerFlag.value,
            DEFAULT_ANNOUNCEMENT_TEXT
          )
        : DEFAULT_ANNOUNCEMENT_TEXT,

    analytics_panel:
      analyticsFlag !== null
        ? analyticsFlag.enabled
        : DEFAULT_UI_FLAGS.analytics_panel,

    accent_color: accentColor,

    chat_widget:
      chatFlag !== null
        ? chatFlag.enabled
        : DEFAULT_UI_FLAGS.chat_widget,
  };
}

/**
 * Create an independent UI feature flag service backed by a non-emitting
 * Flagsmith client.
 *
 * Never falls back to FLAGSMITH_ENVIRONMENT_KEY or Flagsmith Cloud APIs.
 */
function createUiFlagsService({
  config,
  flagsmith: injectedClient = null,
  logger = console,
} = {}) {
  let uiClient = injectedClient || null;
  let sdkOptions = null;
  let configured = Boolean(injectedClient);
  let configIssue = null;

  if (!uiClient) {
    const uiKey = config?.uiEnvironmentKey
      ? String(config.uiEnvironmentKey).trim()
      : '';

    const expKey = config?.environmentKey
      ? String(config.environmentKey).trim()
      : '';

    const sdkApiUrl = config?.sdkApiUrl || null;

    if (isPlaceholderValue(uiKey)) {
      configIssue =
        'FLAGSMITH_UI_ENVIRONMENT_KEY is not configured; using safe UI defaults.';
    } else if (
      !isPlaceholderValue(expKey) &&
      uiKey === expKey
    ) {
      configIssue =
        'FLAGSMITH_UI_ENVIRONMENT_KEY matches FLAGSMITH_ENVIRONMENT_KEY; refusing shared environment to preserve isolation.';

      logger.error(`UI Flags: ${configIssue}`);
    } else if (
      !sdkApiUrl ||
      isFlagsmithCloudUrl(sdkApiUrl)
    ) {
      configIssue =
        'Self-hosted Flagsmith API URL is required for UI flags; cloud API fallback is disabled.';

      logger.error(`UI Flags: ${configIssue}`);
    } else {
      sdkOptions = buildFlagsmithSdkOptions({
        environmentKey: uiKey,
        sdkApiUrl,
        enableEvents: false,
      });

      uiClient = new Flagsmith(sdkOptions);
      configured = true;
    }
  }

  let lastValidFlags = null;
  let lastUpdatedAt = null;

  async function getUiFlags() {
    if (!uiClient) {
      return {
        ok: false,
        configured: false,
        source: 'default',
        flags: { ...DEFAULT_UI_FLAGS },
        updatedAt: null,
      };
    }

    try {
      // Environment-level evaluation only.
      // Never calls getExperimentFlag() or trackEvent().
      const envFlags = await uiClient.getEnvironmentFlags();

      const mapped = mapUiFlags(envFlags);

      lastValidFlags = { ...mapped };
      lastUpdatedAt = new Date().toISOString();

      return {
        ok: true,
        configured: true,
        source: 'live',
        flags: { ...mapped },
        updatedAt: lastUpdatedAt,
      };
    } catch (err) {
      logger.error(
        `UI feature flag evaluation failed: ${err.message}`
      );

      // Preserve the last known valid state during temporary outages.
      if (lastValidFlags) {
        return {
          ok: false,
          configured: true,
          source: 'cached',
          flags: { ...lastValidFlags },
          updatedAt: lastUpdatedAt,
        };
      }

      // Safe defaults if no valid state has ever been retrieved.
      return {
        ok: false,
        configured: true,
        source: 'default',
        flags: { ...DEFAULT_UI_FLAGS },
        updatedAt: null,
      };
    }
  }

  async function close() {
    if (uiClient && typeof uiClient.close === 'function') {
      await uiClient.close();
    }
  }

  return {
    getUiFlags,
    close,
    isConfigured: () => configured,
    getConfigIssue: () => configIssue,
    getSdkOptions: () => (sdkOptions ? { ...sdkOptions } : null),
  };
}

module.exports = {
  DEFAULT_ACCENT_COLOR,
  DEFAULT_ANNOUNCEMENT_TEXT,
  DEFAULT_UI_FLAGS,
  NAMED_ACCENT_COLORS,
  validateAccentColor,
  hexToRgbTuple,
  sanitizeAnnouncementText,
  mapUiFlags,
  createUiFlagsService,
};

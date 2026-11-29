/**
 * VoiceFlags Embeddable AI Workspace Widget (widget.js)
 * =====================================================
 * Reusable, zero-dependency vanilla JavaScript widget with Shadow DOM isolation.
 *
 * Integration (split-screen mode, e.g. DataFlow):
 *   <script src="http://localhost:3000/widget.js" data-mode="split" data-width="40" defer></script>
 *
 * Integration (floating overlay mode, safe default for external sites):
 *   <script src="http://localhost:3000/widget.js" data-mode="overlay" defer></script>
 */
(function () {
  'use strict';

  var HOST_ID = 'voiceflags-widget-host';
  if (window.__VOICEFLAGS_WIDGET_MOUNTED__ || document.getElementById(HOST_ID)) {
    return;
  }
  window.__VOICEFLAGS_WIDGET_MOUNTED__ = true;

  // Resolve script tag synchronously before async/deferred callbacks run
  var scriptEl = document.currentScript;
  if (!scriptEl) {
    var scripts = document.getElementsByTagName('script');
    for (var i = scripts.length - 1; i >= 0; i--) {
      if (scripts[i].src && scripts[i].src.indexOf('widget.js') !== -1) {
        scriptEl = scripts[i];
        break;
      }
    }
  }

  var serverOrigin = window.location.origin;
  try {
    if (scriptEl && scriptEl.src) {
      serverOrigin = new URL(scriptEl.src, window.location.href).origin;
    }
  } catch (_) {}

  var embedUrl = serverOrigin + '/?embed=1';
  var rawMode = (scriptEl && scriptEl.getAttribute('data-mode') || 'overlay').trim().toLowerCase();
  var configuredMode = rawMode === 'split' ? 'split' : 'overlay';

  var rawWidth = parseFloat(scriptEl && scriptEl.getAttribute('data-width'));
  var defaultWidthPercent = Number.isFinite(rawWidth) ? Math.min(Math.max(rawWidth, 24), 75) : 40;

  var STORAGE_KEY = 'voiceflags_widget_width_pct';
  var MOBILE_BREAKPOINT = 768;
  var MIN_PANEL_PX = 320;
  var MIN_HOST_PX = 320;
  var MAX_Z_INDEX = 2147483000;

  var state = {
    isOpen: false,
    isMaximized: false,
    isDragging: false,
    widthPercent: loadSavedWidthPercent(defaultWidthPercent),
    iframeSessionId: 0,
    closeTimer: null,
    voiceState: {
      connected: false,
      connecting: false,
      micEnabled: false,
      room: null,
    },
  };

  var savedHostStyles = null;
  var iframeEl = null;

  function loadSavedWidthPercent(fallback) {
    try {
      var stored = parseFloat(window.sessionStorage.getItem(STORAGE_KEY));
      if (Number.isFinite(stored) && stored >= 20 && stored <= 85) {
        return stored;
      }
    } catch (_) {}
    return fallback;
  }

  function saveWidthPercent(pct) {
    try {
      window.sessionStorage.setItem(STORAGE_KEY, String(Number(pct.toFixed(2))));
    } catch (_) {}
  }

  function isMobileViewport() {
    return window.innerWidth <= MOBILE_BREAKPOINT;
  }

  function getWidthBounds() {
    var vw = Math.max(window.innerWidth || 1024, 320);
    if (isMobileViewport()) {
      return { min: vw, max: vw };
    }
    var min = Math.min(MIN_PANEL_PX, Math.floor(vw * 0.8));
    var max =
      configuredMode === 'split'
        ? Math.max(min, Math.min(vw - MIN_HOST_PX, Math.floor(vw * 0.78)))
        : Math.max(min, Math.min(vw - 24, Math.floor(vw * 0.85)));
    return { min: min, max: max };
  }

  function clampPanelPx(px) {
    var bounds = getWidthBounds();
    return Math.round(Math.min(Math.max(px, bounds.min), bounds.max));
  }

  function getActivePanelPx() {
    var vw = Math.max(window.innerWidth || 1024, 320);
    if (state.isMaximized || isMobileViewport()) {
      return vw;
    }
    return clampPanelPx((state.widthPercent / 100) * vw);
  }

  // ── Host Layout Preservation & Split-Screen Resizing ───────────────────────
  function captureHostStyles() {
    if (savedHostStyles || !document.body) return;
    savedHostStyles = {
      bodyWidth: document.body.style.width,
      bodyMaxWidth: document.body.style.maxWidth,
      bodyBoxSizing: document.body.style.boxSizing,
      bodyOverflowX: document.body.style.overflowX,
      bodyTransition: document.body.style.transition,
      htmlOverflowX: document.documentElement.style.overflowX,
    };
  }

  function applyHostSplitLayout(panelPx) {
    if (configuredMode !== 'split' || !document.body) return;
    captureHostStyles();

    if (state.isMaximized || isMobileViewport()) {
      restoreHostLayout();
      return;
    }

    var hostWidth = 'calc(100% - ' + panelPx + 'px)';
    document.documentElement.style.overflowX = 'hidden';
    document.body.style.boxSizing = 'border-box';
    document.body.style.overflowX = 'hidden';
    document.body.style.transition = state.isDragging
      ? 'none'
      : 'width 0.22s cubic-bezier(0.16, 1, 0.3, 1), max-width 0.22s cubic-bezier(0.16, 1, 0.3, 1)';
    document.body.style.width = hostWidth;
    document.body.style.maxWidth = hostWidth;
  }

  function restoreHostLayout() {
    if (!savedHostStyles || !document.body) return;
    document.body.style.width = savedHostStyles.bodyWidth;
    document.body.style.maxWidth = savedHostStyles.bodyMaxWidth;
    document.body.style.boxSizing = savedHostStyles.bodyBoxSizing;
    document.body.style.overflowX = savedHostStyles.bodyOverflowX;
    document.body.style.transition = savedHostStyles.bodyTransition;
    document.documentElement.style.overflowX = savedHostStyles.htmlOverflowX;
    savedHostStyles = null;
  }

  // ── Shadow DOM Mount ───────────────────────────────────────────────────────
  function mount() {
    var host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText =
      'position:fixed;inset:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:' +
      MAX_Z_INDEX +
      ';';

    var shadow = host.attachShadow({ mode: 'open' });

    var styleEl = document.createElement('style');
    styleEl.textContent = [
      ':host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }',
      '*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }',

      /* Floating FRIDAY-inspired Holographic Robot Launcher (Bottom-Right) */
      '.vf-launcher-wrap {',
      '  position: fixed;',
      '  right: 22px;',
      '  bottom: 22px;',
      '  z-index: 10;',
      '  pointer-events: auto;',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 10px;',
      '  transition: opacity 0.2s ease, transform 0.25s cubic-bezier(0.16, 1, 0.3, 1);',
      '}',
      '.vf-launcher-wrap.hidden {',
      '  opacity: 0;',
      '  transform: scale(0.8) translateY(10px);',
      '  pointer-events: none;',
      '}',
      '.vf-tooltip {',
      '  position: absolute;',
      '  right: calc(100% + 12px);',
      '  top: 50%;',
      '  transform: translateY(-50%) translateX(6px);',
      '  padding: 6px 11px;',
      '  border-radius: 7px;',
      '  background: rgba(2, 12, 28, 0.94);',
      '  border: 1px solid rgba(0, 240, 255, 0.45);',
      '  color: #dffaff;',
      '  font-size: 12px;',
      '  font-weight: 700;',
      '  letter-spacing: 1px;',
      '  text-transform: uppercase;',
      '  white-space: nowrap;',
      '  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5), 0 0 14px rgba(0, 240, 255, 0.25);',
      '  opacity: 0;',
      '  pointer-events: none;',
      '  transition: opacity 0.18s ease, transform 0.18s ease;',
      '}',
      '.vf-launcher-wrap:hover .vf-tooltip,',
      '.vf-launcher:focus-visible + .vf-tooltip {',
      '  opacity: 1;',
      '  transform: translateY(-50%) translateX(0);',
      '}',
      '.vf-launcher {',
      '  position: relative;',
      '  width: 62px;',
      '  height: 62px;',
      '  border-radius: 50%;',
      '  border: 1.5px solid rgba(0, 240, 255, 0.72);',
      '  background: radial-gradient(circle at 50% 42%, rgba(0, 168, 255, 0.28) 0%, rgba(3, 14, 32, 0.96) 68%, #020712 100%);',
      '  cursor: pointer;',
      '  display: grid;',
      '  place-items: center;',
      '  outline: none;',
      '  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.6), 0 0 22px rgba(0, 240, 255, 0.45), inset 0 0 16px rgba(0, 168, 255, 0.35);',
      '  animation: vfPulseGlow 3s ease-in-out infinite alternate;',
      '  transition: transform 0.22s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.22s ease, border-color 0.22s ease;',
      '}',
      '.vf-launcher:hover {',
      '  transform: translateY(-3px) scale(1.06);',
      '  border-color: #ffffff;',
      '  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65), 0 0 32px rgba(0, 240, 255, 0.8), inset 0 0 22px rgba(0, 240, 255, 0.5);',
      '}',
      '.vf-launcher:focus-visible {',
      '  box-shadow: 0 0 0 3px rgba(0, 240, 255, 0.45), 0 0 28px rgba(0, 240, 255, 0.85);',
      '}',
      '.vf-launcher::before {',
      '  content: "";',
      '  position: absolute;',
      '  inset: -5px;',
      '  border-radius: 50%;',
      '  border: 1px dashed rgba(0, 240, 255, 0.45);',
      '  animation: vfOrbit 14s linear infinite;',
      '  pointer-events: none;',
      '}',
      '.vf-avatar-svg {',
      '  width: 42px;',
      '  height: 42px;',
      '  filter: drop-shadow(0 0 6px rgba(0, 240, 255, 0.8));',
      '}',
      '.vf-eye-glow { animation: vfEyePulse 2.4s ease-in-out infinite alternate; }',
      '.vf-ring-spin { transform-origin: 32px 32px; animation: vfOrbit 10s linear infinite; }',
      '@keyframes vfPulseGlow {',
      '  0% { box-shadow: 0 10px 28px rgba(0,0,0,0.58), 0 0 18px rgba(0,240,255,0.38), inset 0 0 14px rgba(0,168,255,0.3); }',
      '  100% { box-shadow: 0 12px 34px rgba(0,0,0,0.65), 0 0 28px rgba(0,240,255,0.72), inset 0 0 20px rgba(0,240,255,0.48); }',
      '}',
      '@keyframes vfEyePulse {',
      '  0% { opacity: 0.72; }',
      '  100% { opacity: 1; }',
      '}',
      '@keyframes vfOrbit {',
      '  from { transform: rotate(0deg); }',
      '  to { transform: rotate(360deg); }',
      '}',

      /* Resizable AI Workspace Panel */
      '.vf-workspace {',
      '  position: fixed;',
      '  top: 0;',
      '  right: 0;',
      '  bottom: 0;',
      '  width: 40vw;',
      '  display: none;',
      '  flex-direction: column;',
      '  background: #020712;',
      '  border-left: 1px solid rgba(0, 240, 255, 0.35);',
      '  box-shadow: -12px 0 42px rgba(0, 0, 0, 0.65), -2px 0 24px rgba(0, 240, 255, 0.16);',
      '  pointer-events: auto;',
      '  z-index: 20;',
      '  transition: width 0.22s cubic-bezier(0.16, 1, 0.3, 1);',
      '}',
      '.vf-workspace.open { display: flex; }',
      '.vf-workspace.dragging { transition: none; }',
      '.vf-workspace.maximized, .vf-workspace.mobile {',
      '  left: 0;',
      '  width: 100vw !important;',
      '  border-left: none;',
      '}',

      /* Draggable Vertical Divider */
      '.vf-divider {',
      '  position: absolute;',
      '  top: 0;',
      '  bottom: 0;',
      '  left: -6px;',
      '  width: 12px;',
      '  cursor: col-resize;',
      '  z-index: 30;',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  touch-action: none;',
      '  outline: none;',
      '}',
      '.vf-divider::before {',
      '  content: "";',
      '  width: 2px;',
      '  height: 100%;',
      '  background: linear-gradient(180deg, rgba(0,240,255,0.18), rgba(0,240,255,0.7), rgba(0,168,255,0.18));',
      '  transition: width 0.15s ease, background 0.15s ease, box-shadow 0.15s ease;',
      '}',
      '.vf-divider::after {',
      '  content: "";',
      '  position: absolute;',
      '  width: 4px;',
      '  height: 44px;',
      '  border-radius: 999px;',
      '  background: #00f0ff;',
      '  box-shadow: 0 0 12px rgba(0, 240, 255, 0.85);',
      '  opacity: 0.72;',
      '  transition: opacity 0.15s ease, transform 0.15s ease;',
      '}',
      '.vf-divider:hover::before, .vf-divider:focus-visible::before, .vf-workspace.dragging .vf-divider::before {',
      '  width: 3px;',
      '  background: #00f0ff;',
      '  box-shadow: 0 0 14px rgba(0, 240, 255, 0.9);',
      '}',
      '.vf-divider:hover::after, .vf-divider:focus-visible::after, .vf-workspace.dragging .vf-divider::after {',
      '  opacity: 1;',
      '  transform: scaleY(1.2);',
      '}',
      '.vf-workspace.maximized .vf-divider, .vf-workspace.mobile .vf-divider {',
      '  display: none;',
      '}',

      /* Workspace Top Control Bar */
      '.vf-topbar {',
      '  height: 40px;',
      '  flex-shrink: 0;',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  padding: 0 10px 0 14px;',
      '  background: linear-gradient(90deg, rgba(3, 18, 40, 0.98), rgba(2, 11, 26, 0.98));',
      '  border-bottom: 1px solid rgba(0, 240, 255, 0.24);',
      '  color: #e6fbff;',
      '  user-select: none;',
      '}',
      '.vf-topbar-left {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 8px;',
      '  min-width: 0;',
      '}',
      '.vf-brand {',
      '  font-size: 11.5px;',
      '  font-weight: 800;',
      '  letter-spacing: 1.8px;',
      '  color: #ffffff;',
      '  text-shadow: 0 0 10px rgba(0, 240, 255, 0.65);',
      '  white-space: nowrap;',
      '}',
      '.vf-pill {',
      '  display: inline-flex;',
      '  align-items: center;',
      '  gap: 5px;',
      '  padding: 2px 8px;',
      '  border-radius: 999px;',
      '  font-size: 10px;',
      '  font-weight: 700;',
      '  letter-spacing: 0.7px;',
      '  text-transform: uppercase;',
      '  background: rgba(0, 168, 255, 0.14);',
      '  border: 1px solid rgba(0, 240, 255, 0.32);',
      '  color: #9beeff;',
      '  white-space: nowrap;',
      '}',
      '.vf-pill-dot {',
      '  width: 6px;',
      '  height: 6px;',
      '  border-radius: 50%;',
      '  background: #00f0ff;',
      '  box-shadow: 0 0 8px #00f0ff;',
      '}',
      '.vf-pill.live { border-color: rgba(0, 255, 136, 0.55); color: #a7ffd3; }',
      '.vf-pill.live .vf-pill-dot { background: #00ff88; box-shadow: 0 0 8px #00ff88; }',
      '.vf-pill.warn { border-color: rgba(255, 183, 3, 0.55); color: #ffe199; }',
      '.vf-pill.warn .vf-pill-dot { background: #ffb703; box-shadow: 0 0 8px #ffb703; }',

      '.vf-controls {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 5px;',
      '  flex-shrink: 0;',
      '}',
      '.vf-ctrl-btn {',
      '  width: 28px;',
      '  height: 26px;',
      '  border-radius: 5px;',
      '  border: 1px solid rgba(0, 240, 255, 0.26);',
      '  background: rgba(0, 168, 255, 0.1);',
      '  color: #bff6ff;',
      '  display: grid;',
      '  place-items: center;',
      '  cursor: pointer;',
      '  outline: none;',
      '  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;',
      '}',
      '.vf-ctrl-btn:hover, .vf-ctrl-btn:focus-visible {',
      '  background: rgba(0, 240, 255, 0.24);',
      '  border-color: #00f0ff;',
      '  color: #ffffff;',
      '}',
      '.vf-ctrl-btn.close:hover, .vf-ctrl-btn.close:focus-visible {',
      '  background: rgba(255, 77, 109, 0.3);',
      '  border-color: #ff4d6d;',
      '  color: #ffffff;',
      '}',
      '.vf-ctrl-btn.hidden { display: none; }',

      /* Iframe Stage + Drag Shield */
      '.vf-stage {',
      '  position: relative;',
      '  flex: 1;',
      '  min-height: 0;',
      '  background: #020712;',
      '}',
      '.vf-iframe {',
      '  width: 100%;',
      '  height: 100%;',
      '  border: 0;',
      '  display: block;',
      '  background: #020712;',
      '}',
      '.vf-workspace.dragging .vf-iframe {',
      '  pointer-events: none;',
      '}',
      '.vf-drag-shield {',
      '  position: fixed;',
      '  inset: 0;',
      '  cursor: col-resize;',
      '  display: none;',
      '  pointer-events: auto;',
      '  z-index: 25;',
      '}',
      '.vf-drag-shield.active { display: block; }',
    ].join('\n');

    shadow.appendChild(styleEl);

    // Floating FRIDAY-inspired Holographic Robot Launcher
    var launcherWrap = document.createElement('div');
    launcherWrap.className = 'vf-launcher-wrap';
    launcherWrap.innerHTML =
      '<button class="vf-launcher" id="vfLauncher" type="button" aria-label="Open VoiceFlags AI workspace">' +
      '  <svg class="vf-avatar-svg" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
      '    <circle class="vf-ring-spin" cx="32" cy="32" r="28" stroke="#00f0ff" stroke-opacity="0.55" stroke-width="1.4" stroke-dasharray="10 6" />' +
      '    <circle cx="32" cy="32" r="23" stroke="#00a8ff" stroke-opacity="0.4" stroke-width="1" />' +
      '    <path d="M20 22L26 14H38L44 22V39L37 49H27L20 39V22Z" fill="rgba(0, 168, 255, 0.16)" stroke="#00f0ff" stroke-width="1.8" stroke-linejoin="round" />' +
      '    <path d="M26 14L28 21H36L38 14" stroke="#00a8ff" stroke-width="1.2" stroke-linejoin="round" />' +
      '    <path class="vf-eye-glow" d="M23.5 29.5L29.5 31.2L29.5 33.4L24.2 32.2Z" fill="#00f0ff" />' +
      '    <path class="vf-eye-glow" d="M40.5 29.5L34.5 31.2L34.5 33.4L39.8 32.2Z" fill="#00f0ff" />' +
      '    <path d="M27.5 41H36.5" stroke="#00f0ff" stroke-width="1.6" stroke-linecap="round" />' +
      '    <circle cx="32" cy="24.5" r="2" fill="#e6ffff" />' +
      '    <path d="M16 30H20M44 30H48" stroke="#00a8ff" stroke-width="1.6" stroke-linecap="round" />' +
      '  </svg>' +
      '</button>' +
      '<span class="vf-tooltip" role="tooltip">VoiceFlags</span>';

    // Workspace Shell
    var workspace = document.createElement('aside');
    workspace.className = 'vf-workspace';
    workspace.setAttribute('role', 'region');
    workspace.setAttribute('aria-label', 'VoiceFlags AI Workspace');
    workspace.innerHTML =
      '<div class="vf-divider" id="vfDivider" role="separator" aria-orientation="vertical" aria-label="Resize VoiceFlags workspace" tabindex="0"></div>' +
      '<div class="vf-topbar">' +
      '  <div class="vf-topbar-left">' +
      '    <span class="vf-brand">VOICEFLAGS</span>' +
      '    <span class="vf-pill" id="vfStatusPill"><span class="vf-pill-dot"></span><span id="vfStatusText">READY</span></span>' +
      '  </div>' +
      '  <div class="vf-controls">' +
      '    <button class="vf-ctrl-btn" id="vfMinimizeBtn" type="button" title="Minimize (disconnects voice)" aria-label="Minimize VoiceFlags">' +
      '      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><line x1="5" y1="12" x2="19" y2="12"/></svg>' +
      '    </button>' +
      '    <button class="vf-ctrl-btn" id="vfMaximizeBtn" type="button" title="Maximize workspace" aria-label="Maximize VoiceFlags">' +
      '      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="4" y="4" width="16" height="16" rx="1.5"/></svg>' +
      '    </button>' +
      '    <button class="vf-ctrl-btn hidden" id="vfRestoreBtn" type="button" title="Restore split width" aria-label="Restore VoiceFlags width">' +
      '      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1"><rect x="4" y="8" width="12" height="12" rx="1"/><path d="M8 8V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-3"/></svg>' +
      '    </button>' +
      '    <button class="vf-ctrl-btn close" id="vfCloseBtn" type="button" title="Close workspace" aria-label="Close VoiceFlags">' +
      '      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>' +
      '    </button>' +
      '  </div>' +
      '</div>' +
      '<div class="vf-stage" id="vfStage"></div>';

    var dragShield = document.createElement('div');
    dragShield.className = 'vf-drag-shield';

    shadow.appendChild(dragShield);
    shadow.appendChild(launcherWrap);
    shadow.appendChild(workspace);
    (document.documentElement || document.body).appendChild(host);

    // Shadow DOM Element References
    var launcherBtn = shadow.getElementById('vfLauncher');
    var divider = shadow.getElementById('vfDivider');
    var stage = shadow.getElementById('vfStage');
    var statusPill = shadow.getElementById('vfStatusPill');
    var statusText = shadow.getElementById('vfStatusText');
    var minimizeBtn = shadow.getElementById('vfMinimizeBtn');
    var maximizeBtn = shadow.getElementById('vfMaximizeBtn');
    var restoreBtn = shadow.getElementById('vfRestoreBtn');
    var closeBtn = shadow.getElementById('vfCloseBtn');

    function updateStatusPill() {
      var vs = state.voiceState;
      statusPill.className = 'vf-pill';
      if (vs.connected && vs.micEnabled) {
        statusPill.classList.add('live');
        statusText.textContent = 'VOICE LIVE';
      } else if (vs.connected) {
        statusPill.classList.add('warn');
        statusText.textContent = 'MIC MUTED';
      } else if (vs.connecting) {
        statusPill.classList.add('warn');
        statusText.textContent = 'CONNECTING';
      } else {
        statusText.textContent = configuredMode === 'split' ? 'SPLIT HUD' : 'OVERLAY';
      }
    }

    function syncWorkspaceLayout() {
      if (!state.isOpen) return;

      var mobile = isMobileViewport();
      workspace.classList.toggle('mobile', mobile);
      workspace.classList.toggle('maximized', !mobile && state.isMaximized);

      maximizeBtn.classList.toggle('hidden', mobile || state.isMaximized);
      restoreBtn.classList.toggle('hidden', mobile || !state.isMaximized);

      var panelPx = getActivePanelPx();
      if (!mobile && !state.isMaximized) {
        workspace.style.width = panelPx + 'px';
      } else {
        workspace.style.width = '';
      }

      var bounds = getWidthBounds();
      divider.setAttribute('aria-valuemin', String(bounds.min));
      divider.setAttribute('aria-valuemax', String(bounds.max));
      divider.setAttribute('aria-valuenow', String(panelPx));

      applyHostSplitLayout(panelPx);
    }

    function createIframe() {
      removeIframeNow();
      var frame = document.createElement('iframe');
      frame.className = 'vf-iframe';
      frame.src = embedUrl;
      frame.title = 'VoiceFlags AI Workspace';
      frame.allow = 'microphone; autoplay';
      frame.setAttribute('referrerpolicy', 'origin');
      stage.appendChild(frame);
      iframeEl = frame;
    }

    function removeIframeNow() {
      if (state.closeTimer) {
        clearTimeout(state.closeTimer);
        state.closeTimer = null;
      }
      if (iframeEl) {
        try {
          iframeEl.src = 'about:blank';
        } catch (_) {}
        if (iframeEl.parentNode) {
          iframeEl.parentNode.removeChild(iframeEl);
        }
        iframeEl = null;
      }
    }

    function openWorkspace() {
      if (state.isOpen) return;

      // Cancel any pending delayed teardown from a previous close
      if (state.closeTimer) {
        clearTimeout(state.closeTimer);
        state.closeTimer = null;
      }

      state.iframeSessionId += 1;
      state.isOpen = true;
      state.isMaximized = false;
      state.voiceState = { connected: false, connecting: false, micEnabled: false, room: null };
      updateStatusPill();

      createIframe();
      launcherWrap.classList.add('hidden');
      workspace.classList.add('open');
      syncWorkspaceLayout();
    }

    function closeWorkspace() {
      if (!state.isOpen) return;

      var closingSessionId = state.iframeSessionId;
      var hadActiveSession = Boolean(
        iframeEl && (state.voiceState.connected || state.voiceState.connecting)
      );

      // Ask iframe to cleanly disconnect LiveKit, mic, and pending token fetch
      if (iframeEl && iframeEl.contentWindow) {
        try {
          iframeEl.contentWindow.postMessage({ type: 'voiceflags:disconnect' }, serverOrigin);
        } catch (_) {}
      }

      state.isOpen = false;
      state.isMaximized = false;
      state.isDragging = false;
      state.voiceState = { connected: false, connecting: false, micEnabled: false, room: null };
      updateStatusPill();

      workspace.classList.remove('open', 'maximized', 'dragging');
      dragShield.classList.remove('active');
      launcherWrap.classList.remove('hidden');
      restoreHostLayout();

      if (hadActiveSession) {
        // Brief window for postMessage disconnect before unloading iframe
        state.closeTimer = setTimeout(function () {
          state.closeTimer = null;
          if (!state.isOpen && state.iframeSessionId === closingSessionId) {
            removeIframeNow();
          }
        }, 140);
      } else {
        removeIframeNow();
      }
    }

    function setPanelWidthPx(targetPx) {
      if (state.isMaximized || isMobileViewport()) return;
      var vw = Math.max(window.innerWidth || 1024, 320);
      var clamped = clampPanelPx(targetPx);
      state.widthPercent = (clamped / vw) * 100;
      saveWidthPercent(state.widthPercent);
      syncWorkspaceLayout();
    }

    // ── Pointer Drag Resizing (Pointer Capture + Iframe Isolation) ───────────
    var activePointerId = null;

    divider.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || state.isMaximized || isMobileViewport()) return;
      e.preventDefault();
      activePointerId = e.pointerId;
      state.isDragging = true;
      workspace.classList.add('dragging');
      dragShield.classList.add('active');
      try {
        divider.setPointerCapture(e.pointerId);
      } catch (_) {}
    });

    divider.addEventListener('pointermove', function (e) {
      if (!state.isDragging || e.pointerId !== activePointerId) return;
      e.preventDefault();
      var nextPx = window.innerWidth - e.clientX;
      setPanelWidthPx(nextPx);
    });

    function endDrag(e) {
      if (!state.isDragging) return;
      if (e && activePointerId !== null && e.pointerId !== activePointerId) return;
      state.isDragging = false;
      workspace.classList.remove('dragging');
      dragShield.classList.remove('active');
      if (activePointerId !== null) {
        try {
          divider.releasePointerCapture(activePointerId);
        } catch (_) {}
        activePointerId = null;
      }
      syncWorkspaceLayout();
    }

    divider.addEventListener('pointerup', endDrag);
    divider.addEventListener('pointercancel', endDrag);
    divider.addEventListener('lostpointercapture', function () {
      if (state.isDragging) {
        state.isDragging = false;
        activePointerId = null;
        workspace.classList.remove('dragging');
        dragShield.classList.remove('active');
        syncWorkspaceLayout();
      }
    });

    // Accessible Keyboard Resizing on Divider
    divider.addEventListener('keydown', function (e) {
      if (!state.isOpen || state.isMaximized || isMobileViewport()) return;
      var step = e.shiftKey ? 48 : 20;
      var currentPx = getActivePanelPx();
      var bounds = getWidthBounds();

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setPanelWidthPx(currentPx + step);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setPanelWidthPx(currentPx - step);
      } else if (e.key === 'Home') {
        e.preventDefault();
        setPanelWidthPx(bounds.max);
      } else if (e.key === 'End') {
        e.preventDefault();
        setPanelWidthPx(bounds.min);
      }
    });

    // ── Window Controls ──────────────────────────────────────────────────────
    launcherBtn.addEventListener('click', openWorkspace);
    minimizeBtn.addEventListener('click', closeWorkspace);
    closeBtn.addEventListener('click', closeWorkspace);

    maximizeBtn.addEventListener('click', function () {
      if (!state.isOpen || isMobileViewport()) return;
      state.isMaximized = true;
      syncWorkspaceLayout();
    });

    restoreBtn.addEventListener('click', function () {
      if (!state.isOpen || isMobileViewport()) return;
      state.isMaximized = false;
      syncWorkspaceLayout();
    });

    // ── Origin- & Source-Validated postMessage Bridge ────────────────────────
    window.addEventListener('message', function (event) {
      if (!iframeEl || !iframeEl.contentWindow) return;
      if (event.source !== iframeEl.contentWindow) return;
      if (event.origin !== serverOrigin) return;

      var payload = event.data;
      if (!payload || typeof payload !== 'object') return;

      if (payload.type === 'voiceflags:state') {
        state.voiceState = {
          connected: Boolean(payload.connected),
          connecting: Boolean(payload.connecting),
          micEnabled: Boolean(payload.micEnabled),
          room: payload.room || null,
        };
        updateStatusPill();
      }
    });

    window.addEventListener('resize', function () {
      if (state.isOpen) {
        syncWorkspaceLayout();
      }
    });

    window.addEventListener('pagehide', function () {
      if (state.isOpen) {
        closeWorkspace();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
})();
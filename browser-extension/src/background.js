/**
 * CursorTelemetry - Background Service Worker (MV3)
 *
 * Receives finished sessions from content scripts, keeps them in
 * chrome.storage.local (the source of truth - a service worker can be killed
 * at any moment, so nothing important lives only in memory), and uploads
 * consented sessions in batches.
 *
 * @version 0.3.0
 */

const CONFIG = {
  serverUrl: 'http://localhost:3000/api/v1/trajectories',
  batchSize: 10,
  maxRetries: 3,
  maxStoredSessions: 50,
  uploadAlarm: 'upload-trajectories',
  circuitBreaker: { failureThreshold: 5, resetTimeout: 30000 }
};

const DEFAULT_SETTINGS = {
  sampleRate: 50,
  epsilon: 3.0,
  maxSessionDuration: 600000,
  includeDOMContext: true,
  serverUrl: null
};

// Circuit breaker state is kept in storage.session-like memory only; losing it
// on worker restart just means one extra probing request.
const circuitBreaker = { state: 'CLOSED', failures: 0, nextAttempt: 0 };
let uploading = false;

// ---------------------------------------------------------------- settings --

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

async function getStats() {
  const { stats } = await chrome.storage.local.get('stats');
  return stats || { totalSessions: 0, totalSamples: 0, totalDuration: 0, totalUploaded: 0, lastUpdated: Date.now() };
}

async function hasConsent() {
  const { telecursor_consent } = await chrome.storage.local.get('telecursor_consent');
  return telecursor_consent === 'granted';
}

// ---------------------------------------------------------------- lifecycle --

function ensureAlarm() {
  chrome.alarms.create(CONFIG.uploadAlarm, { periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CONFIG.uploadAlarm) {
    cleanupOldSessions().then(processUploadQueue).catch((e) => console.error('[CursorTelemetry] alarm job failed', e));
  }
});

// ---------------------------------------------------------------- messages --

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender).then(sendResponse).catch((err) => {
    console.error('[CursorTelemetry] message failed:', message && message.type, err);
    sendResponse({ error: String(err && err.message || err) });
  });
  return true; // async response
});

async function handleMessage(message, sender) {
  switch (message.type) {
    case 'START_TRACKING': {
      // From the popup there is no sender.tab, so the popup passes tabId.
      const tabId = message.tabId ?? sender.tab?.id;
      if (tabId == null) return { success: false, error: 'No target tab' };
      const settings = await getSettings();
      let result;
      try {
        result = await chrome.tabs.sendMessage(tabId, { type: 'INIT_TRACKING', settings });
      } catch (e) {
        return { success: false, error: 'This page cannot be tracked (reload it, or it is a restricted page)' };
      }
      if (result && result.started) await chrome.storage.local.set({ trackingTabId: tabId });
      return { success: !!(result && result.started), ...result };
    }

    case 'STOP_TRACKING': {
      const { trackingTabId } = await chrome.storage.local.get('trackingTabId');
      if (trackingTabId != null) {
        try { await chrome.tabs.sendMessage(trackingTabId, { type: 'STOP_TRACKING_TAB' }); } catch (_) { /* tab gone */ }
      }
      await chrome.storage.local.remove('trackingTabId');
      return { success: true };
    }

    case 'GET_STATUS': {
      const { trackingTabId } = await chrome.storage.local.get('trackingTabId');
      return { isTracking: trackingTabId != null, settings: await getSettings(), consent: await hasConsent() };
    }

    case 'UPDATE_SETTINGS': {
      const merged = { ...(await getSettings()), ...message.settings };
      await chrome.storage.local.set({ settings: merged });
      return { success: true };
    }

    case 'GET_STATS':
      return getStats();

    case 'SESSION_DATA':
      await handleSessionData(message.data);
      await chrome.storage.local.remove('trackingTabId');
      return { received: true };

    default:
      return { error: 'Unknown message type' };
  }
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const { trackingTabId } = await chrome.storage.local.get('trackingTabId');
  if (trackingTabId === tabId) await chrome.storage.local.remove('trackingTabId');
});

// ------------------------------------------------------------ session data --

function validateTrajectory(data) {
  return !!(data && data.trajectory_id && Array.isArray(data.samples) && data.samples.length >= 10 &&
            data.session_context && data.anonymization);
}

async function handleSessionData(data) {
  if (!validateTrajectory(data)) {
    console.warn('[CursorTelemetry] Dropped invalid trajectory');
    return;
  }

  // Never keep or upload anything without current consent.
  if (!(await hasConsent())) return;

  await chrome.storage.local.set({
    [`session_${data.trajectory_id}`]: { data, retries: 0, queuedAt: Date.now() }
  });

  const stats = await getStats();
  stats.totalSessions += 1;
  stats.totalSamples += data.samples.length;
  stats.totalDuration += data.samples[data.samples.length - 1]?.t || 0;
  stats.lastUpdated = Date.now();
  await chrome.storage.local.set({ stats });

  const pending = (await listQueued()).length;
  if (pending >= CONFIG.batchSize) await processUploadQueue();
}

async function listQueued() {
  const all = await chrome.storage.local.get(null);
  return Object.entries(all)
    .filter(([k]) => k.startsWith('session_'))
    .map(([key, v]) => ({ key, ...v }))
    .sort((a, b) => a.queuedAt - b.queuedAt);
}

async function cleanupOldSessions() {
  const queued = await listQueued(); // oldest first
  const excess = queued.length - CONFIG.maxStoredSessions;
  if (excess > 0) {
    await chrome.storage.local.remove(queued.slice(0, excess).map((q) => q.key));
  }
}

// ------------------------------------------------------------------ upload --

async function processUploadQueue() {
  if (uploading) return;
  uploading = true;
  try {
    if (!(await hasConsent())) return;

    const settings = await getSettings();
    const serverUrl = settings.serverUrl || CONFIG.serverUrl;
    const batch = (await listQueued()).slice(0, CONFIG.batchSize);
    if (batch.length === 0) return;

    let ok = false;
    try {
      const response = await uploadBatch(batch.map((b) => b.data), serverUrl);
      ok = response.ok;
      // 4xx means the server will never accept this data: drop rather than retry forever
      if (!ok && response.status >= 400 && response.status < 500) {
        await chrome.storage.local.remove(batch.map((b) => b.key));
        return;
      }
    } catch (err) {
      console.warn('[CursorTelemetry] Upload error:', err.message);
    }

    if (ok) {
      await chrome.storage.local.remove(batch.map((b) => b.key));
      const stats = await getStats();
      stats.totalUploaded = (stats.totalUploaded || 0) + batch.length;
      await chrome.storage.local.set({ stats });
    } else {
      const updates = {};
      const drop = [];
      for (const item of batch) {
        if (item.retries + 1 >= CONFIG.maxRetries) drop.push(item.key);
        else updates[item.key] = { data: item.data, retries: item.retries + 1, queuedAt: item.queuedAt };
      }
      if (Object.keys(updates).length) await chrome.storage.local.set(updates);
      if (drop.length) await chrome.storage.local.remove(drop);
    }
  } finally {
    uploading = false;
  }
}

async function uploadBatch(trajectories, serverUrl) {
  const now = Date.now();
  if (circuitBreaker.state === 'OPEN') {
    if (now < circuitBreaker.nextAttempt) throw new Error('circuit breaker open');
    circuitBreaker.state = 'HALF_OPEN';
  }
  try {
    const response = await fetch(serverUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telemetry-Consent': 'true',
        'X-Client-Version': chrome.runtime.getManifest().version
      },
      body: JSON.stringify({ trajectories })
    });
    circuitBreaker.state = 'CLOSED';
    circuitBreaker.failures = 0;
    return response;
  } catch (error) {
    circuitBreaker.failures += 1;
    if (circuitBreaker.failures >= CONFIG.circuitBreaker.failureThreshold) {
      circuitBreaker.state = 'OPEN';
      circuitBreaker.nextAttempt = now + CONFIG.circuitBreaker.resetTimeout;
    }
    throw error;
  }
}

// Exported for unit tests (no-op inside the browser worker)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { validateTrajectory };
}

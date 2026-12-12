// Unit tests for the browser extension's pure logic. Run: node --test tests/extension.test.js
const test = require('node:test');
const assert = require('node:assert');

// Minimal chrome.* stub so the service worker module can be loaded outside a browser.
const noopEvent = { addListener() {} };
global.window = { addEventListener() {} };
global.chrome = {
  runtime: { onInstalled: noopEvent, onStartup: noopEvent, onMessage: noopEvent },
  alarms: { onAlarm: noopEvent, create() {} },
  tabs: { onRemoved: noopEvent }
};

const {
  CircularVelocityBuffer, LocalPrivacyFilter, categorizeElement, CursorGlow
} = require('../browser-extension/src/content.js');
const { validateTrajectory } = require('../browser-extension/src/background.js');

test('categorizeElement maps tags and roles to coarse categories', () => {
  assert.strictEqual(categorizeElement('button', ''), 'button');
  assert.strictEqual(categorizeElement('div', 'button'), 'button');
  assert.strictEqual(categorizeElement('a', null), 'link');
  assert.strictEqual(categorizeElement('input', ''), 'input');
  assert.strictEqual(categorizeElement('marquee', ''), 'other');
});

test('generalizeContext drops selector, text and ids', () => {
  const f = new LocalPrivacyFilter(3.0);
  const out = f.generalizeContext({
    selector: 'div#user-12345 > a.secret-class', tag: 'a', role: 'link',
    text_content: 'jane.doe@example.com', bounding_box: { x: 1, y: 2, w: 3, h: 4 },
    visual_features: { font_size: '16px', font_weight: '400', is_in_viewport: true, color: 'rgb(1,2,3)' }
  });
  const json = JSON.stringify(out);
  assert.ok(!json.includes('user-12345'));
  assert.ok(!json.includes('jane.doe'));
  assert.ok(!json.includes('rgb(1,2,3)'));
  assert.strictEqual(out.semantic_category, 'link');
});

test('generalizeContext returns null for failed snapshots', () => {
  assert.strictEqual(new LocalPrivacyFilter().generalizeContext({ error: 'snapshot_failed' }), null);
  assert.strictEqual(new LocalPrivacyFilter().generalizeContext(null), null);
});

test('Laplace noise is zero-mean with the expected scale', () => {
  const f = new LocalPrivacyFilter(3.0); // scale = sensitivity / epsilon
  const n = 20000;
  let sum = 0, absSum = 0;
  for (let i = 0; i < n; i++) { const v = f.laplaceNoise(); sum += v; absSum += Math.abs(v); }
  const scale = f.sensitivity / f.epsilon;
  assert.ok(Math.abs(sum / n) < scale * 0.1, 'mean should be ~0');
  assert.ok(Math.abs(absSum / n - scale) < scale * 0.1, 'E|X| should equal the Laplace scale');
});

test('CircularVelocityBuffer averages the last N samples', () => {
  const b = new CircularVelocityBuffer(3);
  [1, 2, 3, 4].forEach((v, i) => b.push(v, -v, i * 10));
  const s = b.getSmoothed();
  assert.strictEqual(s.vx, (2 + 3 + 4) / 3);
});

test('validateTrajectory rejects short or malformed sessions', () => {
  const good = {
    trajectory_id: 'x', session_context: {}, anonymization: {},
    samples: Array.from({ length: 10 }, (_, i) => ({ t: i, x: 0, y: 0 }))
  };
  assert.strictEqual(validateTrajectory(good), true);
  assert.strictEqual(validateTrajectory({ ...good, samples: good.samples.slice(0, 5) }), false);
  assert.strictEqual(validateTrajectory(null), false);
});

// ---- release pipeline: what actually leaves the page ----------------------------------
const { CursorTracker, ConsentManager, deriveKinematics } = require('../browser-extension/src/content.js');

function trackerWithPath(n = 400) {
  global.window = { addEventListener() {}, location: { hostname: 'example.com', pathname: '/p' },
    innerWidth: 1280, innerHeight: 720 };
  global.navigator = { userAgent: 'test', maxTouchPoints: 0 };
  const t = new CursorTracker({ sampleRate: 1000 });
  t.consentManager = Object.assign(new ConsentManager(), { granted: true });
  t.isTracking = true; t.sessionStart = Date.now() - 10000;
  t.samples = Array.from({ length: n }, (_, i) => ({
    t: i * 20, x: 100 + i * 2, y: 300 + 80 * Math.sin(i / 20), pressure: 1, button_state: 0 }));
  return t;
}

test('released velocity/acceleration are derived from the released (noisy) positions only', () => {
  const t = trackerWithPath();
  const { samples } = t.release();
  for (let i = 2; i < samples.length; i++) {
    const dt = (samples[i].t - samples[i - 1].t) / 1000;
    const expected = Math.max(-5000, Math.min(5000, (samples[i].x - samples[i - 1].x) / dt));
    assert.ok(Math.abs(samples[i].vx - expected) < 0.02, 'vx must be the finite difference of released x');
  }
});

test('integrating released velocity cannot recover the raw path better than the noise allows', () => {
  const t = trackerWithPath();
  const raw = t.samples.map((s) => ({ ...s }));
  const { samples } = t.release();
  // Reconstruct a path by integrating released vx from the raw starting point (best case for an attacker).
  let x = raw[0].x; let err = 0;
  for (let i = 1; i < samples.length; i++) {
    x += samples[i].vx * ((samples[i].t - samples[i - 1].t) / 1000);
    err += Math.abs(x - raw[i].x);
  }
  const meanErr = err / (samples.length - 1);
  // The integral telescopes to the *noisy* position, so error ~ noise scale, never ~0.
  assert.ok(meanErr > 0.2, `reconstruction error ${meanErr} suggests raw kinematics leaked`);
});

test('release does not mutate raw samples and never emits raw coordinates', () => {
  const t = trackerWithPath();
  const rawXs = new Set(t.samples.map((s) => s.x));
  const { samples } = t.release();
  assert.strictEqual(t.samples[5].x, 100 + 10);
  const exact = samples.filter((s) => rawXs.has(s.x)).length;
  // A noised value rounded to 0.01px lands exactly on a raw integer with probability ~0.75%
  // (expected ~3 of 400). A 5% ceiling is ~10 sigma away, so this is not flaky, yet still
  // fails loudly if raw coordinates were released un-noised (that would be ~100%).
  assert.ok(exact < samples.length * 0.05, `${exact} of ${samples.length} released x equal a raw x`);
});

test('payload labels the guarantee honestly', () => {
  const t = trackerWithPath(50);
  const a = t.buildSessionData(10000).anonymization;
  assert.strictEqual(a.local_dp_applied, false);
  assert.strictEqual(a.guarantee, 'per_coordinate_only');
  assert.ok(a.epsilon_session_bound >= a.epsilon_per_sample * 2 * 50);
});

test('bounding boxes are coarsened to a 50px grid', () => {
  const g = new LocalPrivacyFilter().generalizeContext({
    tag: 'a', role: 'link', bounding_box: { x: 123, y: 77, w: 61, h: 19 },
    visual_features: { font_size: '16px', font_weight: '400', is_in_viewport: true } });
  assert.deepStrictEqual(g.bounding_box, { x: 100, y: 100, w: 50, h: 0 });
});

test('deriveKinematics clamps to a human velocity limit', () => {
  const s = [{ t: 0, x: 0, y: 0 }, { t: 1, x: 1e6, y: 0 }, { t: 2, x: 2e6, y: 0 }];
  deriveKinematics(s, 5000);
  assert.strictEqual(s[1].vx, 5000);
});

test('CursorGlow mounts a closed, inert indicator and removes it cleanly', () => {
  const listeners = {}; let appended = null; let attachMode = null; let removed = false;
  const root = { innerHTML: '', querySelector: () => ({ textContent: '', style: {}, classList: { toggle() {}, add() {} } }) };
  const host = { setAttribute() {}, attachShadow: (o) => { attachMode = o.mode; return root; }, remove() { removed = true; } };
  global.document = {
    createElement: () => host,
    documentElement: { appendChild: (n) => { appended = n; } },
    addEventListener: (t, fn) => { listeners[t] = fn; },
    removeEventListener: (t) => { delete listeners[t]; }
  };
  const g = new CursorGlow();
  g.mount();
  assert.strictEqual(attachMode, 'closed');            // page scripts cannot reach inside
  assert.strictEqual(appended, host);
  assert.ok(root.innerHTML.includes('pointer-events: none'));
  assert.ok(root.innerHTML.includes('prefers-reduced-motion'));
  assert.ok(listeners.mousemove);
  g.unmount();
  assert.ok(removed && !listeners.mousemove);
  delete global.document;
});

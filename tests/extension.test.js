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
  CircularVelocityBuffer, LocalPrivacyFilter, categorizeElement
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

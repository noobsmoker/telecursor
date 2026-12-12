// End-to-end smoke test: drives the real CursorTracker with synthetic events,
// then POSTs the session exactly as the extension's background worker does.
// Usage: node scripts/e2e_smoke.js [http://localhost:3000]
global.window = { addEventListener() {}, location: { hostname: 'example.com', pathname: '/a/b' },
  innerWidth: 1280, innerHeight: 720, getComputedStyle: () => ({ color: '', backgroundColor: '', fontSize: '16px', fontWeight: '400' }) };
global.document = {};
global.navigator = { userAgent: 'smoke', maxTouchPoints: 0 };
global.chrome = {};
const { CursorTracker, ConsentManager } = require('../browser-extension/src/content.js');

const base = process.argv[2] || 'http://localhost:3000';
const t = new CursorTracker({ sampleRate: 1000 });
const consent = new ConsentManager(); consent.granted = true;
t.consentManager = consent;
t.isTracking = true; t.sessionStart = Date.now() - 6000;

for (let i = 0; i < 60; i++) {
  t.lastSampleWall = 0;
  t.onMouseMove({ clientX: 100 + i * 5, clientY: 200 + Math.sin(i / 5) * 20, buttons: 0 });
}
const el = { tagName: 'BUTTON', id: 'secret-id', className: 'pii-class', textContent: 'jane@example.com',
  getAttribute: () => null, parentElement: null,
  getBoundingClientRect: () => ({ x: 10, y: 20, width: 80, height: 30, top: 20, left: 10, bottom: 50, right: 90 }) };
t.recordInteraction('click', { target: el, clientX: 120, clientY: 210 });
t.isTracking = false;
const session = t.buildSessionData(6000);

const leaked = JSON.stringify(session).match(/secret-id|pii-class|jane@/);
if (leaked) { console.error('FAIL: identifying data in payload:', leaked[0]); process.exit(1); }

(async () => {
  const r = await fetch(`${base}/api/v1/trajectories`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telemetry-Consent': 'true' },
    body: JSON.stringify({ trajectories: [session] }) });
  const body = await r.text();
  console.log(r.status, body);
  if (!r.ok || !/"success":true|successCount|"inserted"/.test(body) && /error/.test(body)) process.exit(1);
})();

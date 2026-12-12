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

const adminToken = process.env.TELECURSOR_ADMIN_TOKEN;
const fail = (m) => { console.error('FAIL:', m); process.exit(1); };

(async () => {
  const r = await fetch(`${base}/api/v1/trajectories`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telemetry-Consent': 'true' },
    body: JSON.stringify({ trajectories: [session] }) });
  const body = await r.json();
  console.log('ingest', r.status, JSON.stringify(body));
  if (r.status !== 201 || !body.success) fail('batch ingest rejected');
  const id = body.results[0].trajectory_id;

  // Access control: stored data must not be readable or deletable anonymously.
  for (const [method, path] of [['GET', `/${id}`], ['GET', ''], ['DELETE', `/${id}`]]) {
    const u = await fetch(`${base}/api/v1/trajectories${path}`, { method });
    if (![401, 503].includes(u.status)) fail(`anonymous ${method} ${path || '/'} returned ${u.status}`);
  }
  console.log('anonymous read/delete correctly refused');

  if (adminToken) {
    const auth = { Authorization: `Bearer ${adminToken}` };
    const g = await fetch(`${base}/api/v1/trajectories/${id}`, { headers: auth });
    const doc = await g.json();
    if (g.status !== 200 || doc.samples.length < 50) fail(`admin GET returned ${g.status}, samples=${doc.samples && doc.samples.length}`);
    // Raw x was 100 + 5*i; stored x must be noised (mean |dev| well above 0) but still useful (below ~10px).
    const dev = doc.samples.reduce((acc, smp, i) => acc + Math.abs(smp.x - (100 + 5 * i)), 0) / doc.samples.length;
    if (dev < 0.2 || dev > 10) fail(`stored x deviates ${dev.toFixed(2)}px from raw; expected noise of roughly 0.3-3px`);
    const bad = await fetch(`${base}/api/v1/trajectories/${id}`, { headers: { Authorization: 'Bearer wrong-token-wrong-token' } });
    if (bad.status !== 401) fail('wrong token accepted');
    const d = await fetch(`${base}/api/v1/trajectories/${id}`, { method: 'DELETE', headers: auth });
    if (d.status !== 200) fail(`admin DELETE returned ${d.status}`);
    const gone = await fetch(`${base}/api/v1/trajectories/${id}`, { headers: auth });
    if (gone.status !== 404) fail('deleted trajectory still readable');
    console.log('admin read, wrong-token rejection, hard delete verified');
  } else {
    console.log('(set TELECURSOR_ADMIN_TOKEN to also verify admin read/delete)');
  }
})().catch((e) => fail(e.message));

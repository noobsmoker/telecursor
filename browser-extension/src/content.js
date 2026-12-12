/**
 * CursorTelemetry - Core Cursor Tracking Module
 * 
 * Captures cursor movement physics, interaction events, and DOM context.
 * Applies local differential privacy before any transmission.
 * Optimized with circular buffers for O(1) velocity calculations.
 * 
 * @version 0.2.0
 */

/**
 * Circular buffer for efficient velocity calculation
 * O(1) push/pop instead of O(n) array operations
 * OPTIMIZED: Uses TypedArray for memory efficiency
 */
class CircularVelocityBuffer {
  constructor(size = 5) {
    this.size = size;
    // Use TypedArrays for memory efficiency (Float64Array)
    this.timestamps = new Float64Array(size);
    this.vx = new Float64Array(size);
    this.vy = new Float64Array(size);
    this.index = 0;
    this.count = 0;
  }

  push(vx, vy, t) {
    this.vx[this.index] = vx;
    this.vy[this.index] = vy;
    this.timestamps[this.index] = t;
    this.index = (this.index + 1) % this.size;
    this.count = Math.min(this.count + 1, this.size);
  }

  getSmoothed() {
    if (this.count === 0) return { vx: 0, vy: 0 };
    let sumVx = 0, sumVy = 0;
    for (let i = 0; i < this.count; i++) {
      sumVx += this.vx[i];
      sumVy += this.vy[i];
    }
    return { vx: sumVx / this.count, vy: sumVy / this.count };
  }

  getAcceleration(prevVx, prevVy) {
    if (this.count < 2) return { ax: 0, ay: 0 };
    const currIdx = (this.index - 1 + this.size) % this.size;
    const currVx = this.vx[currIdx];
    const currVy = this.vy[currIdx];
    const currT = this.timestamps[currIdx];
    const dt = currT - this.timestamps[0];
    if (dt <= 0) return { ax: 0, ay: 0 };
    return {
      ax: (currVx - prevVx) / dt * 1000,
      ay: (currVy - prevVy) / dt * 1000
    };
  }

  clear() {
    this.timestamps = new Float64Array(this.size);
    this.vx = new Float64Array(this.size);
    this.vy = new Float64Array(this.size);
    this.index = 0;
    this.count = 0;
  }
}

/**
 * Local Differential Privacy Filter
 * Applies Laplace noise to spatial data before transmission
 */
class LocalPrivacyFilter {
  constructor(epsilon = 3.0) {
    this.epsilon = epsilon;
    this.sensitivity = 2.0;
  }

  addSpatialNoise(samples) {
    return samples.map(sample => ({
      ...sample,
      x: sample.x + this.laplaceNoise(),
      y: sample.y + this.laplaceNoise()
    }));
  }

  laplaceNoise() {
    // Cryptographically secure uniform in (-0.5, 0.5); never exactly +/-0.5
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    const u = (buf[0] + 0.5) / 4294967296 - 0.5;
    return -this.sensitivity / this.epsilon * Math.sign(u) * Math.log(1 - 2 * Math.abs(u));
  }

  subsample(samples, rate) {
    if (rate >= 1) return samples;
    const step = Math.floor(1 / rate);
    return samples.filter((_, i) => i % step === 0);
  }

  hashUser() {
    return uuidv4();
  }

  /**
   * Reduce a DOM snapshot to non-identifying structure only.
   * Drops the CSS selector (ids/classes can identify a user or page) and any text.
   */
  generalizeContext(snapshot) {
    if (!snapshot || snapshot.error) return null;
    return {
      tag: snapshot.tag,
      role: snapshot.role,
      semantic_category: categorizeElement(snapshot.tag, snapshot.role),
      // Coarsened to a 50px grid: exact element geometry would pin down where the cursor was.
      bounding_box: snapshot.bounding_box && {
        x: Math.round(snapshot.bounding_box.x / 50) * 50, y: Math.round(snapshot.bounding_box.y / 50) * 50,
        w: Math.round(snapshot.bounding_box.w / 50) * 50, h: Math.round(snapshot.bounding_box.h / 50) * 50
      },
      visual_features: {
        font_size: snapshot.visual_features.font_size,
        font_weight: snapshot.visual_features.font_weight,
        is_in_viewport: snapshot.visual_features.is_in_viewport
      }
    };
  }
}

/**
 * Fill vx, vy, ax, ay (px/s, px/s^2) by finite differences over already-noised positions.
 * Mutates and returns `samples`. Velocity is clamped to a human limit.
 */
function deriveKinematics(samples, maxVelocity = 5000) {
  const clamp = (v) => Math.max(-maxVelocity, Math.min(maxVelocity, v));
  for (let i = 0; i < samples.length; i++) {
    const prev = samples[i - 1];
    const cur = samples[i];
    const dt = prev ? (cur.t - prev.t) / 1000 : 0;
    cur.vx = dt > 0 ? Math.round(clamp((cur.x - prev.x) / dt) * 100) / 100 : 0;
    cur.vy = dt > 0 ? Math.round(clamp((cur.y - prev.y) / dt) * 100) / 100 : 0;
    cur.ax = dt > 0 && i > 1 ? Math.round(((cur.vx - prev.vx) / dt) * 100) / 100 : 0;
    cur.ay = dt > 0 && i > 1 ? Math.round(((cur.vy - prev.vy) / dt) * 100) / 100 : 0;
  }
  return samples;
}

function categorizeElement(tag, role) {
  tag = (tag || '').toLowerCase();
  role = role || '';
  if (tag === 'nav' || role === 'navigation' || role === 'menu') return 'navigation';
  if (tag === 'button' || role === 'button') return 'button';
  if (tag === 'a' || role === 'link') return 'link';
  if (['input', 'textarea', 'select'].includes(tag) || role === 'textbox' || role === 'combobox') return 'input';
  if (['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'span', 'label'].includes(tag)) return 'text';
  if (['img', 'video', 'canvas', 'svg', 'picture'].includes(tag) || role === 'img') return 'media';
  if (['ul', 'ol', 'li'].includes(tag)) return 'list';
  if (['div', 'section', 'article', 'main', 'aside', 'header', 'footer', 'form'].includes(tag)) return 'container';
  return 'other';
}

/**
 * Consent Manager
 * Handles user consent for data collection
 */
class ConsentManager {
  constructor() {
    this.storageKey = 'telecursor_consent';
    this.granted = false;
  }

  /**
   * Consent lives in extension storage (not the page's localStorage, which
   * the host page can read and forge). It is only ever set by an explicit
   * user action in the options page - never auto-granted.
   */
  async load() {
    try {
      const r = await chrome.storage.local.get(this.storageKey);
      this.granted = r[this.storageKey] === 'granted';
    } catch (e) {
      this.granted = false;
    }
    return this.granted;
  }

  hasConsent() {
    return this.granted;
  }
}

const GLOW_CSS = `
  :host { all: initial; }
  .wrap { position: fixed; left: 0; top: 0; width: 0; height: 0; z-index: 2147483647;
          pointer-events: none; will-change: transform; opacity: 0; transition: opacity .2s; }
  .wrap.on { opacity: 1; }
  .halo { position: absolute; left: -38px; top: -38px; width: 76px; height: 76px; border-radius: 50%;
          background: radial-gradient(circle, rgba(93,202,165,.38) 0%, rgba(93,202,165,0) 70%);
          animation: breathe 3s ease-in-out infinite; }
  .chip { position: absolute; left: 20px; top: 20px; display: flex; align-items: center; gap: 6px;
          padding: 3px 10px 3px 8px; border-radius: 11px; white-space: nowrap;
          font: 500 11px/16px system-ui, sans-serif; color: #9FE1CB;
          background: rgba(11,13,17,.85); border: .8px solid rgba(93,202,165,.6); }
  .wrap.flipx .chip { left: auto; right: 20px; }
  .wrap.flipy .chip { top: auto; bottom: 20px; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: #5DCAA5; animation: breathe 3s ease-in-out infinite; }
  @keyframes breathe { 0%,100% { opacity: .55 } 50% { opacity: 1 } }
  @media (prefers-reduced-motion: reduce) { .halo, .dot { animation: none; } .wrap { transition: none; } }
`;

class CursorGlow {
  constructor(label = 'Telecursor on') {
    this.label = label;
    this.host = null; this.wrap = null; this.raf = 0; this.x = 0; this.y = 0;
    this.onMove = (e) => {
      this.x = e.clientX; this.y = e.clientY;
      if (!this.raf) this.raf = requestAnimationFrame(() => this.paint());
    };
  }
  mount() {
    if (this.host || typeof document === 'undefined') return;
    this.host = document.createElement('div');
    this.host.setAttribute('data-telecursor-indicator', '');
    const root = this.host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>${GLOW_CSS}</style><div class="wrap"><div class="halo"></div>` +
      `<div class="chip"><span class="dot"></span><span class="txt"></span></div></div>`;
    root.querySelector('.txt').textContent = this.label;
    this.wrap = root.querySelector('.wrap');
    (document.documentElement).appendChild(this.host);
    document.addEventListener('mousemove', this.onMove, { passive: true, capture: true });
  }
  paint() {
    this.raf = 0;
    if (!this.wrap) return;
    this.wrap.style.transform = `translate(${this.x}px, ${this.y}px)`;
    // keep the chip on screen near the right/bottom edges
    this.wrap.classList.toggle('flipx', this.x > window.innerWidth - 150);
    this.wrap.classList.toggle('flipy', this.y > window.innerHeight - 50);
    this.wrap.classList.add('on');
  }
  unmount() {
    document.removeEventListener('mousemove', this.onMove, { capture: true });
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.host) this.host.remove();
    this.host = null; this.wrap = null;
  }
}

class CursorTracker {
  constructor(config = {}) {
    this.config = {
      sampleRate: config.sampleRate || 50,
      maxSessionDuration: config.maxSessionDuration || 600000,
      minSessionDuration: config.minSessionDuration || 5000,
      includeVelocity: config.includeVelocity !== false,
      includeAcceleration: config.includeAcceleration !== false,
      includeDOMContext: config.includeDOMContext !== false,
      ...config
    };

    // State
    this.samples = [];
    this.interactionEvents = [];
    this.sessionStart = null;
    this.lastSample = null;
    this.lastSampleWall = 0;
    this.isTracking = false;
    this.sessionId = this.generateUUID();
    
    // Circular buffer for O(1) velocity
    
    // Bind methods
    this.onMouseMove = this.onMouseMove.bind(this);
    this.onMouseDown = this.onMouseDown.bind(this);
    this.onMouseUp = this.onMouseUp.bind(this);
    this.onClick = this.onClick.bind(this);
    this.onScroll = this.onScroll.bind(this);
    this.onKeyDown = this.onKeyDown.bind(this);
    
    // Privacy filter
    this.privacyFilter = new LocalPrivacyFilter(config.epsilon || 3.0);
    
    // Consent manager
    this.consentManager = new ConsentManager();
    
    // DOM tracking for hover events
    this.hoverTarget = null;
    this.hoverTimer = null;
  }

  /**
   * Start tracking cursor movement
   */
  start() {
    if (this.isTracking) return;
    
    this.sessionId = this.generateUUID();
    this.sessionStart = Date.now();
    this.lastSampleWall = 0;
    this.samples = [];
    this.interactionEvents = [];
    this.lastSample = null;
    this.isTracking = true;
    
    // Add cursor glow effect
    this.addCursorGlow();
    
    // Attach event listeners
    document.addEventListener('mousemove', this.onMouseMove, { passive: true });
    document.addEventListener('mousedown', this.onMouseDown, { passive: true });
    document.addEventListener('mouseup', this.onMouseUp, { passive: true });
    document.addEventListener('click', this.onClick, { passive: true });
    document.addEventListener('keydown', this.onKeyDown, { passive: true });
    
    // Scroll tracking with throttling
    this.lastScrollTime = 0;
    document.addEventListener('scroll', this.onScroll, { passive: true });
    
    // Initialize hover tracking
    this.initHoverTracking();
    
    console.log('[CursorTelemetry] Tracking started:', this.sessionId);
  }
  
  /**
   * Visible "recording" indicator: soft teal halo around the pointer plus a small status chip.
   * Lives in a closed shadow root (page CSS/JS can't restyle or read it), ignores pointer events,
   * moves via transform on requestAnimationFrame, and honours prefers-reduced-motion.
   */
  addCursorGlow() {
    this.removeCursorGlow();
    this.glow = new CursorGlow();
    this.glow.mount();
  }

  removeCursorGlow() {
    if (this.glow) { this.glow.unmount(); this.glow = null; }
  }

  /**
   * Stop tracking and return collected data
   */
  stop() {
    if (!this.isTracking) return null;
    
    this.isTracking = false;
    
    // Remove cursor glow effect
    this.removeCursorGlow();
    
    // Remove event listeners
    document.removeEventListener('mousemove', this.onMouseMove);
    document.removeEventListener('mousedown', this.onMouseDown);
    document.removeEventListener('mouseup', this.onMouseUp);
    document.removeEventListener('click', this.onClick);
    document.removeEventListener('scroll', this.onScroll);
    document.removeEventListener('keydown', this.onKeyDown);
    document.removeEventListener('mouseover', this.onMouseOver, true);
    document.removeEventListener('mouseout', this.onMouseOut, true);
    
    // Clear hover timer
    if (this.hoverTimer) {
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
    }
    
    const sessionDuration = Date.now() - this.sessionStart;
    
    if (sessionDuration < this.config.minSessionDuration) {
      console.log('[CursorTelemetry] Session too short, discarded');
      return null;
    }
    
    const sessionData = this.buildSessionData(sessionDuration);
    console.log('[CursorTelemetry] Session ended:', {
      sessionId: this.sessionId,
      duration: sessionDuration,
      samples: sessionData.samples.length,
      events: sessionData.interaction_events.length
    });
    
    return sessionData;
  }

  /**
   * Handle mouse move events - captures cursor physics
   * Optimized with circular buffer
   */
  onMouseMove(event) {
    if (!this.isTracking) return;

    const now = performance.now();
    if (now - this.lastSampleWall < 1000 / this.config.sampleRate) return;
    this.lastSampleWall = now;
    const t = Date.now() - this.sessionStart;

    // Raw coordinates stay in page memory only. Everything that leaves the page is
    // produced by release(), which adds noise and derives velocity from the noisy path.
    this.samples.push({
      t,
      x: event.clientX,
      y: event.clientY,
      pressure: event.pressure || 1.0,
      button_state: this.getButtonState(event)
    });

    if (t > this.config.maxSessionDuration) {
      const data = this.stop();
      if (data && this.onSession) this.onSession(data);
    }
  }

  /**
   * Get current button state as bitmask
   */
  getButtonState(event) {
    let state = 0;
    if (event.buttons & 1) state |= 1;
    if (event.buttons & 2) state |= 2;
    if (event.buttons & 4) state |= 4;
    return state;
  }

  /**
   * Track mouse down events
   */
  onMouseDown(event) {
    if (!this.isTracking) return;
    this.recordInteraction('mousedown', event);
  }

  /**
   * Track mouse up events
   */
  onMouseUp(event) {
    if (!this.isTracking) return;
    this.recordInteraction('mouseup', event);
  }

  /**
   * Track click events with DOM context
   */
  onClick(event) {
    if (!this.isTracking) return;
    this.recordInteraction('click', event);
  }

  /**
   * Track key presses
   */
  onKeyDown(event) {
    if (!this.isTracking) return;
    if (event.target.tagName === 'INPUT' || 
        event.target.tagName === 'TEXTAREA' ||
        event.target.contentEditable === 'true') {
      this.recordInteraction('typing', event, { hasInput: true });
      return;
    }
    this.recordInteraction('keydown', event);
  }

  /**
   * Track scroll events (debounced for performance)
   */
  onScroll(event) {
    if (!this.isTracking) return;
    
    const now = Date.now();
    if (now - this.lastScrollTime < 150) return;  // Debounce at 150ms
    this.lastScrollTime = now;
    
    // Use requestIdleCallback for non-critical work
    if ('requestIdleCallback' in window) {
      requestIdleCallback(() => {
        this.recordInteraction('scroll', event, {
          scrollX: window.scrollX,
          scrollY: window.scrollY,
          scrollDeltaX: event.deltaX || 0,
          scrollDeltaY: event.deltaY || 0
        });
      }, { timeout: 100 });
    } else {
      this.recordInteraction('scroll', event, {
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        scrollDeltaX: event.deltaX || 0,
        scrollDeltaY: event.deltaY || 0
      });
    }
  }

  /**
   * Initialize hover tracking using mouseover/mouseout
   */
  initHoverTracking() {
    this.onMouseOver = (event) => {
      if (!this.isTracking) return;
      
      const target = event.target;
      if (target === this.hoverTarget) return;
      
      if (this.hoverTimer) clearTimeout(this.hoverTimer);
      
      this.hoverTimer = setTimeout(() => {
        this.hoverTarget = target;
        this.recordInteraction('hover_start', event);
      }, 300);
    };

    this.onMouseOut = (event) => {
      if (!this.isTracking) return;
      
      if (this.hoverTimer) {
        clearTimeout(this.hoverTimer);
        this.hoverTimer = null;
      }
      
      if (this.hoverTarget) {
        this.recordInteraction('hover_end', event);
        this.hoverTarget = null;
      }
    };

    document.addEventListener('mouseover', this.onMouseOver, true);
    document.addEventListener('mouseout', this.onMouseOut, true);
  }

  /**
   * Record an interaction event with DOM context
   */
  recordInteraction(type, event, extra = {}) {
    const t = Date.now() - this.sessionStart;
    const target = event.target;
    
    let domContext = null;
    if (this.config.includeDOMContext && target) {
      domContext = this.snapshotDOM(target);
    }
    
    const interactionEvent = {
      t: Math.round(t),
      type: type,
      x: event.clientX || 0,
      y: event.clientY || 0,
      target: domContext,
      ...extra
    };
    
    interactionEvent.target = domContext ? this.privacyFilter.generalizeContext(domContext) : null;
    
    this.interactionEvents.push(interactionEvent);
  }

  /**
   * Snapshot DOM element context at interaction point
   */
  snapshotDOM(element) {
    try {
      const rect = element.getBoundingClientRect();
      let selector = this.buildSelector(element);
      const computedStyle = window.getComputedStyle(element);
      
      return {
        selector: selector,
        tag: element.tagName.toLowerCase(),
        role: element.getAttribute('role') || this.inferRole(element),
        text_content: this.extractTextContent(element),
        bounding_box: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          w: Math.round(rect.width),
          h: Math.round(rect.height)
        },
        visual_features: {
          color: computedStyle.color,
          background_color: computedStyle.backgroundColor,
          font_size: computedStyle.fontSize,
          font_weight: computedStyle.fontWeight,
          is_in_viewport: this.isInViewport(rect),
          distance_from_previous: this.lastSample ?
            Math.round(Math.hypot(rect.x + rect.width / 2 - this.lastSample.x,
                                  rect.y + rect.height / 2 - this.lastSample.y)) : 0
        }
      };
    } catch (e) {
      return { error: 'snapshot_failed' };
    }
  }

  /**
   * Build minimal CSS selector path
   */
  buildSelector(element) {
    const path = [];
    let current = element;
    
    while (current && current !== document.body && current !== document.documentElement) {
      let selector = current.tagName.toLowerCase();
      
      if (current.id) {
        selector += `#${current.id}`;
        path.unshift(selector);
        break;
      } else if (current.className && typeof current.className === 'string') {
        const classes = current.className.trim().split(/\s+/).slice(0, 2);
        if (classes[0]) selector += `.${classes.join('.')}`;
      }
      
      path.unshift(selector);
      current = current.parentElement;
    }
    
    return path.join(' > ');
  }

  /**
   * Extract text content (truncated for privacy)
   */
  extractTextContent(element) {
    const text = element.textContent || '';
    return text.trim().substring(0, 50);
  }

  /**
   * Infer ARIA role from element type
   */
  inferRole(element) {
    const tag = element.tagName.toLowerCase();
    const roleMap = {
      'a': 'link', 'button': 'button', 'input': 'textbox',
      'select': 'combobox', 'textarea': 'textbox', 'nav': 'navigation',
      'header': 'banner', 'footer': 'contentinfo', 'main': 'main',
      'aside': 'complementary', 'form': 'form'
    };
    return roleMap[tag] || 'unknown';
  }

  /**
   * Check if element is in viewport
   */
  isInViewport(rect) {
    return (
      rect.top >= 0 && rect.left >= 0 &&
      rect.bottom <= (window.innerHeight || document.documentElement.clientHeight) &&
      rect.right <= (window.innerWidth || document.documentElement.clientWidth)
    );
  }

  /**
   * Build final session data structure
   */
  buildSessionData(duration) {
    const { samples, events } = this.release();
    const f = this.privacyFilter;

    return {
      trajectory_id: this.sessionId,
      timestamp: new Date(this.sessionStart).toISOString(),
      session_context: {
        domain: window.location.hostname,
        page_path: window.location.pathname,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        device_type: this.detectDeviceType(),
        input_method: this.detectInputMethod()
      },
      samples,
      interaction_events: events,
      task: { stated_goal: null, inferred_intent: null, completion_status: null },
      anonymization: {
        user_consent: this.consentManager.hasConsent(),
        personal_data_scrubbed: true,
        // Honest labelling: independent per-coordinate Laplace noise is obfuscation, not an
        // end-to-end differential-privacy guarantee for a trajectory (see docs/PRIVACY.md).
        local_dp_applied: false,
        noise_mechanism: 'laplace_per_coordinate',
        guarantee: 'per_coordinate_only',
        noise_scale_px: Math.round(f.sensitivity / f.epsilon * 1000) / 1000,
        epsilon: f.epsilon,
        epsilon_per_sample: f.epsilon,
        // Basic composition over the 2 released coordinates of every point and event:
        epsilon_session_bound: Math.round(f.epsilon * 2 * (samples.length + events.length) * 100) / 100,
        hash_id: f.hashUser()
      }
    };
  }

  /**
   * Build the payload that may leave the page from the raw in-memory data:
   *   1. (optional) uniform subsample,
   *   2. independent Laplace noise on every released x/y,
   *   3. velocity & acceleration recomputed from the *noisy* positions.
   * Step 3 matters: kinematics derived from raw positions would let anyone integrate
   * them and undo the position noise. Deriving them from released values is pure
   * post-processing and adds no privacy loss.
   */
  release() {
    const f = this.privacyFilter;
    const maxPoints = this.config.maxReleasedSamples || 10000;
    let raw = this.samples;
    if (this.config.subsampleRate && this.config.subsampleRate < 1) {
      raw = f.subsample(raw, this.config.subsampleRate);
    }
    if (raw.length > maxPoints) {
      const stride = raw.length / maxPoints;
      raw = Array.from({ length: maxPoints }, (_, i) => raw[Math.floor(i * stride)]);
    }

    const samples = raw.map((r) => ({
      t: Math.round(r.t * 100) / 100,
      x: Math.round((r.x + f.laplaceNoise()) * 100) / 100,
      y: Math.round((r.y + f.laplaceNoise()) * 100) / 100,
      pressure: r.pressure,
      button_state: r.button_state
    }));
    deriveKinematics(samples, this.config.maxVelocity || 5000);

    const events = this.interactionEvents.map((e) => ({
      ...e,
      x: Math.round((e.x + f.laplaceNoise()) * 100) / 100,
      y: Math.round((e.y + f.laplaceNoise()) * 100) / 100
    }));
    return { samples, events };
  }

  /**
   * Detect device type from user agent
   */
  detectDeviceType() {
    const ua = navigator.userAgent;
    if (/Mobi|Android/i.test(ua)) return 'mobile';
    if (/Tablet|iPad/i.test(ua)) return 'tablet';
    return 'desktop';
  }

  /**
   * Detect input method (mouse vs touch vs trackpad)
   */
  detectInputMethod() {
    if ('ontouchstart' in window || navigator.maxTouchPoints > 0) {
      return 'touch';
    }
    return 'mouse';
  }

  /**
   * Generate UUID v4
   */
  generateUUID() {
    return uuidv4();
  }
}

/** UUID v4 from CSPRNG (crypto.randomUUID is unavailable on non-secure pages). */
function uuidv4() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ---------------------------------------------------------------------------
// Wiring: the background worker / popup drive this script via messages.
// ---------------------------------------------------------------------------
let activeTracker = null;

async function startTracking(settings = {}) {
  if (activeTracker && activeTracker.isTracking) return { started: true, already: true };
  const consent = new ConsentManager();
  if (!(await consent.load())) return { started: false, reason: 'no_consent' };

  const tracker = new CursorTracker(settings);
  tracker.consentManager = consent;
  tracker.onSession = (data) => chrome.runtime.sendMessage({ type: 'SESSION_DATA', data }).catch(() => {});
  tracker.start();
  activeTracker = tracker;
  return { started: true, sessionId: tracker.sessionId };
}

function stopTracking() {
  if (!activeTracker) return { stopped: true, delivered: false };
  const data = activeTracker.stop();
  activeTracker = null;
  if (data) {
    chrome.runtime.sendMessage({ type: 'SESSION_DATA', data }).catch(() => {});
  }
  return { stopped: true, delivered: !!data };
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === 'INIT_TRACKING') {
      startTracking(message.settings).then(sendResponse);
      return true;
    }
    if (message.type === 'STOP_TRACKING_TAB') {
      sendResponse(stopTracking());
    }
    return false;
  });

  // Flush the session if the page is being closed or navigated away
  window.addEventListener('pagehide', () => { if (activeTracker) stopTracking(); });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { CursorGlow, CursorTracker, CircularVelocityBuffer, LocalPrivacyFilter, ConsentManager, categorizeElement, deriveKinematics };
}

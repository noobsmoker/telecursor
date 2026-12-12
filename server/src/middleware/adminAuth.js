/**
 * Admin authentication for endpoints that read or delete stored trajectories.
 *
 * Fails closed: if TELECURSOR_ADMIN_TOKEN is not set, these endpoints are disabled (503)
 * rather than open. Ingestion (POST) stays public but consent- and rate-limited.
 */
import crypto from 'crypto';

export function requireAdmin(req, res, next) {
  const expected = process.env.TELECURSOR_ADMIN_TOKEN;
  if (!expected || expected.length < 16) {
    return res.status(503).json({ error: 'Admin endpoints disabled: set TELECURSOR_ADMIN_TOKEN (>= 16 chars)' });
  }
  const header = req.headers.authorization || '';
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = crypto.createHash('sha256').update(supplied).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  if (!crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

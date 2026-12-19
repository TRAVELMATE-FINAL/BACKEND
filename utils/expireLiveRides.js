// utils/expireLiveRides.js
// ────────────────────────────────────────────────────────────────────────────
// Automatic live-ride completion ("auto-expiry").
//
// Problem: a host starts a live ride but never taps "Stop" / "Complete". The
// ride stays "live" forever, so the host keeps seeing "Active Ride in Progress"
// and cannot post or join another ride.
//
// Rule: if a live ride has been running for 24 hours (measured from the ACTUAL
// journey start time, startedAt) without being stopped manually, the backend
// marks it as terminal automatically. This is server-side, so it works even if
// the user closed the browser, logged out, or switched off their device.
//
// Distinction from a manual completion:
//   • manual stop  → status "completed", endReason "manual"
//   • auto-expiry  → status "expired",  endReason "auto_timeout", autoExpiredAt set
// Both are preserved in the DB for admin history/monitoring. Neither counts as an
// active ride once terminal, so the Active Ride warning clears and the user can
// ride again.

const LiveRide = require("../models/LiveRide");

// Try to load Notification without making expiry depend on it (non-fatal).
let Notification = null;
try { Notification = require("../models/Notification"); } catch (_e) { /* optional */ }

// 24 hours from the actual start time. Overridable via env for testing/QA.
const EXPIRY_MS = Math.max(
  60 * 1000, // never below 1 minute as a safety floor
  parseInt(process.env.LIVE_RIDE_EXPIRY_MS, 10) || 24 * 60 * 60 * 1000
);

// Statuses that represent a genuinely running journey (GPS tracking active).
const RUNNING = ["live", "in_progress"];

// Avoid overlapping sweeps if two callers fire at once.
let _running = false;

/**
 * Expire every live ride that has been running >= 24h since startedAt.
 * Only touches rides whose startedAt is old enough — never expires a ride
 * before 24h, and never touches scheduled/terminal rides or other users' rides.
 *
 * @returns {Promise<number>} how many rides were expired this pass
 */
async function expireStaleLiveRides() {
  if (_running) return 0;
  _running = true;
  try {
    const now = Date.now();
    const cutoff = new Date(now - EXPIRY_MS); // started at/before this → stale

    // Only genuinely running rides with a real startedAt older than the cutoff.
    const stale = await LiveRide.find({
      status: { $in: RUNNING },
      startedAt: { $ne: null, $lte: cutoff },
    }).limit(200);

    if (!stale.length) return 0;

    let count = 0;
    for (const ride of stale) {
      // Defensive re-check (clock/record safety): confirm it's truly >= window.
      const startedMs = ride.startedAt ? ride.startedAt.getTime() : null;
      if (!startedMs || now - startedMs < EXPIRY_MS) continue;

      ride.status = "expired";
      ride.endReason = "auto_timeout";
      ride.endedAt = new Date();
      ride.autoExpiredAt = new Date();
      await ride.save();
      count++;

      // Notify the host (best-effort) that their ride auto-completed.
      if (Notification) {
        try {
          await Notification.create({
            userPhone: ride.hostPhone,
            type: "info",
            title: "Live ride auto-completed",
            body: `Your live ride ${ride.from} → ${ride.to} was automatically completed after 24 hours of tracking. You can now post or join another ride.`,
            action: { to: "/live-rides" },
          });
        } catch (_e) { /* non-fatal */ }
      }
    }
    if (count) console.log(`[auto-expiry] completed ${count} stale live ride(s)`);
    return count;
  } catch (err) {
    console.warn("[auto-expiry] sweep error:", err.message);
    return 0;
  } finally {
    _running = false;
  }
}

module.exports = { expireStaleLiveRides, EXPIRY_MS };

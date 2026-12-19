// routes/liveRideRoutes.js
// Live Ride Sharing API. Mounted at /api/live-rides. Separate from posted-ride
// and booking workflows. Uses resilient HTTP polling for live location (no
// websockets) so it works on any host. Payment is verified server-side.

const express = require("express");
const crypto = require("crypto");
const router = express.Router();

const LiveRide = require("../models/LiveRide");
const Ride = require("../models/Ride");
const User = require("../models/User");
const Subscription = require("../models/Subscription");
const Notification = require("../models/Notification");
const planCtrl = require("../controllers/planController");
const { getUserActiveRideStatus } = require("./rideRoutes");
const { expireStaleLiveRides } = require("../utils/expireLiveRides");

const normalizePhone = (raw) => {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  const last10 = digits.slice(-10);
  return last10.length === 10 ? "+91" + last10 : String(raw || "").trim();
};
const samePhone = (a, b) => {
  const na = String(a || "").replace(/\D/g, "").slice(-10);
  const nb = String(b || "").replace(/\D/g, "").slice(-10);
  return na.length === 10 && na === nb;
};
// All stored forms a phone might take, for matching inside the passengers array.
const phoneVariantsOf = (raw) => {
  const last10 = String(raw || "").replace(/\D/g, "").slice(-10);
  const set = new Set();
  if (raw) set.add(String(raw).trim());
  if (last10.length === 10) { set.add("+91" + last10); set.add("91" + last10); set.add(last10); }
  return [...set];
};

async function findUser(phone) {
  const n = normalizePhone(phone);
  let u = await User.findOne({ phone: n });
  if (u) return u;
  const last10 = String(phone || "").replace(/\D/g, "").slice(-10);
  if (last10.length === 10) u = await User.findOne({ phone: { $regex: last10 + "$" } });
  return u;
}
// Auth gate: caller must be a real, verified, non-blocked member.
async function requireMember(phone, res) {
  const u = await findUser(phone);
  if (!u || !u.isVerified) {
    res.status(401).json({ success: false, code: "AUTH_REQUIRED", message: "Please log in to use live ride sharing." });
    return null;
  }
  if (u.isBlocked) {
    res.status(403).json({ success: false, blocked: true, message: "Your account has been blocked." });
    return null;
  }
  return u;
}

async function notify(userPhone, title, body, to) {
  try {
    if (!userPhone) return;
    await Notification.create({ userPhone, type: "info", title: title || "", body: body || "", action: { to: to || "" } });
  } catch {}
}

const confirmed = (ride) => (ride.passengers || []).filter((p) => p.status === "confirmed").length;

// Combine a "YYYY-MM-DD" date and "HH:MM" time into a Date (local server tz).
// Returns null if either part is missing/unparseable.
function toScheduledAt(dateStr, timeStr) {
  const d = String(dateStr || "").trim();
  const t = String(timeStr || "").trim();
  if (!d) return null;
  // Accept "HH:MM" (24h) or empty; default midnight if time missing.
  const hhmm = /^(\d{1,2}):(\d{2})/.exec(t);
  const when = new Date(d + "T" + (hhmm ? `${String(hhmm[1]).padStart(2, "0")}:${hhmm[2]}` : "00:00") + ":00");
  return isNaN(when.getTime()) ? null : when;
}

// A live ride is "finished" once it reaches any terminal status.
// "expired" = auto-completed after 24h of tracking (see utils/expireLiveRides).
const TERMINAL = ["ended", "completed", "cancelled", "expired"];

// When a scheduled ride's start time arrives, remind the host ONCE to begin the
// journey. Called opportunistically from the list endpoint (no cron needed) so
// it works on any host. Never starts tracking — only notifies.
async function sweepDueScheduledLiveRides() {
  try {
    const now = new Date();
    const due = await LiveRide.find({
      status: "scheduled",
      journeyStartNotifiedAt: null,
      scheduledAt: { $ne: null, $lte: now },
    }).limit(50);
    for (const r of due) {
      await notify(
        r.hostPhone,
        "Time to start your live ride",
        `Your scheduled ride ${r.from} → ${r.to} is due. Open Live Rides and tap "Start Journey & Share Location" when you're ready to go.`,
        "/live-rides"
      );
      r.journeyStartNotifiedAt = new Date();
      await r.save();
    }
  } catch (_e) { /* non-fatal */ }
}

// Public-ish view of a ride for discovery (no private data).
function publicView(ride, viewerPhone) {
  const occ = confirmed(ride);
  const isHost = samePhone(ride.hostPhone, viewerPhone);
  const mine = (ride.passengers || []).find((p) => samePhone(p.phone, viewerPhone) && p.status === "confirmed");
  return {
    _id: ride._id,
    hostName: ride.hostName,
    vehicle: ride.vehicle,
    from: ride.from,
    to: ride.to,
    departureTime: ride.departureTime,
    totalSeats: ride.totalSeats,
    availableSeats: Math.max(0, ride.totalSeats - occ),
    farePerSeat: ride.farePerSeat,
    status: ride.status,                     // scheduled | live | completed | …
    scheduledDate: ride.scheduledDate || "",
    scheduledAt: ride.scheduledAt || null,
    startedAt: ride.startedAt,
    isHost,
    joined: !!mine,
    // Live location: shown to any verified member for discovery/preview.
    currentLat: ride.currentLat,
    currentLon: ride.currentLon,
    destLat: ride.destLat,
    destLon: ride.destLon,
    lastLocationAt: ride.lastLocationAt,
  };
}

// ── SCHEDULE a live ride (host) ────────────────────────────────────────────
// Creates the ride in "scheduled" status. It does NOT start GPS tracking and
// does NOT share any location — the host begins the journey manually later via
// POST /:id/begin. This supports posting a ride hours before departure.
router.post("/", async (req, res) => {
  try {
    const hostPhone = normalizePhone(req.body?.hostPhone);
    const host = await requireMember(hostPhone, res);
    if (!host) return;

    const b = req.body || {};
    const totalSeats = Math.min(20, Math.max(1, parseInt(b.totalSeats, 10) || 0));
    const farePerSeat = Math.max(0, Math.round(Number(b.farePerSeat) || 0));
    if (!b.from || !b.to) return res.status(400).json({ success: false, message: "From and To are required." });
    if (!totalSeats) return res.status(400).json({ success: false, message: "Enter the number of seats." });

    // Two modes, chosen by the driver in the form:
    //   instant   → start the journey & tracking right now (needs GPS)
    //   scheduled → save for later; tracking starts manually at journey time
    const mode = String(b.mode || (b.scheduledDate || b.date ? "scheduled" : "instant")).toLowerCase() === "scheduled"
      ? "scheduled" : "instant";

    // Scheduled start time = journey date + time (for the "time to start"
    // reminder and display). departureTime holds the time string.
    const scheduledDate = String(b.scheduledDate || b.date || "").trim();
    const departureTime = String(b.departureTime || b.time || "").trim();
    const scheduledAt = toScheduledAt(scheduledDate, departureTime);

    // Instant rides must supply a first GPS fix up front (tracking begins now).
    const lat = Number(b.lat), lon = Number(b.lon);
    if (mode === "instant" && (!Number.isFinite(lat) || !Number.isFinite(lon))) {
      return res.status(400).json({ success: false, code: "GPS_REQUIRED", message: "Location is required to start an instant live ride. Please enable GPS and try again." });
    }
    if (mode === "scheduled" && !scheduledDate) {
      return res.status(400).json({ success: false, message: "Please choose the journey date and time for a scheduled ride." });
    }

    // One active/scheduled live ride per host at a time.
    const existing = await LiveRide.findOne({ hostPhone, status: { $in: ["scheduled", "live", "in_progress"] } });
    if (existing) {
      const running = existing.status === "live" || existing.status === "in_progress";
      return res.status(409).json({
        success: false,
        message: running
          ? "You already have a live ride running."
          : "You already have a scheduled live ride. Start or cancel it before scheduling another.",
        data: { _id: existing._id, status: existing.status },
      });
    }

    // Active-plan gate (server-authoritative) — a live ride, like a posted ride,
    // requires an active posting plan. Never charges twice: the frontend buys a
    // plan first when needed, then returns to start the ride.
    {
      const planVariants = phoneVariantsOf(hostPhone);
      const activePlan = await Subscription.findOne({
        phone: { $in: planVariants.length ? planVariants : [hostPhone] },
        purpose: { $ne: "find" },
        status: "active",
        endDate: { $gt: new Date() },
      });
      if (!activePlan) {
        return res.status(402).json({
          success: false,
          code: "PLAN_REQUIRED",
          message: "An active posting plan is required to start a live ride. Please choose a plan.",
        });
      }
    }

    const ride = await LiveRide.create({
      hostPhone,
      hostName: host.fullName || "",
      vehicle: {
        type: String(b.vehicleType || "Car").trim(),
        model: String(b.vehicleModel || "").trim(),
        color: String(b.vehicleColor || "").trim(),
        plate: String(b.plateNumber || "").trim(),
      },
      from: String(b.from).trim(),
      to: String(b.to).trim(),
      departureTime,
      scheduledDate,
      scheduledAt,
      // Route coords + stops so the live ride is searchable in Find Ride.
      fromLat: Number.isFinite(Number(b.fromLat)) ? Number(b.fromLat) : null,
      fromLon: Number.isFinite(Number(b.fromLon)) ? Number(b.fromLon) : null,
      toLat:   Number.isFinite(Number(b.toLat))   ? Number(b.toLat)   : null,
      toLon:   Number.isFinite(Number(b.toLon))   ? Number(b.toLon)   : null,
      stops: Array.isArray(b.stops)
        ? b.stops
            .map((s) => ({
              name: String((s && s.name) || s || "").trim(),
              lat: Number.isFinite(Number(s?.lat)) ? Number(s.lat) : null,
              lon: Number.isFinite(Number(s?.lon)) ? Number(s.lon) : null,
            }))
            .filter((s) => s.name)
        : [],
      totalSeats,
      farePerSeat,
      // Instant → live + tracking now. Scheduled → no location until the host
      // begins the journey. Destination coords are kept for the map in both.
      status: mode === "instant" ? "live" : "scheduled",
      startedAt: mode === "instant" ? new Date() : null,
      currentLat: mode === "instant" ? lat : null,
      currentLon: mode === "instant" ? lon : null,
      destLat: Number.isFinite(Number(b.destLat)) ? Number(b.destLat) : (Number.isFinite(Number(b.toLat)) ? Number(b.toLat) : null),
      destLon: Number.isFinite(Number(b.destLon)) ? Number(b.destLon) : (Number.isFinite(Number(b.toLon)) ? Number(b.toLon) : null),
      lastLocationAt: mode === "instant" ? new Date() : null,
      // Host occupies the first seat.
      passengers: [{
        phone: hostPhone, name: host.fullName || "", photo: host.photo || "",
        isHost: true, status: "confirmed", amountPaid: 0, joinedAt: new Date(),
      }],
    });

    return res.status(201).json({ success: true, data: publicView(ride, hostPhone) });
  } catch (err) {
    console.error("liveRide start error:", err.message);
    return res.status(500).json({ success: false, message: "Could not start live ride." });
  }
});

// ── BEGIN the journey (host, manual) ───────────────────────────────────────
// Flips a scheduled ride to live and records the FIRST GPS fix. Tracking only
// starts here — never automatically at the scheduled time. GPS is mandatory.
router.post("/:id/begin", async (req, res) => {
  try {
    const hostPhone = normalizePhone(req.body?.hostPhone);
    const host = await requireMember(hostPhone, res);
    if (!host) return;

    const lat = Number(req.body?.lat), lon = Number(req.body?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      return res.status(400).json({ success: false, code: "GPS_REQUIRED", message: "Location is required to start the journey. Please enable GPS and try again." });
    }

    const ride = await LiveRide.findById(req.params.id);
    if (!ride) return res.status(404).json({ success: false, message: "Live ride not found." });
    if (!samePhone(ride.hostPhone, hostPhone)) {
      return res.status(403).json({ success: false, message: "Only the host can start this journey." });
    }
    // Already running → idempotent success (lets a retry resume tracking).
    if (ride.status === "live" || ride.status === "in_progress") {
      ride.currentLat = lat; ride.currentLon = lon; ride.lastLocationAt = new Date();
      await ride.save();
      return res.json({ success: true, alreadyLive: true, data: publicView(ride, hostPhone) });
    }
    if (ride.status !== "scheduled") {
      return res.status(400).json({ success: false, message: "This ride can no longer be started." });
    }

    ride.status = "live";
    ride.startedAt = new Date();
    ride.currentLat = lat;
    ride.currentLon = lon;
    ride.lastLocationAt = new Date();
    await ride.save();

    // Tell confirmed passengers the driver has started and is now trackable.
    (ride.passengers || []).forEach((p) => {
      if (!p.isHost && p.status === "confirmed") {
        notify(p.phone, "Your ride has started", `The driver has started the journey ${ride.from} → ${ride.to}. You can now follow the live location.`, "/live-rides");
      }
    });

    return res.json({ success: true, data: publicView(ride, hostPhone) });
  } catch (err) {
    console.error("liveRide begin error:", err.message);
    return res.status(500).json({ success: false, message: "Could not start the journey." });
  }
});

// ── HOST pushes latest GPS location ─────────────────────────────────────────
router.post("/:id/location", async (req, res) => {
  try {
    const phone = normalizePhone(req.body?.hostPhone);
    const lat = Number(req.body?.lat), lon = Number(req.body?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      return res.status(400).json({ success: false, message: "Valid lat/lon required." });
    }
    const ride = await LiveRide.findById(req.params.id);
    if (!ride) return res.status(404).json({ success: false, message: "Live ride not found." });
    if (!samePhone(ride.hostPhone, phone)) {
      return res.status(403).json({ success: false, message: "Only the host can update the location." });
    }
    if (ride.status === "scheduled") {
      return res.status(409).json({ success: false, code: "NOT_STARTED", message: "Start the journey before sharing location." });
    }
    if (ride.status !== "live" && ride.status !== "in_progress") {
      return res.status(400).json({ success: false, message: "This ride has ended." });
    }
    ride.currentLat = lat; ride.currentLon = lon; ride.lastLocationAt = new Date();
    await ride.save();
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Location update failed." });
  }
});

// ── GET latest location (poll) — any verified member ───────────────────────
router.get("/:id/location", async (req, res) => {
  try {
    const member = await requireMember(req.query.phone, res);
    if (!member) return;
    const ride = await LiveRide.findById(req.params.id).lean();
    if (!ride) return res.status(404).json({ success: false, message: "Live ride not found." });
    return res.json({
      success: true,
      data: {
        lat: ride.currentLat, lon: ride.currentLon,
        destLat: ride.destLat, destLon: ride.destLon,
        lastLocationAt: ride.lastLocationAt,
        status: ride.status,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Could not load location." });
  }
});

// ── LIST active live rides (discovery) ─────────────────────────────────────
router.get("/", async (req, res) => {
  try {
    const member = await requireMember(req.query.phone, res);
    if (!member) return;
    // Opportunistically remind hosts whose scheduled start time has arrived, and
    // auto-complete any live ride that has been tracking for 24h.
    await sweepDueScheduledLiveRides();
    await expireStaleLiveRides();
    const rides = await LiveRide.find({ status: { $in: ["scheduled", "live", "in_progress"] } })
      .sort({ status: 1, scheduledAt: 1, startedAt: -1 })
      .limit(100);
    const viewer = normalizePhone(req.query.phone);
    return res.json({ success: true, data: rides.map((r) => publicView(r, viewer)) });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Could not load live rides." });
  }
});

// ── DETAIL ─────────────────────────────────────────────────────────────────
router.get("/:id", async (req, res) => {
  try {
    const member = await requireMember(req.query.phone, res);
    if (!member) return;
    const ride = await LiveRide.findById(req.params.id);
    if (!ride) return res.status(404).json({ success: false, message: "Live ride not found." });
    return res.json({ success: true, data: publicView(ride, normalizePhone(req.query.phone)) });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Could not load the ride." });
  }
});

// ── JOIN: create Razorpay order for a seat ─────────────────────────────────
router.post("/:id/join-order", async (req, res) => {
  try {
    const riderPhone = normalizePhone(req.body?.riderPhone);
    const member = await requireMember(riderPhone, res);
    if (!member) return;
    const ride = await LiveRide.findById(req.params.id);
    if (!ride || !["scheduled", "live", "in_progress"].includes(ride.status)) return res.status(404).json({ success: false, message: "This live ride is no longer available." });
    if (samePhone(ride.hostPhone, riderPhone) || (ride.hostId && member._id && String(ride.hostId) === String(member._id))) {
      return res.status(400).json({ success: false, message: "You are the host of this ride." });
    }

    // ── Ride Creator Restriction ──
    const activeStatus = await getUserActiveRideStatus({ userId: member?._id || req.body?.userId, phone: riderPhone });
    if (activeStatus.hasActiveCreatedRide) {
      return res.status(403).json({
        success: false,
        code: "ACTIVE_RIDE_EXISTS",
        message: "You have already started a ride. You cannot join another ride until your current ride is completed or cancelled.",
        activeRideId: activeStatus.activeRideId,
      });
    }
    if (activeStatus.hasActiveJoinedRide) {
      return res.status(403).json({
        success: false,
        code: "ACTIVE_JOINED_RIDE_EXISTS",
        message: "You have already joined an active ride as a passenger.",
        activeRideId: activeStatus.activeRideId,
      });
    }

    const already = (ride.passengers || []).find((p) => samePhone(p.phone, riderPhone) && p.status === "confirmed");
    if (already) return res.status(409).json({ success: false, message: "You have already joined this ride." });

    if (confirmed(ride) >= ride.totalSeats) {
      return res.status(409).json({ success: false, message: "This ride is full — no seats available." });
    }

    const amountPaise = Math.round(Number(ride.farePerSeat) * 100);
    if (!(amountPaise > 0)) return res.status(400).json({ success: false, message: "This ride has no sharing fee set." });

    const client = planCtrl.getRazorpayClient();
    if (!client) return res.status(500).json({ success: false, message: "Payment is temporarily unavailable." });
    const KEY = process.env.RAZORPAY_KEY_ID;

    // Reuse/replace this rider's pending entry.
    let p = (ride.passengers || []).find((x) => samePhone(x.phone, riderPhone));
    let order = null;
    if (p && p.paymentOrderId) {
      try { const ex = await client.orders.fetch(p.paymentOrderId); if (ex && ex.status !== "paid") order = ex; } catch {}
    }
    if (!order) {
      order = await client.orders.create({
        amount: amountPaise, currency: "INR",
        receipt: `live_${ride._id}_${riderPhone.slice(-10)}`,
        notes: { liveRideId: String(ride._id), riderPhone, purpose: "live_ride_join" },
      });
    }
    if (p) {
      p.status = "pending";
      p.paymentOrderId = order.id;
      p.name = member.fullName || p.name;
      p.userId = member._id || p.userId;
    } else {
      ride.passengers.push({
        userId: member._id,
        phone: riderPhone, name: member.fullName || "", photo: member.photo || "",
        isHost: false, status: "pending", paymentOrderId: order.id,
      });
    }
    await ride.save();

    return res.json({
      success: true, orderId: order.id, amount: order.amount, amountRupees: ride.farePerSeat,
      currency: order.currency || "INR", key: KEY, liveRideId: ride._id,
    });
  } catch (err) {
    console.error("liveRide join-order error:", err.message);
    return res.status(500).json({ success: false, message: "Could not start payment." });
  }
});

// ── JOIN: verify payment → confirm seat (anti-overbook) ────────────────────
router.post("/:id/join-verify", async (req, res) => {
  try {
    const riderPhone = normalizePhone(req.body?.riderPhone);
    const member = await requireMember(riderPhone, res);
    if (!member) return;
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};

    const ride = await LiveRide.findById(req.params.id);
    if (!ride) return res.status(404).json({ success: false, message: "Live ride not found." });

    const p = (ride.passengers || []).find((x) => samePhone(x.phone, riderPhone));
    if (p && p.status === "confirmed") return res.json({ success: true, alreadyJoined: true, data: publicView(ride, riderPhone) });

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: "Missing payment details." });
    }
    const expected = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(razorpay_order_id + "|" + razorpay_payment_id).digest("hex");
    if (expected !== razorpay_signature) {
      return res.status(401).json({ success: false, message: "Payment could not be verified." });
    }

    // Double check that rider does not have an active created ride
    const activeCheck = await getUserActiveRideStatus({ userId: member?._id, phone: riderPhone });
    if (activeCheck.hasActiveCreatedRide) {
      try {
        const client = planCtrl.getRazorpayClient();
        if (client) await client.payments.refund(razorpay_payment_id, { amount: Math.round(Number(ride.farePerSeat) * 100), speed: "normal", notes: { reason: "driver_has_active_ride" } });
      } catch {}
      return res.status(403).json({
        success: false,
        refunded: true,
        code: "ACTIVE_RIDE_EXISTS",
        message: "You have already started a ride. You cannot join another ride until your current ride is completed or cancelled. Your payment has been refunded.",
      });
    }

    // Ensure this rider has a (non-confirmed) passenger entry to flip — create
    // one if missing (e.g. order entry was lost), still as pending.
    if (!p) {
      ride.passengers.push({
        userId: member._id,
        phone: riderPhone, name: member.fullName || "", photo: member.photo || "",
        isHost: false, status: "pending", paymentOrderId: razorpay_order_id,
      });
      await ride.save();
    }

    // ── ATOMIC confirm: single-document update that only succeeds if the ride
    // is live AND a seat is genuinely free (confirmed count < totalSeats). This
    // makes overbooking impossible even if two riders pay for the last seat at
    // the same instant — at most one update matches. ──
    const variants = phoneVariantsOf(riderPhone);
    const updated = await LiveRide.findOneAndUpdate(
      {
        _id: ride._id,
        status: { $in: ["scheduled", "live", "in_progress"] },
        passengers: { $elemMatch: { phone: { $in: variants }, status: { $ne: "confirmed" } } },
        $expr: {
          $lt: [
            { $size: { $filter: { input: "$passengers", as: "p", cond: { $eq: ["$$p.status", "confirmed"] } } } },
            "$totalSeats",
          ],
        },
      },
      {
        $set: {
          "passengers.$.status": "confirmed",
          "passengers.$.paymentId": razorpay_payment_id,
          "passengers.$.amountPaid": ride.farePerSeat,
          "passengers.$.joinedAt": new Date(),
        },
      },
      { new: true }
    );

    if (!updated) {
      // No free seat (or ride ended) → refund and mark refunded.
      try {
        const client = planCtrl.getRazorpayClient();
        if (client) await client.payments.refund(razorpay_payment_id, { amount: Math.round(Number(ride.farePerSeat) * 100), speed: "normal", notes: { reason: "live_ride_full" } });
      } catch {}
      await LiveRide.updateOne(
        { _id: ride._id, passengers: { $elemMatch: { phone: { $in: variants }, status: "pending" } } },
        { $set: { "passengers.$.status": "refunded" } }
      );
      return res.status(409).json({ success: false, refunded: true, message: "The ride just became full. Your payment has been refunded." });
    }

    notify(updated.hostPhone, "New co-passenger", `${member.fullName || "A member"} joined your live ride ${updated.from} → ${updated.to}.`, "/live-rides");
    return res.json({ success: true, data: publicView(updated, riderPhone) });
  } catch (err) {
    console.error("liveRide join-verify error:", err.message);
    return res.status(500).json({ success: false, message: "Could not confirm your seat." });
  }
});

// ── STOP / end the ride (host) ─────────────────────────────────────────────
router.post("/:id/stop", async (req, res) => {
  try {
    const phone = normalizePhone(req.body?.hostPhone);
    const ride = await LiveRide.findById(req.params.id);
    if (!ride) return res.status(404).json({ success: false, message: "Live ride not found." });
    if (!samePhone(ride.hostPhone, phone)) return res.status(403).json({ success: false, message: "Only the host can stop this ride." });
    if (TERMINAL.includes(ride.status)) return res.json({ success: true, data: publicView(ride, phone) });
    ride.status = "completed"; ride.endReason = "manual"; ride.endedAt = new Date();
    await ride.save();

    if (ride.rideId) {
      await Ride.findByIdAndUpdate(ride.rideId, { status: "completed" });
    }

    (ride.passengers || []).forEach((p) => {
      if (!p.isHost && p.status === "confirmed") {
        notify(p.phone, "Live ride ended", `Your live ride ${ride.from} → ${ride.to} has ended.`, "/live-rides");
      }
    });
    return res.json({ success: true, data: publicView(ride, phone) });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Could not stop the ride." });
  }
});

module.exports = router;

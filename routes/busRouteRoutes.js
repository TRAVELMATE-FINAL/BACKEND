// routes/busRouteRoutes.js
// Public read-only lookup of admin-managed bus routes. Mounted at /api/bus-routes.
// Separate from the ride-posting / booking workflows.

const express = require("express");
const router = express.Router();
const BusRoute = require("../models/BusRoute");
const { isChennaiRoute } = require("../utils/chennai");

const normKey = (s) => String(s || "").toUpperCase().replace(/[\s-]+/g, "");

// Normalised stop key for EXACT common-stop comparison (case/space/punct-insensitive).
const normStopKey = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
// Ordered stops of a route: From → intermediate stops → To, as { name, key }.
function routeStops(route) {
  const seq = [route.from, ...((route.stops || []).map((s) => s.name)), route.to].filter(Boolean);
  return seq.map((n) => ({ name: n, key: normStopKey(n) })).filter((s) => s.key);
}

// GET /api/bus-routes/locations
// → every distinct stop / location name across all active Chennai routes
// (starting points, destinations and intermediate stops), de-duplicated and
// sorted alphabetically. Powers the "By stop / area" autocomplete dropdown.
// Defined BEFORE /:number so "locations" isn't treated as a bus number.
router.get("/locations", async (req, res) => {
  try {
    const rows = await BusRoute.find({ active: true }).select("from to stops").limit(2000).lean();
    const byKey = new Map(); // normalised key → first-seen display name (dedupe)
    for (const r of rows) {
      if (!isChennaiRoute(r)) continue;
      for (const s of routeStops(r)) {
        if (!byKey.has(s.key)) byKey.set(s.key, s.name);
      }
    }
    const list = [...byKey.values()].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
    return res.json({ success: true, data: list });
  } catch (err) {
    console.error("busRoute locations error:", err.message);
    return res.json({ success: true, data: [] });
  }
});

// GET /api/bus-routes/by-stop?q=<stop or area name>
// → all buses that pass through that stop (busNumber, from, to, matchedStop).
// Defined BEFORE /:number so "by-stop" isn't treated as a bus number.
router.get("/by-stop", async (req, res) => {
  try {
    const q = normStopKey(req.query.q);
    if (q.length < 2) return res.json({ success: true, data: [] });
    const rows = await BusRoute.find({ active: true }).select("busNumber from to stops").limit(500).lean();
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      if (!isChennaiRoute(r)) continue;
      const hit = routeStops(r).find((s) => s.key.includes(q));
      if (!hit) continue;
      const bn = (r.busNumber || "").toUpperCase();
      if (seen.has(bn)) continue;
      seen.add(bn);
      out.push({ busNumber: r.busNumber, from: r.from, to: r.to, matchedStop: hit.name });
      if (out.length >= 30) break;
    }
    return res.json({ success: true, data: out });
  } catch (err) {
    console.error("busRoute by-stop error:", err.message);
    return res.json({ success: true, data: [] });
  }
});

// GET /api/bus-routes/:number/related
// → other buses that share part of this route (>= 2 common stops), sorted by
// overlap, with the common stop names. Also returns the base route's stop names.
router.get("/:number/related", async (req, res) => {
  try {
    const key = normKey(req.params.number);
    if (!key) return res.json({ success: true, data: [], baseStops: [] });
    const base = await BusRoute.findOne({ searchKey: key, active: true }).lean();
    if (!base || !isChennaiRoute(base)) return res.json({ success: true, data: [], baseStops: [] });

    const baseStops = routeStops(base);
    const baseKeys = new Set(baseStops.map((s) => s.key));

    const others = await BusRoute.find({ active: true, searchKey: { $ne: key } })
      .select("busNumber from to stops").limit(500).lean();

    const seen = new Set();
    const related = [];
    for (const r of others) {
      if (!isChennaiRoute(r)) continue;
      const rStops = routeStops(r);
      const common = rStops.filter((s) => baseKeys.has(s.key));
      // Require a genuine shared PORTION (>= 2 common stops).
      if (common.length < 2) continue;
      const bn = (r.busNumber || "").toUpperCase();
      if (seen.has(bn)) continue;
      seen.add(bn);
      related.push({
        busNumber: r.busNumber,
        from: r.from,
        to: r.to,
        commonCount: common.length,
        commonStops: common.map((s) => s.name),
      });
    }
    related.sort((a, b) => b.commonCount - a.commonCount);
    return res.json({
      success: true,
      data: related.slice(0, 20),
      baseStops: baseStops.map((s) => s.name),
    });
  } catch (err) {
    console.error("busRoute related error:", err.message);
    return res.json({ success: true, data: [], baseStops: [] });
  }
});

// GET /api/bus-routes/:number  → one route by bus number (case/space-insensitive)
router.get("/:number", async (req, res) => {
  try {
    const key = normKey(req.params.number);
    if (!key) {
      return res.status(400).json({ success: false, message: "Please enter a bus number." });
    }
    const route = await BusRoute.findOne({ searchKey: key, active: true }).lean();
    // Chennai-only: only surface routes entirely within Chennai (guards any
    // legacy non-Chennai rows so the public site shows Chennai routes only).
    if (!route || !isChennaiRoute(route)) {
      return res.status(404).json({
        success: false,
        code: "NOT_FOUND",
        message: `No route found for bus number "${req.params.number}". Please check the number and try again.`,
      });
    }
    return res.json({ success: true, data: route });
  } catch (err) {
    console.error("busRoute lookup error:", err.message);
    return res.status(500).json({ success: false, message: "Could not load the bus route. Please try again." });
  }
});

// GET /api/bus-routes?q=  → lightweight suggestions by partial bus number
// (optional helper for the search box; capped + only returns a few fields).
router.get("/", async (req, res) => {
  try {
    const q = normKey(req.query.q);
    if (!q || q.length < 1) return res.json({ success: true, data: [] });
    const rows = await BusRoute.find({ searchKey: { $regex: "^" + q }, active: true })
      .select("busNumber from to operator stops")
      .limit(16)
      .lean();
    // Chennai-only suggestions.
    const filtered = rows.filter((r) => isChennaiRoute(r)).slice(0, 8);
    return res.json({ success: true, data: filtered });
  } catch (err) {
    return res.json({ success: true, data: [] });
  }
});

module.exports = router;

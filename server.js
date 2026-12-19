// server.js
// TravelMate backend entry point (CommonJS)

require("dotenv").config();
const express = require("express");
const cors = require("cors");
const connectDB = require("./config/db");

// Routes
const authRoutes         = require("./routes/registerRoutes");
const rideRoutes         = require("./routes/rideRoutes");
const mapRoutes          = require("./routes/mapRoutes");
const planRoutes         = require("./routes/planRoutes");
const notificationRoutes = require("./routes/notificationRoutes");
const userActionsRoutes  = require("./routes/userActionsRoutes");
const busRouteRoutes     = require("./routes/busRouteRoutes");
const liveRideRoutes     = require("./routes/liveRideRoutes");

const app = express();

// ----- DB -----
const { ensureCouponsSeeded } = require("./controllers/planController");
connectDB().then(() => {
  setTimeout(function () { ensureCouponsSeeded().catch(function () {}); }, 1500);
});

// ----- CORS -----
// Normalize origins (lowercase, strip trailing slash) so a stray "/" in
// CORS_ORIGINS can't cause "No Access-Control-Allow-Origin" failures.
const norm = (s) => String(s || "").trim().replace(/\/+$/, "").toLowerCase();
const corsOrigins = (process.env.CORS_ORIGINS || "")
  .split(",").map(norm).filter(Boolean);

const corsOptions = {
  origin: function (origin, cb) {
    // Non-browser / same-origin requests have no Origin header.
    if (!origin) return cb(null, true);
    const o = norm(origin);
    const host = o.replace(/^https?:\/\//, "").split(":")[0];
    // Always allow local dev and the app's own domains (any vooggly.com host).
    if (host === "localhost" || host === "127.0.0.1") return cb(null, true);
    if (host === "vooggly.com" || host.endsWith(".vooggly.com")) return cb(null, true);
    // Otherwise honour the configured allow-list (empty = allow all).
    if (corsOrigins.length === 0) return cb(null, true);
    if (corsOrigins.indexOf(o) !== -1) return cb(null, true);
    // Deny WITHOUT throwing so the preflight still gets a clean response.
    return cb(null, false);
  },
  credentials: true,
};
// cors() applied globally here ALSO answers OPTIONS preflight for every
// route automatically. Do NOT add an explicit app.options("*", ...): on
// Express 5 / path-to-regexp v8, "*" is no longer a valid path pattern and
// throws "Missing parameter name at index 1: *" at boot, which crashes the
// whole server before it can listen.
app.use(cors(corsOptions));
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// ----- Request log -----
app.use(function (req, _res, next) {
  console.log("==>", req.method, req.originalUrl);
  next();
});

// ----- Mount routes -----
app.use("/api/auth",          authRoutes);
app.use("/api/rides",         rideRoutes);
app.use("/api",               mapRoutes);
app.use("/api/plans",         planRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/users",         userActionsRoutes);
app.use("/api/bus-routes",     busRouteRoutes);
app.use("/api/live-rides",     liveRideRoutes);

// ----- Root: simple healthcheck + route listing -----
app.get("/", function (_req, res) {
  res.json({
    message: "TravelMate API Running",
    routesMounted: [
      "POST /api/auth/send-otp",
      "POST /api/auth/verify-otp",
      "POST /api/auth/profile",
      "GET  /api/auth/profile",
      "POST /api/rides",
      "GET  /api/rides",
      "GET  /api/notifications",
      "PATCH /api/notifications/:id/read",
      "GET  /api/route",
      "GET  /api/plans",
      "POST /api/plans/order",
      "POST /api/plans/verify",
      "POST /api/users/block",
      "DELETE /api/users/block/:phone",
      "GET  /api/users/blocked",
      "POST /api/users/report",
      "GET  /health"
    ]
  });
});

// ----- /health: ultra-light keep-alive endpoint -----
// External uptime monitors should ping this every 10 minutes to prevent
// Renders free tier from spinning down. Does NOT touch the database.
app.get("/health", function (_req, res) {
  res.json({
    ok: true,
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

// ----- /api/_dbhealth: confirm WHICH database is connected + live counts -----
// Open this URL in a browser to verify data is actually being stored in the
// shared "Tesco" Atlas database (the same one the admin panel reads).
// Example: https://travelmate-backend-dzpq.onrender.com/api/_dbhealth
app.get("/api/_dbhealth", async function (_req, res) {
  try {
    const mongoose = require("mongoose");
    const conn = mongoose.connection;
    const states = ["disconnected", "connected", "connecting", "disconnecting"];
    const db = conn.db;
    const counts = {};
    if (db) {
      const names = ["users", "rides", "subscriptions", "bookings", "reports", "coupons"];
      for (const n of names) {
        counts[n] = await db.collection(n).countDocuments().catch(function () { return "n/a"; });
      }
    }
    res.json({
      ok: true,
      connectionState: states[conn.readyState] || conn.readyState,
      database: conn.name || "(unknown)",
      host: conn.host || "(unknown)",
      counts,
      note: "These counts come from the database this backend is connected to. The admin panel must read the SAME database name.",
    });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

// ----- Verbose 404 -----
app.use(function (req, res) {
  console.warn("404:", req.method, req.originalUrl);
  res.status(404).json({
    success: false,
    message: "Route not found",
    requested: req.method + " " + req.originalUrl,
    hint: "Check that the backend has been redeployed on Render with the latest code."
  });
});

// ----- Global error handler -----
app.use(function (err, _req, res, next) {
  console.error("GLOBAL ERROR:", err);
  if (res.headersSent) return next(err);
  res.status(500).json({
    success: false,
    message: err.message || "Internal Server Error"
  });
});

// ----- Keep-alive self-ping (layer 1) -----
// Render free tier spins the service down after ~15 min of inactivity.
// While the server IS running, this fires GET /health every 10 minutes
// to delay spin-down. Uses Nodes built-in https module - no new
// dependency. Set SELF_URL on Render to enable.
//
// IMPORTANT: this only works while the server is awake. To wake the
// server back up after it has spun down you need an EXTERNAL cron
// service (UptimeRobot, GitHub Actions cron, cron-job.org).
function startSelfPing() {
  var selfUrl = process.env.SELF_URL || "";
  if (!selfUrl) {
    console.log("SELF_URL not set - self-ping disabled.");
    return;
  }
  var targetUrl = selfUrl.replace(/\/+$/, "") + "/health";
  var client = targetUrl.indexOf("https") === 0 ? require("https") : require("http");
  var INTERVAL_MS = 10 * 60 * 1000;

  var ping = function () {
    var req = client.get(targetUrl, function (resp) {
      console.log("self-ping", targetUrl, "->", resp.statusCode);
      resp.resume();
    });
    req.on("error", function (e) { console.warn("self-ping error:", e.message); });
    req.setTimeout(15000, function () { req.destroy(); });
  };

  setTimeout(ping, 30 * 1000);
  setInterval(ping, INTERVAL_MS);
  console.log("Self-ping enabled ->", targetUrl, "(every 10 min)");
}

// ----- Auto-complete stale live rides (server-side, no cron needed) -----
// Any live ride that has been tracking for 24h is marked terminal automatically,
// so the host stops seeing "Active Ride in Progress" and can post/join again —
// even if their device is offline, logged out, or closed. Runs on an interval
// in addition to the opportunistic sweeps on status reads.
function startLiveRideAutoExpiry() {
  try {
    var expireStaleLiveRides = require("./utils/expireLiveRides").expireStaleLiveRides;
    var SWEEP_MS = 15 * 60 * 1000; // every 15 minutes
    setTimeout(function () { expireStaleLiveRides(); }, 60 * 1000); // once shortly after boot
    setInterval(function () { expireStaleLiveRides(); }, SWEEP_MS);
    console.log("Live-ride auto-expiry enabled (every 15 min, 24h window)");
  } catch (e) {
    console.warn("Could not start live-ride auto-expiry:", e.message);
  }
}

// ----- Start -----
var PORT = process.env.PORT || 5000;
app.listen(PORT, function () {
  console.log("Server running on http://localhost:" + PORT);
  startSelfPing();
  startLiveRideAutoExpiry();
});

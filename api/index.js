"use strict";

// Vercel Hobby permits at most 12 Functions. Keep the existing public /api/*
// contract while routing every handler through one reviewed Serverless Function.
const handlers = Object.freeze({
  "car-calendar-event": require("../server-handlers/car-calendar-event"),
  "car-view-context": require("../server-handlers/car-view-context"),
  "delete-test-car": require("../server-handlers/delete-test-car"),
  "group-assistant-accounting-action": require("../server-handlers/group-assistant-accounting-action"),
  "group-assistant-context": require("../server-handlers/group-assistant-context"),
  "group-assistant-entry": require("../server-handlers/group-assistant-entry"),
  "line-group-pairing-code": require("../server-handlers/line-group-pairing-code"),
  "line-login-state": require("../server-handlers/line-login-state"),
  "line-login": require("../server-handlers/line-login"),
  "line-webhook": require("../server-handlers/line-webhook"),
  "maintenance-repair-xinyue-mycar": require("../server-handlers/maintenance-repair-xinyue-mycar"),
  "maintenance-reset-current-accounting": require("../server-handlers/maintenance-reset-current-accounting"),
  "matching-vote-context": require("../server-handlers/matching-vote-context"),
  "personal-calendar-change-notify": require("../server-handlers/personal-calendar-change-notify"),
  "personal-calendar-feed": require("../server-handlers/personal-calendar-feed"),
  "personal-calendar-revoke": require("../server-handlers/personal-calendar-revoke"),
  "personal-calendar-subscribe": require("../server-handlers/personal-calendar-subscribe"),
  "play-history": require("../server-handlers/play-history"),
  "run-reminders": require("../server-handlers/run-reminders"),
  "setup-line-rich-menu": require("../server-handlers/setup-line-rich-menu"),
  "stored-value-admin-action": require("../server-handlers/stored-value-admin-action"),
  "stored-value-admin": require("../server-handlers/stored-value-admin"),
  "stored-value-member": require("../server-handlers/stored-value-member"),
  "studio-booking-action": require("../server-handlers/studio-booking-action"),
  "studio-matching-vote-context": require("../server-handlers/studio-matching-vote-context"),
  "studio-operations-context": require("../server-handlers/studio-operations-context"),
  "work-schedule-mine-identity": require("../server-handlers/work-schedule-mine-identity"),
  "work-schedule-read-view": require("../server-handlers/work-schedule-read-view"),
  "work-schedule-staff-confirmation": require("../server-handlers/work-schedule-staff-confirmation"),
  "work-schedule-staff-context": require("../server-handlers/work-schedule-staff-context")
});

module.exports = async function apiRouter(req, res) {
  const raw = req.query && req.query.__jly_route;
  const route = (Array.isArray(raw) ? raw.join("/") : String(raw || "")).replace(/^\/+|\/+$/g, "");
  if (req.query) delete req.query.__jly_route;
  const handler = handlers[route];
  if (!handler) {
    res.statusCode = 404;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "private, no-store");
    return res.end(JSON.stringify({ success: false, error: "api_route_not_found" }));
  }
  return handler(req, res);
};

module.exports.handlers = handlers;

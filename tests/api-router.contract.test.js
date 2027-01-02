"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "..");

test("single Hobby-safe API router preserves every existing public handler", () => {
  const handlers = fs.readdirSync(path.join(root, "server-handlers")).filter(file => file.endsWith(".js")).map(file => file.replace(/\.js$/, "")).sort();
  const router = require("../api/index");
  assert.deepEqual(Object.keys(router.handlers).sort(), handlers);
  const config = JSON.parse(fs.readFileSync(path.join(root, "vercel.json"), "utf8"));
  assert.equal(config.rewrites[0].source, "/api/:path*");
  assert.match(config.rewrites[0].destination, /\/api\/index/);
  assert.deepEqual(fs.readdirSync(path.join(root, "api")).filter(file => file.endsWith(".js")), ["index.js"]);
});

test("router rejects unknown paths without invoking a handler", async () => {
  const router = require("../api/index"), headers = {};
  const req = { query: { __jly_route: "not-a-real-route" } };
  const res = { statusCode: 0, setHeader(name, value) { headers[name] = value; }, end(value) { this.body = value; } };
  await router(req, res);
  assert.equal(res.statusCode, 404);
  assert.equal(JSON.parse(res.body).error, "api_route_not_found");
  assert.equal(req.query.__jly_route, undefined);
});

"use strict";

const http = require("node:http");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { assertEmulatorOnly } = require("../services/stored-value/firestore-adapter");

assertEmulatorOnly();
const admin = require("firebase-admin");
const app = admin.initializeApp({ projectId: "demo-jly-stored-value" });
const db = app.firestore();
const { COOKIE_NAME, createMemberSession } = require("../services/line/member-session");
const { membershipId } = require("../services/stored-value/access");
const studio = "kaiwei-private";
const profileId = "local-demo-owner";
const personId = "local-demo-customer";
const secret = randomBytes(32).toString("hex");
Object.assign(process.env, {
  LINE_CHANNEL_SECRET: secret,
  STORED_VALUE_ENABLED: "true",
  STORED_VALUE_MUTATIONS_ENABLED: "true",
  STORED_VALUE_TEST_MODE: "false",
  STORED_VALUE_ALLOWED_STUDIOS: studio,
  STORED_VALUE_STAFF_GRANTS: JSON.stringify([{
    studioId: studio, personId: profileId, lineUserId: "local-owner",
    permissions: ["stored_value.view", "stored_value.issue", "stored_value.charge", "stored_value.adjust", "stored_value.export"]
  }])
});

const handlers = {
  "/api/stored-value-admin": require("../server-handlers/stored-value-admin"),
  "/api/stored-value-admin-action": require("../server-handlers/stored-value-admin-action"),
  "/api/stored-value-member": require("../server-handlers/stored-value-member")
};
const pages = {
  owner: "/pages/studio-stored-value.html?studio=kaiwei-private",
  member: "/pages/studio-member-card.html?studio=kaiwei-private"
};
const files = {
  "/pages/studio-stored-value.html": "text/html",
  "/pages/studio-member-card.html": "text/html",
  "/css/style.css": "text/css",
  "/js/line.js": "application/javascript",
  "/js/stored-value-install.js": "application/javascript",
  "/js/stored-value-notifications.js": "application/javascript",
  "/assets/kaiwei-member-card.jpg": "image/jpeg",
  "/assets/stored-value-app-icon.svg": "image/svg+xml",
  "/pages/studio-member-card.webmanifest": "application/manifest+json",
  "/pages/studio-stored-value.webmanifest": "application/manifest+json"
};

async function seed() {
  await db.doc(`players/${personId}`).set({ displayName: "本地測試會員" });
  await db.doc(`studioMemberships/${membershipId(studio, profileId)}`).set({ studioId: studio, personId: profileId, roles: ["owner"], status: "active" });
  const { configureProgram } = require("../services/stored-value/commands");
  const { createFirestoreAdapter } = require("../services/stored-value/firestore-adapter");
  await configureProgram(createFirestoreAdapter(db), {
    studioId: studio, operationId: "local-demo-program", now: new Date().toISOString(),
    actor: { studioId: studio, personId: profileId, active: true, permissions: ["stored_value.issue"] },
    name: "凱崴私團本地測試方案", purchasePrice: 10000, initialCredit: 10000,
    discountBasisPoints: 9000, discountRoundingPolicy: "staff_confirmed_manual_amount",
    memberNumberPrefix: "KW", status: "active", businessRulesStatus: "confirmed"
  });
}

async function start() {
  if (process.env.GCLOUD_PROJECT !== "demo-jly-stored-value" || process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8180") {
    throw new Error("Start with npm run stored-value:local");
  }
  await seed();
  const resetToken = randomBytes(24).toString("hex");
  let resetting = false;
  let activeRequests = 0;
  http.createServer(async (req, res) => {
    try {
      if (req.headers.host !== "127.0.0.1:8280" ||
          (req.headers.origin && req.headers.origin !== "http://127.0.0.1:8280")) {
        res.writeHead(403).end();
        return;
      }
      const url = new URL(req.url, "http://127.0.0.1:8280");
      const role = url.searchParams.get("role");
      if (req.method === "POST" && url.pathname === "/reset-test-card") {
        if (url.searchParams.get("token") !== resetToken || req.headers.origin !== "http://127.0.0.1:8280") {
          res.writeHead(403).end();
          return;
        }
        if (resetting || activeRequests) {
          res.writeHead(409).end("有操作正在執行，請稍後再試。");
          return;
        }
        resetting = true;
        try {
          const reset = await fetch("http://127.0.0.1:8180/emulator/v1/projects/demo-jly-stored-value/databases/(default)/documents", { method: "DELETE" });
          if (!reset.ok) throw new Error("emulator_reset_failed");
          await seed();
          res.writeHead(303, { Location: "/" }).end();
        } finally {
          resetting = false;
        }
        return;
      }
      if (req.method === "GET" && url.pathname === "/session" && Object.hasOwn(pages, role)) {
        const actor = role === "owner" ? { profileId, lineUserId: "local-owner" } :
          { provisional: true, lineUserId: "local-customer", displayName: "本地測試會員" };
        res.writeHead(303, {
          Location: pages[role],
          "Set-Cookie": `${COOKIE_NAME}=${createMemberSession(actor, secret)}; Path=/; HttpOnly; SameSite=Strict`
        }).end();
        return;
      }
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
          '<h1>凱崴私團本地帳務驗收</h1><p>使用 Emulator 假資料與模擬登入。</p><p>開卡 Person ID：local-demo-customer</p><p><a href="/session?role=owner">以店員進入</a>｜<a href="/session?role=member">以會員進入</a></p>' +
          `<form method="post" action="/reset-test-card?token=${resetToken}" onsubmit="return confirm('刪除本地測試卡與所有測試交易？')"><button>刪除測試卡並重置</button></form>`);
        return;
      }
      if (Object.hasOwn(handlers, url.pathname)) {
        if (resetting) {
          res.writeHead(503).end();
          return;
        }
        activeRequests++;
        try {
        req.query = Object.fromEntries(url.searchParams);
        if (req.method === "POST") {
          let body = "";
          for await (const chunk of req) {
            body += chunk;
            if (body.length > 32768) throw new Error("body_too_large");
          }
          req.body = JSON.parse(body);
        }
        await handlers[url.pathname](req, res);
        } finally {
          activeRequests--;
        }
        return;
      }
      if (req.method === "GET" && Object.hasOwn(files, url.pathname)) {
        const data = await readFile(path.join(__dirname, "..", url.pathname));
        res.writeHead(200, { "Content-Type": files[url.pathname] + "; charset=utf-8" }).end(data);
        return;
      }
      res.writeHead(404).end();
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  }).listen(8280, "127.0.0.1", () => console.log("本地驗收：http://127.0.0.1:8280"));
}

start().catch(error => { console.error(error); process.exitCode = 1; });

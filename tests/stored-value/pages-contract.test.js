"use strict";const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),read=p=>fs.readFileSync(path.join(__dirname,"../..",p),"utf8");
test("Kaiwei is the first Studio entry, not a second platform",()=>assert.match(read("pages/studio-detail.html"),/studio-stored-value\.html\?studio=kaiwei-private/));
test("Kaiwei player and staff install manifests open their own Studio-scoped entry", () => {
  const ids = new Set();
  for (const name of ["studio-member-card", "studio-stored-value"]) {
    const manifest = JSON.parse(read(`pages/${name}.webmanifest`));
    assert.equal(manifest.start_url, `/pages/${name}.html?studio=kaiwei-private`);
    assert.equal(manifest.display, "standalone");
    assert.match(read(`pages/${name}.html`), /stored-value-install\.js/);
    ids.add(manifest.id);
  }
  assert.equal(ids.size, 2);
});
test("member card uses one Studio-scoped URL and unified API",()=>{const s=read("pages/studio-member-card.html");assert.match(s,/\/api\/stored-value-member/);assert.match(s,/get\('studio'\)/);assert.match(s,/studioId/);assert.match(s,/等待店家確認/);assert.doesNotMatch(s,/享 9 折|KW-8F42P7/);});
test("member card supports LINE login, application, claim, rebind and prepared transaction display",()=>{const s=read("pages/studio-member-card.html");assert.match(s,/JLYLineLogin\.start/);assert.match(s,/request_purchase/);assert.match(s,/action:'claim'/);assert.match(s,/action:'rebind'/);assert.match(s,/recentTransactions/);assert.match(s,/type:'transactions'/);});
test("Kaiwei member page displays the straightened card image above the live account fields", () => {
  const page = read("pages/studio-member-card.html");
  assert.match(page, /id="kaiweiCardArtwork"[^>]*>\s*<img[^>]*kaiwei-card-straight\.jpg[^>]*width="1000" height="638"[^>]*>\s*<\/div>\s*<h1 id="memberName"/);
  assert.match(page, /\.kaiwei-card-artwork img\{[^}]*width:100%;height:auto/);
  assert.match(page, /if\(studioId==='kaiwei-private'\) byId\('kaiweiCardArtwork'\)/);
  const artwork = fs.readFileSync(path.join(__dirname, "../../assets/kaiwei-member-card.jpg"));
  assert.equal(require("node:crypto").createHash("sha256").update(artwork).digest("hex"),
    "c4f9316476b6a0392fde68d1fe4f47f603d19154188317b0c55cb05a870ad599");
});
test("admin page scopes every request and mutation to the selected Studio",()=>{const s=read("pages/studio-stored-value.html");assert.match(s,/\/api\/stored-value-admin-action/);assert.match(s,/studioId/);assert.match(s,/configure_program/);assert.match(s,/approve_claim/);assert.match(s,/approve_debit_request/);assert.match(s,/action:"reverse"/);assert.match(s,/adminUrl\("daily"/);assert.doesNotMatch(s,/firebase\.firestore|\.collection\(/);assert.doesNotMatch(s,/凱崴私團|kaiwei-private|memberNumberPrefix:"KW"/);});
test("admin page includes payment references and guarded card status controls",()=>{const s=read("pages/studio-stored-value.html");assert.match(s,/id="reference"/);assert.match(s,/update_card_status/);assert.match(s,/永久關閉後不可恢復/);});
test("staff home defers operation forms and offers card actions after selecting a search result", () => {
  const page = read("pages/studio-stored-value.html");
  const [home, panels] = page.split('<div id="operationPanels" hidden>');
  assert.match(home, /id="overviewMembers"[\s\S]*id="pendingCount"[\s\S]*id="memberQuery"/);
  for (const id of ["issueName", "creditType", "originalPrice", "reverseAmount", "statusReason", "paymentAccountNumber"]) {
    assert.doesNotMatch(home, new RegExp(`id="${id}"`));
    assert.match(panels, new RegExp(`id="${id}"`));
  }
  assert.match(page, /if \(!selectedCard\) \{\s*findMember\(target\)/);
  assert.match(page, /openPanel\(memberSearch, title\)/);
  assert.match(page, /activePanel === memberSearch \? memberSearchHome : panels/);
  assert.doesNotMatch(page, /query\.focus\(|JSON\.stringify\(data\.result\)/);
  assert.match(page, /if \(!dialog.open\) dialog.showModal\(\)/);
});
test("staff direct link offers LINE login and returns to the same Studio ledger", () => {
  const page = read("pages/studio-stored-value.html");
  assert.match(page, /id="staffLineLogin" hidden/);
  assert.match(page, /error\.message !== "formal_line_login_required"/);
  assert.match(page, /JLYLineLogin\.start\(\{ returnPath: "\/pages\/studio-stored-value\.html\?studio=" \+ encodeURIComponent\(studioId\)/);
  assert.match(page, /loadProgram\(\)\.then\(allowed => \{\s*if \(allowed\) return Promise\.all/);
});
test("staff opens a paginated member list and selects the original debit for refunds", () => {
  const page = read("pages/studio-stored-value.html");
  assert.match(page, /openPanel\(memberSearch, title\);\s*if \(!hasSearched\)[\s\S]*?loadCards\(\)/);
  assert.match(page, /content\.replaceChildren\(out, panel\)/);
  assert.match(page, /id="transactionId" type="hidden"/);
  assert.match(page, /refundOnly && !refundable/);
  assert.match(page, /chooseRefund\(item\.cardId, item\.operationId/);
  assert.match(page, /quote\.remaining <= 0/);
  assert.match(page, /item\.refundableAmount > 0/);
  assert.match(page, /if \(refundable\) line\.append/);
});

test("staff opens Studio-wide history by default and can filter to one member", () => {
  const page = read("pages/studio-stored-value.html");
  assert.match(page, /byId\("allTransactions"\).onclick = openAllTransactions/);
  assert.match(page, /loadCardTransactions\(null, panel, false\)/);
  assert.match(page, /findMember\("history"\)/);
  const indexes = JSON.parse(read("firestore.indexes.json")).indexes;
  assert.ok(indexes.some(index => index.collectionGroup === "storedValueAdminTransactionViews"
    && index.fields.map(field => field.fieldPath).join(",") === "studioId,createdAt,operationId"));
});
test("player can collapse localized history and view only pending applications", () => {
  const page = read("pages/studio-member-card.html");
  assert.match(page, /<details[^>]*id="historyPanel"/);
  assert.match(page, /purchase_reversal_credit:'消費退款'/);
  assert.match(page, /items\.filter\(item => item\.status === 'pending'\)/);
});
test("mark-all notification writes are bounded and use the signed member audience", async () => {
  const notifications = require("../../services/stored-value/notifications");
  const clauses = [], updates = [];
  const query = {
    where(...clause) { clauses.push(clause); return this; },
    limit(value) { assert.equal(value, 100); return this; }
  };
  const db = {
    collection(name) { assert.equal(name, "storedValueNotificationOutbox"); return query; },
    runTransaction: fn => fn({
      async get(value) { assert.equal(value, query); return { docs: [{ ref: "notice" }], size: 1 }; },
      update(ref, patch) { updates.push([ref, patch]); }
    })
  };
  const now = "2027-01-01T00:00:00.000Z";
  assert.deepEqual(await notifications.markAllRead(db, "kaiwei-private", "U-demo", now), { marked: 1 });
  assert.deepEqual(clauses, [
    ["studioId", "==", "kaiwei-private"],
    ["audience", "==", require("../../services/stored-value/model").lineKey("kaiwei-private", "U-demo")],
    ["readAt", "==", null]
  ]);
  assert.deepEqual(updates, [["notice", { readAt: now }]]);
});
test("debit requests carry Taiwan session start time to staff review", () => {
  const player = read("pages/studio-member-card.html");
  assert.match(player, /id="debitSessionStart" type="datetime-local"/);
  assert.match(player, /debitSessionStart'\)\.value \+ '\+08:00'/);
  assert.match(player, /找不到場次？手動輸入/);
  assert.match(read("server-handlers/stored-value-member.js"), /sessionStartsAt: body.sessionStartsAt/);
  assert.match(read("services/stored-value/requests.js"), /sessionStartsAt: startsAt/);
  assert.match(read("pages/studio-stored-value.html"), /session.textContent = debitSessionLabel\(detail\)/);
});
test("bulk debit sessions keep same-day showtimes separate and reject duplicate rows", async () => {
  const { dayPath, importSessions } = require("../../services/stored-value/debit-sessions");
  const saved = new Map();
  const db = { transact: callback => callback({
    get: async key => saved.get(key), set: (key, value) => saved.set(key, value)
  }) };
  const studio = "kaiwei-private", date = "2027-01-01";
  const morning = { date, time:"09:00", title:"溫床", originalPrice:1000, headcount:6 };
  const evening = { ...morning, time:"19:00", originalPrice:1200 };
  const actor = { personId:"test-staff" }, now = "2027-01-01T00:00:00.000Z";
  await importSessions(db, studio, [evening, morning], actor, now);
  assert.deepEqual(saved.get(dayPath(studio, date)).sessions.map(item => [item.time, item.originalPrice]), [
    ["09:00", 1000], ["19:00", 1200]
  ]);
  assert.equal(saved.get(dayPath(studio, date)).sessions[1].startsAt, "2027-01-01T11:00:00.000Z");
  await assert.rejects(importSessions(db, studio, [morning, morning], actor, now), /stored_value_session_duplicate/);
  await importSessions(db, studio, [{ ...evening, originalPrice:1300 }], actor, now);
  assert.equal(saved.get(dayPath(studio, date)).sessions[1].originalPrice, 1300);
  assert.equal(saved.get(dayPath(studio, date)).sessions[1].headcount, 6);
  await assert.rejects(importSessions(db, studio, [{ ...morning, headcount:0 }], actor, now), /stored_value_session_headcount_invalid/);
  assert.throws(() => dayPath(studio, "2027-02-30"), /stored_value_session_date_invalid/);
});
test("assigned host can submit calculated settlement but staff confirmation requires approved card debits", async () => {
  const sessions = require("../../services/stored-value/debit-sessions");
  const studio = "kaiwei-private", date = "2027-01-01", now = "2027-01-01T11:00:00.000Z";
  const docs = new Map();
  const db = { transact: async callback => callback({
    get: async key => docs.get(key),
    set: (key, value) => docs.set(key, value)
  }) };
  const actor = { personId: "owner" }, hostPersonId = "shift-host";
  await sessions.importSessions(db, studio, [{ date, time:"19:00", title:"溫床", originalPrice:1000 }], actor, now);
  const [session] = docs.get(sessions.dayPath(studio, date)).sessions;
  const sessionId = session.id, path = sessions.settlementPath(studio, sessionId);
  await sessions.configureSettlement(db, studio, { date, sessionId, headcount:6, hostPersonId, actor, now });
  const requests = ["first", "second"];
  docs.get(path).requestIds = requests;
  for (const id of requests) docs.set("storedValueDebitRequests/" + id,
    { id, studioId:studio, sessionId, originalPrice:1000, quotedAmount:900, status:"pending" });
  assert.deepEqual(docs.get(sessions.hostDayPath(studio, date, hostPersonId)).items.map(item => item.id), [sessionId]);
  await assert.rejects(sessions.settlementView(db, studio, date, sessionId, "another-host"), /stored_value_host_access_denied/);
  const view = await sessions.settlementView(db, studio, date, sessionId, hostPersonId);
  assert.equal(view.otherExpected, 4000);
  assert.equal(view.cardTotal, 1800);
  assert.equal(view.cardCount, 2);
  assert.equal(view.approvedCardCount, 0);
  assert.equal(view.cards.length, 2);
  const payload = { date, sessionId, hostPersonId, cashReceived:3800, transferReceived:0, cashCount:4, transferCount:0, now };
  await assert.rejects(sessions.submitSettlement(db, studio, payload), /stored_value_settlement_difference_reason_required/);
  await sessions.submitSettlement(db, studio, { ...payload, adjustments:[{player:"第 4 位", amount:-200, reason:"補償"}] });
  assert.equal(docs.get(path).report.otherExpected, 3800);
  await assert.rejects(sessions.confirmSettlement(db, studio, { date, sessionId, actor, now }), /stored_value_session_debits_pending/);
  for (const id of requests) Object.assign(docs.get("storedValueDebitRequests/" + id), {status:"approved", amount:900});
  assert.equal((await sessions.confirmSettlement(db, studio, { date, sessionId, actor, now })).status, "settled");
  assert.equal(docs.get(path).report.cardTotal, 1800);
  assert.equal((await sessions.confirmSettlement(db, studio, { date, sessionId, actor, now })).idempotent, true);
});
test("host settlement has a separate staff entry and is absent from the member card", () => {
  assert.doesNotMatch(read("pages/studio-member-card.html"), /hostSettlementPanel|submit_host_settlement/);
  const host = read("pages/studio-stored-value-host.html");
  assert.match(host, /purpose:'stored_value_staff'/);
  assert.match(host, /returnPath:'\/pages\/studio-stored-value-host\.html\?studio='/);
  assert.match(host, /submit_host_settlement/);
  assert.match(read("pages/studio-stored-value.html"), /copyHostSettlementLink/);
});
test("calendar bulk creation applies multiple times but sends only checked sessions", () => {
  const page = read("pages/studio-stored-value.html");
  assert.match(page, /dates\.flatMap\(date => times\.map/);
  assert.match(page, /const selectedImportSessions = new Set\(\)/);
  assert.match(page, /importPreview\.filter\(row => selectedImportSessions\.has\(sessionKey\(row\)\)\)/);
  assert.match(page, /action:"import_debit_sessions", rows/);
});
test("hosts can be left unassigned on import and later assigned only to selected sessions", async () => {
  const S = require("../../services/stored-value/debit-sessions");
  const docs = new Map();
  const db = { transact: callback => callback({
    get: async key => docs.get(key), set: (key, value) => docs.set(key, value)
  }) };
  const studio = "kaiwei-private", date = "2027-01-01", now = "2027-01-01T00:00:00.000Z";
  const actor = { personId: "owner" };
  const morning = { date, time:"09:00", title:"溫床", originalPrice:1200, headcount:6 };
  await S.importSessions(db, studio, [morning, { ...morning, time:"19:00" }], actor, now);
  const [first, second] = docs.get(S.dayPath(studio, date)).sessions;
  assert.equal(docs.has(S.settlementPath(studio, first.id)), false);
  await S.assignSessions(db, studio, { rows:[{date, sessionId:first.id}], hostPersonId:"host-a", actor, now });
  assert.equal(docs.get(S.settlementPath(studio, first.id)).headcount, 6);
  assert.equal(docs.has(S.settlementPath(studio, second.id)), false);
  await S.assignSessions(db, studio, { rows:[{date, sessionId:first.id}], hostPersonId:"host-b", actor, now });
  assert.deepEqual(docs.get(S.hostDayPath(studio, date, "host-a")).items, []);
  assert.deepEqual(docs.get(S.hostDayPath(studio, date, "host-b")).items.map(item => item.id), [first.id]);
  await S.importSessions(db, studio, [{ ...morning, time:"15:00" }], actor, now, "host-b");
  assert.deepEqual(docs.get(S.hostDayPath(studio, date, "host-b")).items.map(item => item.time), ["09:00", "15:00"]);
});
test("settlement loads multiple dates and keeps each selected session's own date", () => {
  const page = read("pages/studio-stored-value.html");
  assert.match(page, /JLYWorkScheduleDatePicker\.mount\(settlementDate\)/);
  assert.match(page, /adminUrl\("settlement_batch_sessions", \{ dates: dates\.join/);
  assert.match(page, /option\.dataset\.date = item\.date/);
  assert.match(page, /date: settlementSession\.selectedOptions\[0\]\?\.dataset\.date/);
  assert.match(page, /showExistingSessionsForAssignment\(loadedSettlementSessions\)/);
});

test("staff navigation keeps batch scene management out of settings and advanced settlement independently gated", () => {
  const page = read("pages/studio-stored-value.html");
  const scene = page.slice(page.indexOf('<section id="settlementPanel"'), page.indexOf('<section id="settingsPanel"'));
  const settings = page.slice(page.indexOf('<section id="settingsPanel"'), page.indexOf('<section class="panel"><h2>', page.indexOf('<section id="settingsPanel"')));
  assert.match(scene, /id="debitSessionImportPanel"/);
  assert.match(scene, /id="advancedSettlementControls" hidden[\s\S]*id="copyHostSettlementLink"[\s\S]*id="confirmSettlement"/);
  for (const id of ["debitBatchDates", "loadDebitBatchExisting", "debitBatchHostPanel", "importDebitSessions"]) {
    assert.match(scene, new RegExp('id="' + id + '"'));
    assert.equal(page.split('id="' + id + '"').length, 2);
  }
  assert.doesNotMatch(settings, /debitSessionImportPanel|openDebitBatch|staffPermissionsLink|backToStudio/);
  assert.doesNotMatch(page, /staffPermissionsLink|backToStudio|studio-staff\.html|studio-detail\.html/);
  assert.match(page, /byId\("openSettlement"\)\.hidden = false/);
  assert.match(page, /byId\("advancedSettlementControls"\)\.hidden = !advancedSettlementEnabled/);
  assert.match(page, /byId\("openSettlement"\)\.onclick = \(\) => openPanel\(byId\("settlementPanel"\), "場次管理"\)/);
  assert.match(page, /openDebitBatch\(\);\s*showExistingSessionsForAssignment\(loadedSettlementSessions\)/);
  assert.match(page, /id="copyMemberLink"/);
  assert.match(page, /id="manualDebitPassword"/);
  assert.match(page, /id="paymentAccountNumber"/);
});

test("scene shortcut is visible after authorized basic login and hides advanced operations unless enabled", async () => {
  const page = read("pages/studio-stored-value.html");
  const start = page.indexOf("  let advancedSettlementEnabled = false;");
  const end = page.indexOf('  byId("staffLineLogin").onclick =', start);
  assert.ok(start >= 0 && end > start);
  const elements = new Map();
  const byId = id => {
    if (!elements.has(id)) elements.set(id, { hidden:true, textContent:"", value:"" });
    return elements.get(id);
  };
  let advancedEnabled = false, denied = false;
  const sandbox = {
    byId, fillProgram() {}, updateDiscountPreview() {}, adminUrl: type => type,
    request: async type => {
      assert.equal(type, "program");
      if (denied) throw new Error("formal_line_login_required");
      return { program:{ pendingSettlementCount:2 }, advancedEnabled, testMode:false };
    }
  };
  const activate = require("node:vm").runInNewContext(page.slice(start,end) + "\nloadProgram;", sandbox);
  assert.equal(await activate(), true);
  assert.equal(byId("openSettlement").hidden, false);
  assert.equal(byId("openSettlement").textContent, "場次管理 ›");
  assert.equal(byId("advancedSettlementControls").hidden, true);
  advancedEnabled = true;
  assert.equal(await activate(), true);
  assert.equal(byId("openSettlement").textContent, "場次管理｜待核銷 2 ›");
  assert.equal(byId("advancedSettlementControls").hidden, false);
  denied = true;
  assert.equal(await activate(), false);
  assert.equal(byId("openSettlement").hidden, true);
  assert.equal(byId("advancedSettlementControls").hidden, true);
  assert.equal(byId("staffLineLogin").hidden, false);
});

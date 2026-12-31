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
test("member card uses one Studio-scoped URL and unified API",()=>{const s=read("pages/studio-member-card.html");assert.match(s,/\/api\/stored-value-member/);assert.match(s,/get\('studio'\)/);assert.match(s,/studioId/);assert.match(s,/等待店家確認/);assert.doesNotMatch(s,/凱崴私團|享 9 折|KW-8F42P7/);});
test("member card supports LINE login, application, claim, rebind and prepared transaction display",()=>{const s=read("pages/studio-member-card.html");assert.match(s,/JLYLineLogin\.start/);assert.match(s,/request_purchase/);assert.match(s,/action:'claim'/);assert.match(s,/action:'rebind'/);assert.match(s,/recentTransactions/);assert.match(s,/type:'transactions'/);assert.match(s,/official-asset-pending/);});
test("admin page scopes every request and mutation to the selected Studio",()=>{const s=read("pages/studio-stored-value.html");assert.match(s,/\/api\/stored-value-admin-action/);assert.match(s,/studioId/);assert.match(s,/configure_program/);assert.match(s,/approve_claim/);assert.match(s,/approve_debit_request/);assert.match(s,/action:"reverse"/);assert.match(s,/adminUrl\("daily"/);assert.doesNotMatch(s,/firebase\.firestore|\.collection\(/);assert.doesNotMatch(s,/凱崴私團|kaiwei-private|memberNumberPrefix:"KW"/);});
test("admin page includes payment references and guarded card status controls",()=>{const s=read("pages/studio-stored-value.html");assert.match(s,/id="reference"/);assert.match(s,/update_card_status/);assert.match(s,/永久關閉後不可恢復/);});
test("staff direct link offers LINE login and returns to the same Studio ledger", () => {
  const page = read("pages/studio-stored-value.html");
  assert.match(page, /id="staffLineLogin" hidden/);
  assert.match(page, /error\.message !== "formal_line_login_required"/);
  assert.match(page, /JLYLineLogin\.start\(\{ returnPath: "\/pages\/studio-stored-value\.html\?studio=" \+ encodeURIComponent\(studioId\)/);
  assert.match(page, /loadProgram\(\)\.then\(allowed => \{\s*if \(allowed\) return Promise\.all/);
});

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

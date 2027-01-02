"use strict";

const { createHash } = require("node:crypto");
const M = require("./model");
const Commands = require("./commands");

function dayPath(studioId, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "") ||
      new Date(date + "T00:00:00Z").toJSON()?.slice(0, 10) !== date) {
    M.fail("stored_value_session_date_invalid");
  }
  return "storedValuePrograms/" + M.auditKey("debit-session-day", studioId, date);
}

function normalizeSession(studioId, row) {
  const date = String(row?.date || "");
  dayPath(studioId, date);
  const time = String(row?.time || "");
  const title = String(row?.title || "").trim();
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) || !title || title.length > 160) {
    M.fail("stored_value_session_invalid");
  }
  const originalPrice = row.originalPrice ?? null;
  if (originalPrice !== null) M.money(originalPrice, { positive: true });
  const startsAt = new Date(date + "T" + time + ":00+08:00").toISOString();
  const endsAt = row.endsAt == null ? null : M.isoDate(row.endsAt);
  if (endsAt && (Date.parse(endsAt) <= Date.parse(startsAt) ||
      Date.parse(endsAt) - Date.parse(startsAt) > 86400000)) M.fail("stored_value_session_end_invalid");
  const headcount = row.headcount;
  if (headcount != null) {
    if (!Number.isSafeInteger(headcount) || headcount < 1 || headcount > 100) M.fail("stored_value_session_headcount_invalid");
    if (originalPrice !== null) M.money(headcount * originalPrice, { positive: true });
  }
  return {
    id: createHash("sha256").update(JSON.stringify([studioId, date, time, title.normalize("NFKC").toLowerCase()])).digest("hex"),
    date, time, title, originalPrice, ...(headcount == null ? {} : { headcount }),
    startsAt, ...(endsAt ? { endsAt } : {})
  };
}

function dateOffset(date, offset) {
  const instant = new Date(date + "T00:00:00Z");
  instant.setUTCDate(instant.getUTCDate() + offset);
  return instant.toISOString().slice(0, 10);
}

async function importSessions(db, studioId, rows, actor, now, hostPersonId = null, acceptOverlap = false) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 200) M.fail("stored_value_session_import_limit");
  const days = new Map();
  for (const row of rows) {
    const session = normalizeSession(studioId, row);
    const key = dayPath(studioId, session.date);
    if (!days.has(key)) days.set(key, new Map());
    const sessions = days.get(key);
    if (sessions.has(session.id)) M.fail("stored_value_session_duplicate");
    sessions.set(session.id, session);
  }
  return db.transact(async tx => {
    const [existing, configured] = await Promise.all([
      Promise.all([...days.keys()].map(key => tx.get(key))),
      Promise.all([...days.values()].flatMap(sessions => [...sessions.values()].map(async session => ({
        session, settlement: await tx.get(settlementPath(studioId, session.id))
      }))))
    ]);
    for (const { session, settlement } of configured) {
      if (session.headcount != null && settlement?.headcount != null && session.headcount !== settlement.headcount) {
        M.fail("stored_value_session_headcount_configured");
      }
      if (session.originalPrice != null && settlement?.configuredPrice != null && settlement.configuredPrice !== session.originalPrice) {
        M.fail("stored_value_session_price_changed");
      }
    }
    const incoming = configured.map(({ session }) => session);
    if (!acceptOverlap && incoming.some(session => session.endsAt)) {
      const adjacent = new Set(incoming.flatMap(({ date }) => [-1, 1].map(offset => dayPath(studioId, dateOffset(date, offset)))));
      for (const key of days.keys()) adjacent.delete(key);
      const neighbors = await Promise.all([...adjacent].map(key => tx.get(key)));
      const incomingIds = new Set(incoming.map(session => session.id));
      const candidates = [...incoming, ...[...existing, ...neighbors]
        .filter(day => day?.studioId === studioId)
        .flatMap(day => day.sessions.filter(session => !incomingIds.has(session.id)))];
      const conflicts = [];
      for (const session of incoming) {
        if (!session.endsAt) continue;
        for (const other of candidates) {
          if (session.id === other.id || other.status === "cancelled" || !other.endsAt) continue;
          if (Date.parse(session.startsAt) < Date.parse(other.endsAt) && Date.parse(other.startsAt) < Date.parse(session.endsAt)) {
            conflicts.push({ date: session.date, time: session.time, title: session.title,
              otherDate: other.date, otherTime: other.time, otherTitle: other.title });
            if (conflicts.length === 10) return { conflicts };
          }
        }
      }
      if (conflicts.length) return { conflicts };
    }
    const priorById = new Map(existing.flatMap(day => (day?.sessions || []).map(item => [item.id, item])));
    const assignable = configured.filter(({session}) => {
      const prior = priorById.get(session.id);
      return prior?.status !== "cancelled" && !prior?.titleEditedAt;
    });
    const assignments = hostPersonId ? await prepareAssignments(tx, studioId, assignable, hostPersonId, actor, now) : [];
    if (assignments.length + days.size > 499) M.fail("stored_value_session_import_limit");
    let index = 0;
    for (const [key, imported] of days) {
      const day = existing[index++];
      if (day && day.studioId !== studioId) M.fail("stored_value_scope_invalid");
      const combined = new Map((day?.sessions || []).map(session => [session.id, session]));
      for (const [id, session] of imported) {
        const prior = combined.get(id);
        if (prior?.status === "cancelled" || prior?.titleEditedAt) continue;
        combined.set(id, { ...prior, ...session, originalPrice: session.originalPrice ?? prior?.originalPrice ?? null });
      }
      if (combined.size > 200) M.fail("stored_value_session_import_limit");
      tx.set(key, { studioId, date: imported.values().next().value.date,
        sessions: [...combined.values()].sort((a, b) => a.time.localeCompare(b.time)),
        updatedBy: actor.personId, updatedAt: now });
    }
    for (const [path, value] of assignments) tx.set(path, value);
    return { imported: rows.length };
  });
}

async function updateSessions(db, studioId, { rows, title, originalPrice, cancel, actor, now }) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 200) M.fail("stored_value_session_import_limit");
  const paths = [...new Set(rows.map(row => dayPath(studioId, row.date)))];
  const nextTitle = typeof title === "string" ? title.trim() : null;
  if (nextTitle !== null && (!nextTitle || nextTitle.length > 160 || rows.length !== 1)) M.fail("stored_value_session_invalid");
  if (originalPrice != null) M.money(originalPrice, { positive: true });
  return db.transact(async tx => {
    const days = new Map(await Promise.all(paths.map(async path => [path, await tx.get(path)])));
    const changes = await Promise.all(rows.map(async ({ date, sessionId }) => {
      const day = days.get(dayPath(studioId, date));
      const session = day?.studioId === studioId && day.sessions.find(item => item.id === sessionId);
      if (!session || session.status === "cancelled") M.fail("stored_value_session_missing");
      const settlement = await tx.get(settlementPath(studioId, sessionId));
      if (settlement?.debitOpen === true) M.fail("stored_value_session_close_intake_required");
      if (settlement?.report?.status) M.fail("stored_value_session_already_submitted");
      if (!cancel && originalPrice != null && session.headcount != null) M.money(originalPrice * session.headcount, { positive: true });
      const next = { ...session, ...(nextTitle === null ? {} : { title: nextTitle, titleEditedAt: now }),
        ...(originalPrice == null ? {} : { originalPrice }), ...(cancel ? { status: "cancelled" } : {}) };
      return { day, session, next, settlement };
    }));
    const hostViews = new Map();
    for (const { day, session, next, settlement } of changes) {
      day.sessions = day.sessions.map(item => item.id === session.id ? next : item);
      if (!settlement?.hostPersonId) continue;
      const path = hostDayPath(studioId, session.date, settlement.hostPersonId);
      if (!hostViews.has(path)) hostViews.set(path, await tx.get(path));
      const view = hostViews.get(path);
      if (view) view.items = view.items.flatMap(item => item.id !== session.id ? [item] : cancel ? [] : [next]);
    }
    const settlementWrites = originalPrice != null && !cancel ? changes.filter(change => change.settlement?.hostPersonId).length : 0;
    if (paths.length + hostViews.size + settlementWrites > 499) M.fail("stored_value_session_import_limit");
    for (const { session, settlement } of changes) {
      if (settlement?.hostPersonId && originalPrice != null && !cancel) {
        tx.set(settlementPath(studioId, session.id), { ...settlement, configuredPrice: originalPrice });
      }
    }
    for (const [path, view] of hostViews) if (view) tx.set(path, view);
    for (const [path, day] of days) tx.set(path, { ...day, updatedBy: actor.personId, updatedAt: now });
    return { updated: rows.length };
  });
}

module.exports = { dayPath, importSessions, updateSessions };

function settlementPath(studioId, sessionId) {
  if (!/^[a-f0-9]{64}$/.test(sessionId || "")) M.fail("stored_value_session_invalid");
  return "storedValuePrograms/" + M.auditKey("debit-session-settlement", studioId, sessionId);
}

async function readSession(tx, studioId, date, sessionId) {
  const day = await tx.get(dayPath(studioId, date));
  const session = day?.studioId === studioId && day.sessions.find(item => item.id === sessionId);
  if (!session) M.fail("stored_value_session_missing");
  return session;
}

function hostDayPath(studioId, date, hostPersonId) {
  dayPath(studioId, date);
  const key = createHash("sha256").update(JSON.stringify([studioId, date, hostPersonId])).digest("hex");
  return "storedValuePrograms/" + M.auditKey("debit-host-day", studioId, key);
}

async function prepareAssignments(tx, studioId, configured, hostPersonId, actor, now) {
  const hostDays = new Map(), writes = [];
  for (const { session, settlement } of configured) {
    if (session.status === "cancelled") M.fail("stored_value_session_cancelled");
    if (settlement?.report?.status) M.fail("stored_value_session_already_submitted");
    if (settlement?.debitOpen === true) M.fail("stored_value_session_close_intake_required");
    if (settlement && settlement.studioId !== studioId) M.fail("stored_value_scope_invalid");
    const headcount = settlement?.headcount ?? session.headcount;
    if (!Number.isSafeInteger(headcount) || headcount < 1 || headcount > 100) {
      M.fail("stored_value_session_headcount_invalid");
    }
    const path = hostDayPath(studioId, session.date, hostPersonId);
    hostDays.set(path, { date: session.date, personId: hostPersonId });
    if (settlement?.hostPersonId && settlement.hostPersonId !== hostPersonId) {
      const oldPath = hostDayPath(studioId, session.date, settlement.hostPersonId);
      hostDays.set(oldPath, { date: session.date, personId: settlement.hostPersonId });
    }
    writes.push([settlementPath(studioId, session.id), { ...settlement, studioId, sessionId: session.id,
      date: session.date, headcount, hostPersonId, configuredPrice: session.originalPrice,
      configuredBy: actor.personId, configuredAt: now }]);
  }
  const views = new Map(await Promise.all([...hostDays].map(async ([path, { date, personId }]) => {
    const current = await tx.get(path);
    return [path, { studioId, hostPersonId: personId, date, items: current?.items || [] }];
  })));
  for (const { session, settlement } of configured) {
    if (settlement?.hostPersonId && settlement.hostPersonId !== hostPersonId) {
      const old = views.get(hostDayPath(studioId, session.date, settlement.hostPersonId));
      old.items = old.items.filter(item => item.id !== session.id);
    }
    const next = views.get(hostDayPath(studioId, session.date, hostPersonId));
    next.items = [...next.items.filter(item => item.id !== session.id), session].sort((a, b) => a.time.localeCompare(b.time));
  }
  return [...writes, ...views];
}

async function assignSessions(db, studioId, { rows, hostPersonId, actor, now }) {
  if (!hostPersonId || !Array.isArray(rows) || !rows.length || rows.length > 200 ||
      new Set(rows.map(row => row?.sessionId)).size !== rows.length) M.fail("stored_value_session_import_limit");
  return db.transact(async tx => {
    const dayReads = new Map();
    const configured = await Promise.all(rows.map(async ({ date, sessionId }) => {
      const key = dayPath(studioId, date);
      if (!dayReads.has(key)) dayReads.set(key, tx.get(key));
      const [day, settlement] = await Promise.all([dayReads.get(key), tx.get(settlementPath(studioId, sessionId))]);
      const session = day?.studioId === studioId && day.sessions.find(item => item.id === sessionId);
      if (!session) M.fail("stored_value_session_missing");
      return { session, settlement };
    }));
    const writes = await prepareAssignments(tx, studioId, configured, hostPersonId, actor, now);
    if (writes.length > 499) M.fail("stored_value_session_import_limit");
    for (const [path, value] of writes) tx.set(path, value);
    return { assigned: rows.length };
  });
}

async function configureSettlement(db, studioId, { date, sessionId, headcount, hostPersonId, actor, now }) {
  if (!Number.isSafeInteger(headcount) || headcount < 1 || headcount > 100 || !hostPersonId) {
    M.fail("stored_value_session_configuration_invalid");
  }
  return db.transact(async tx => {
    const path = settlementPath(studioId, sessionId);
    const [session, current] = await Promise.all([readSession(tx, studioId, date, sessionId), tx.get(path)]);
    if (current?.report?.status) M.fail("stored_value_session_already_submitted");
    if (current?.requestIds?.length && current.configuredPrice != null && current.configuredPrice !== session.originalPrice) {
      M.fail("stored_value_session_price_changed");
    }
    const writes = await prepareAssignments(tx, studioId, [{ session, settlement: { ...current, studioId, headcount } }],
      hostPersonId, actor, now);
    for (const [target, data] of writes) tx.set(target, data);
    return { sessionId };
  });
}

async function loadSettlement(tx, studioId, date, sessionId, hostPersonId = null) {
  const path = settlementPath(studioId, sessionId);
  const [session, current] = await Promise.all([readSession(tx, studioId, date, sessionId), tx.get(path)]);
  if (!current?.hostPersonId || current.studioId !== studioId ||
      (hostPersonId !== null && current.hostPersonId !== hostPersonId)) M.fail("stored_value_host_access_denied");
  const rows = (await Promise.all((current.requestIds || []).map(id => tx.get("storedValueDebitRequests/" + id))))
    .filter(row => row && row.studioId === studioId && row.sessionId === sessionId);
  return { path, session, current, rows };
}

async function setSessionIntake(db, studioId, { date, sessionId, hostPersonId, open, now, allowTestDates = false, originalPrice }) {
  if (typeof open !== "boolean") M.fail("stored_value_session_intake_invalid");
  if (open && !allowTestDates && date !== M.taipeiDate(now)) M.fail("stored_value_session_intake_not_today");
  return db.transact(async tx => {
    const dayKey = dayPath(studioId, date);
    const key = settlementPath(studioId, sessionId);
    const [day, settlement] = await Promise.all([tx.get(dayKey), tx.get(key)]);
    const session = day?.studioId === studioId && day.sessions.find(item => item.id === sessionId);
    if (settlement?.studioId !== studioId || settlement.hostPersonId !== hostPersonId ||
        settlement.date !== date) M.fail("stored_value_host_access_denied");
    if (!session) M.fail("stored_value_session_missing");
    if (session.status === "cancelled") M.fail("stored_value_session_cancelled");
    if (settlement.report?.status) M.fail("stored_value_session_already_submitted");
    const needsPrice = open && session.originalPrice == null;
    if (needsPrice && originalPrice == null) M.fail("stored_value_session_intake_unpriced");
    if (needsPrice) M.money(M.money(originalPrice, {positive:true}) * settlement.headcount, {positive:true});
    if (originalPrice != null && !needsPrice && originalPrice !== session.originalPrice) M.fail("stored_value_session_price_changed");
    const price = needsPrice ? originalPrice : session.originalPrice;
    tx.set(dayKey, { ...day, sessions: day.sessions.map(item => item.id === sessionId ? { ...item, originalPrice: price ?? null, debitOpen: open } : item) });
    tx.set(key, { ...settlement, ...(needsPrice ? {configuredPrice: price, priceSetBy:hostPersonId, priceSetAt:now} : {}), debitOpen: open, intakeUpdatedAt: now });
    return { open };
  });
}

function summarizeSettlement(current, rows) {
  const cards = rows.filter(row => ["pending", "approved"].includes(row.status)).map(row => ({
    requestId: row.id, holderName: row.holderName || "會員", memberNumber: row.memberNumber || "",
    amount: row.sessionPayment?.card ?? (row.status === "approved" ? row.amount : row.quotedAmount),
    originalPrice: row.originalPrice, status: row.status, entryMethod: row.entryMethod || "listed", payment: row.sessionPayment || null, checked: row.hostChecked === true
  }));
  const otherCount = current.headcount - cards.length;
  if (otherCount < 0) M.fail("stored_value_session_headcount_exceeded");
  return { cards, otherCount, otherExpected: M.money(otherCount * current.configuredPrice),
    cardTotal: cards.some(card => card.amount == null) ? null : M.money(cards.reduce((sum, card) => sum + card.amount, 0)) };
}

function settlementView(db, studioId, date, sessionId, hostPersonId = null) {
  return db.transact(async tx => {
    const { session, current, rows } = await loadSettlement(tx, studioId, date, sessionId, hostPersonId);
    const { cards, ...totals } = summarizeSettlement(current, rows);
    return { session, debitOpen: current.debitOpen === true && session.debitOpen === true, headcount: current.headcount, report: current.report || null, ...totals,
      cardCount: cards.length, approvedCardCount: cards.filter(card => card.status === "approved").length,
      cards };
  });
}

async function checkSessionPayment(db, studioId, {date, sessionId, hostPersonId, requestId, checked, now}) {
  if (typeof checked !== "boolean") M.fail("stored_value_session_payment_invalid");
  return db.transact(async tx => {
    const {current, rows} = await loadSettlement(tx, studioId, date, sessionId, hostPersonId);
    const row = rows.find(item => item.id === requestId);
    if (current.report?.status || !row?.sessionPayment || row.status !== "pending") M.fail("stored_value_session_payment_invalid");
    tx.set("storedValueDebitRequests/" + requestId, { ...row, hostChecked: checked, hostCheckedAt: checked ? now : null });
    return { checked };
  });
}

async function submitSettlement(db, studioId, { date, sessionId, hostPersonId, cashReceived, transferReceived, cashCount, transferCount, adjustments = [], differenceReason, now }) {
  M.money(cashReceived); M.money(transferReceived);
  M.money(cashCount); M.money(transferCount);
  if (!Array.isArray(adjustments) || adjustments.length > 100) M.fail("stored_value_settlement_adjustment_invalid");
  const normalized = adjustments.map(row => {
    const player = String(row?.player || "").trim().slice(0, 80);
    const reason = String(row?.reason || "").trim().slice(0, 160);
    if (!player || !reason || !Number.isSafeInteger(row.amount) || row.amount === 0) M.fail("stored_value_settlement_adjustment_invalid");
    return { player, reason, amount: row.amount };
  });
  return db.transact(async tx => {
    const { path, current, rows } = await loadSettlement(tx, studioId, date, sessionId, hostPersonId);
    if (current.report?.status) M.fail("stored_value_session_already_submitted");
    if (current.debitOpen === true) M.fail("stored_value_session_close_intake_required");
    const totals = summarizeSettlement(current, rows);
    const adjustmentTotal = normalized.reduce((sum, row) => sum + row.amount, 0);
    if (totals.cards.some(card => card.payment && !card.checked && card.status === "pending")) M.fail("stored_value_session_unchecked");
    const payments = totals.cards.flatMap(card => card.payment ? [card.payment] : []);
    const memberOnSite = payments.reduce((sum, item) => sum + item.onSite, 0);
    const memberTopup = payments.reduce((sum, item) => sum + item.topup, 0);
    const cashTopups = payments.filter(item => item.method === "cash").reduce((sum, item) => sum + item.topup, 0);
    const transferTopups = memberTopup - cashTopups;
    if (cashReceived < cashTopups || transferReceived < transferTopups) M.fail("stored_value_session_topup_not_received");
    const expected = M.money(totals.otherExpected + adjustmentTotal + memberOnSite + memberTopup);
    const difference = M.money(cashReceived + transferReceived) - expected;
    if (cashCount + transferCount > totals.otherCount) M.fail("stored_value_session_headcount_exceeded");
    const reason = String(differenceReason || "").trim().slice(0, 160);
    if ((difference || cashCount + transferCount !== totals.otherCount) && !reason) M.fail("stored_value_settlement_difference_reason_required");
    const report = { status: "submitted", submittedAt: now, submittedBy: hostPersonId, cashReceived, transferReceived, cashCount, transferCount,
      memberOnSite, memberTopup, cashTopups, transferTopups,
      otherExpected: expected, otherCount: totals.otherCount, adjustmentTotal, adjustments: normalized,
      requestIds: totals.cards.map(card => card.requestId).sort(), difference, differenceReason: reason };
    const programPath = "storedValuePrograms/" + studioId;
    const program = await tx.get(programPath);
    if (program) tx.set(programPath, { ...program, pendingSettlementCount: (program.pendingSettlementCount || 0) + 1 });
    tx.set(path, { ...current, report });
    return { status: report.status };
  });
}

async function confirmSettlement(db, studioId, { date, sessionId, actor, now }) {
  return db.transact(async tx => {
    const { path, current, rows } = await loadSettlement(tx, studioId, date, sessionId);
    const report = current.report;
    if (report?.status === "settled") return { status: "settled", idempotent: true };
    if (report?.status !== "submitted") M.fail("stored_value_session_submission_required");
    const totals = summarizeSettlement(current, rows);
    if (totals.cards.some(card => card.status !== "approved" && !card.payment)) M.fail("stored_value_session_debits_pending");
    if (JSON.stringify(totals.cards.map(card => card.requestId).sort()) !== JSON.stringify(report.requestIds)) {
      M.fail("stored_value_session_reports_changed");
    }
    const dailyPath = "storedValueDailyViews/" + Commands.dailyViewId(studioId, Commands.taipeiAccountingDate(now));
    for (const row of rows.filter(row => row.status === "pending" && row.sessionPayment)) {
      if (!row.hostChecked) M.fail("stored_value_session_unchecked");
      const result = await Commands.settleSessionPayment(tx, { studioId, actor, row, now });
      const actionPath = "pendingActions/" + row.id;
      const viewPath = "pendingActionStudioViews/" + studioId;
      const [action, pending] = await Promise.all([tx.get(actionPath), tx.get(viewPath)]);
      if (!action || action.responsibleStudioId !== studioId) M.fail("stored_value_session_payment_invalid");
      tx.set("storedValueDebitRequests/" + row.id, { ...row, status: "approved", approvedAt: now,
        approvedBy: actor.personId, amount: row.sessionPayment.card, transactionId: result.transactionId, balanceAfter: result.balance });
      tx.set(actionPath, { ...action, status: "accepted", resolvedAt: now, resolvedBy: actor.personId });
      if (pending) {
        if (pending.studioId !== studioId) M.fail("stored_value_scope_invalid");
        const actions = (pending.actions || []).filter(item => item.id !== row.id);
        tx.set(viewPath, { ...pending, actions, count: actions.length, builtAt: now });
      }
    }
    const daily = await tx.get(dailyPath) || { studioId, date: Commands.taipeiAccountingDate(now), credit: 0, debit: 0, count: 0 };
    tx.set(dailyPath, { ...daily, sessionCashReceived: (daily.sessionCashReceived || 0) + report.cashReceived - (report.cashTopups || 0),
      sessionTransferReceived: (daily.sessionTransferReceived || 0) + report.transferReceived - (report.transferTopups || 0),
      memberOnSiteReceipts: (daily.memberOnSiteReceipts || 0) + (report.memberOnSite || 0), updatedAt: now });
    const programPath = "storedValuePrograms/" + studioId;
    const program = await tx.get(programPath);
    if (program) tx.set(programPath, { ...program, pendingSettlementCount: Math.max(0, (program.pendingSettlementCount || 0) - 1) });
    tx.set(path, { ...current, report: { ...report, status: "settled", confirmedAt: now,
      confirmedBy: actor.personId, cardTotal: totals.cardTotal } });
    return { status: "settled" };
  }, { staged: true });
}

async function returnSettlement(db, studioId, { date, sessionId, actor, now }) {
  return db.transact(async tx => {
    const { path, current } = await loadSettlement(tx, studioId, date, sessionId);
    if (current.report?.status !== "submitted") M.fail("stored_value_session_submission_required");
    const programPath = "storedValuePrograms/" + studioId;
    const program = await tx.get(programPath);
    if (program) tx.set(programPath, { ...program, pendingSettlementCount: Math.max(0, (program.pendingSettlementCount || 0) - 1) });
    tx.set(path, { ...current, report: null, previousReport: { ...current.report,
      returnedAt: now, returnedBy: actor.personId } });
    return { status: "open" };
  });
}

Object.assign(module.exports, { checkSessionPayment, setSessionIntake, assignSessions, hostDayPath, settlementPath, configureSettlement, settlementView, submitSettlement, confirmSettlement, returnSettlement });

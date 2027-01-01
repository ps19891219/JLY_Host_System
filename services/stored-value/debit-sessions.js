"use strict";

const { createHash } = require("node:crypto");
const M = require("./model");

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
  M.money(row.originalPrice, { positive: true });
  const headcount = row.headcount;
  if (headcount != null) {
    if (!Number.isSafeInteger(headcount) || headcount < 1 || headcount > 100) M.fail("stored_value_session_headcount_invalid");
    M.money(headcount * row.originalPrice, { positive: true });
  }
  return {
    id: createHash("sha256").update(JSON.stringify([studioId, date, time, title.normalize("NFKC").toLowerCase()])).digest("hex"),
    date, time, title, originalPrice: row.originalPrice, ...(headcount == null ? {} : { headcount }),
    startsAt: new Date(date + "T" + time + ":00+08:00").toISOString()
  };
}

async function importSessions(db, studioId, rows, actor, now, hostPersonId = null) {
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
      if (settlement?.configuredPrice != null && settlement.configuredPrice !== session.originalPrice) {
        M.fail("stored_value_session_price_changed");
      }
    }
    const assignments = hostPersonId ? await prepareAssignments(tx, studioId, configured, hostPersonId, actor, now) : [];
    if (assignments.length + days.size > 499) M.fail("stored_value_session_import_limit");
    let index = 0;
    for (const [key, imported] of days) {
      const day = existing[index++];
      if (day && day.studioId !== studioId) M.fail("stored_value_scope_invalid");
      const combined = new Map((day?.sessions || []).map(session => [session.id, session]));
      for (const [id, session] of imported) combined.set(id, { ...combined.get(id), ...session });
      if (combined.size > 200) M.fail("stored_value_session_import_limit");
      tx.set(key, { studioId, date: imported.values().next().value.date,
        sessions: [...combined.values()].sort((a, b) => a.time.localeCompare(b.time)),
        updatedBy: actor.personId, updatedAt: now });
    }
    for (const [path, value] of assignments) tx.set(path, value);
    return { imported: rows.length };
  });
}

module.exports = { dayPath, importSessions };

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
    if (settlement?.report?.status) M.fail("stored_value_session_already_submitted");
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

function summarizeSettlement(current, rows) {
  const cards = rows.filter(row => ["pending", "approved"].includes(row.status)).map(row => ({
    requestId: row.id, holderName: row.holderName || "會員", memberNumber: row.memberNumber || "",
    amount: row.status === "approved" ? row.amount : row.quotedAmount, originalPrice: row.originalPrice, status: row.status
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
    return { session, headcount: current.headcount, report: current.report || null, ...totals,
      cardCount: cards.length, approvedCardCount: cards.filter(card => card.status === "approved").length,
      ...(hostPersonId === null ? { cards } : {}) };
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
    const totals = summarizeSettlement(current, rows);
    const adjustmentTotal = normalized.reduce((sum, row) => sum + row.amount, 0);
    const expected = M.money(totals.otherExpected + adjustmentTotal);
    const difference = M.money(cashReceived + transferReceived) - expected;
    if (cashCount + transferCount > totals.otherCount) M.fail("stored_value_session_headcount_exceeded");
    const reason = String(differenceReason || "").trim().slice(0, 160);
    if ((difference || cashCount + transferCount !== totals.otherCount) && !reason) M.fail("stored_value_settlement_difference_reason_required");
    const report = { status: "submitted", submittedAt: now, submittedBy: hostPersonId, cashReceived, transferReceived, cashCount, transferCount,
      otherExpected: expected, otherCount: totals.otherCount, adjustmentTotal, adjustments: normalized,
      requestIds: totals.cards.map(card => card.requestId).sort(), difference, differenceReason: reason };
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
    if (totals.cards.some(card => card.status !== "approved")) M.fail("stored_value_session_debits_pending");
    if (JSON.stringify(totals.cards.map(card => card.requestId).sort()) !== JSON.stringify(report.requestIds)) {
      M.fail("stored_value_session_reports_changed");
    }
    tx.set(path, { ...current, report: { ...report, status: "settled", confirmedAt: now,
      confirmedBy: actor.personId, cardTotal: totals.cardTotal } });
    return { status: "settled" };
  });
}

async function returnSettlement(db, studioId, { date, sessionId, actor, now }) {
  return db.transact(async tx => {
    const { path, current } = await loadSettlement(tx, studioId, date, sessionId);
    if (current.report?.status !== "submitted") M.fail("stored_value_session_submission_required");
    tx.set(path, { ...current, report: null, previousReport: { ...current.report,
      returnedAt: now, returnedBy: actor.personId } });
    return { status: "open" };
  });
}

Object.assign(module.exports, { assignSessions, hostDayPath, settlementPath, configureSettlement, settlementView, submitSettlement, confirmSettlement, returnSettlement });

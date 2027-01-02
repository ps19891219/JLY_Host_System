"use strict";

function createFirestoreAdapter(db) {
  if (!db || typeof db.runTransaction !== "function") throw new Error("stored_value_firestore_required");
  return {
    transact(handler, { staged = false } = {}) {
      return db.runTransaction(async native => {
        let wrote = false;
        const writes = new Map();
        const ref = documentPath => {
          const parts = String(documentPath).split("/");
          if (parts.length % 2 !== 0 || parts.some(part => !part)) throw new Error("stored_value_document_path_invalid");
          return db.doc(documentPath);
        };
        const result = await handler({
          async get(documentPath) {
            if (staged && writes.has(documentPath)) return writes.get(documentPath).data;
            if (wrote) throw new Error("stored_value_transaction_read_after_write");
            const snap = await native.get(ref(documentPath));
            return snap.exists ? { id: snap.id, ...snap.data() } : null;
          },
          async findPlayers(field, value) {
            if (wrote) throw new Error("stored_value_transaction_read_after_write");
            if (!["lineUserId", "lineIdentityId", "displayName", "playerName", "nickname"].includes(field)) {
              throw new Error("stored_value_person_lookup_invalid");
            }
            const snapshot = await native.get(db.collection("players").where(field, "==", value).limit(5));
            return snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
          },
          create(documentPath, data) {
            if (staged) {
              if (writes.has(documentPath)) throw new Error("stored_value_transaction_duplicate_create");
              writes.set(documentPath, { data, create: true });
            } else { wrote = true; native.create(ref(documentPath), data); }
          },
          set(documentPath, data) {
            if (staged) writes.set(documentPath, { data, create: writes.get(documentPath)?.create === true });
            else { wrote = true; native.set(ref(documentPath), data); }
          }
        });
        if (writes.size > 499) throw new Error("stored_value_settlement_write_limit");
        for (const [path, { data, create }] of writes) {
          if (create) native.create(ref(path), data);
          else native.set(ref(path), data);
        }
        return result;
      });
    }
  };
}

function assertEmulatorOnly(env = process.env) {
  const projectIds = [env.GCLOUD_PROJECT, env.GOOGLE_CLOUD_PROJECT, env.FIREBASE_PROJECT_ID].filter(Boolean);
  const host = String(env.FIRESTORE_EMULATOR_HOST || "");
  if (!projectIds.length || new Set(projectIds).size !== 1 ||
      !/^demo-jly-stored-value(?:-[a-z0-9-]+)?$/.test(projectIds[0]) ||
      !/^(127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}$/.test(host)) {
    throw new Error("stored_value_emulator_only");
  }
}

function selectStoredValueLedger(db, testMode) {
  if (!testMode) return db;
  const root = "storedValueTestLedgers/kaiwei-private";
  return {
    collection: name => db.collection(`${root}/${name}`),
    doc: name => db.doc(`${root}/${name}`),
    getAll: (...refs) => db.getAll(...refs),
    runTransaction: handler => db.runTransaction(async tx => {
      const control = db.doc(root);
      await tx.get(control);
      const result = await handler(tx);
      tx.set(control, { lastMutation: new Date().toISOString() });
      return result;
    })
  };
}

async function resetStoredValueTestLedger(db) {
  const root = db.doc("storedValueTestLedgers/kaiwei-private");
  return db.runTransaction(async tx => {
    await tx.get(root);
    const documents = [];
    for (const collection of await root.listCollections()) {
      const remaining = 400 - documents.length;
      const snapshot = await tx.get(collection.limit(remaining + 1));
      if (snapshot.size > remaining) throw new Error("stored_value_test_reset_limit");
      documents.push(...snapshot.docs);
    }
    for (const document of documents) tx.delete(document.ref);
    tx.delete(root);
    return { deleted: documents.length };
  });
}

module.exports = { createFirestoreAdapter, assertEmulatorOnly, selectStoredValueLedger, resetStoredValueTestLedger };

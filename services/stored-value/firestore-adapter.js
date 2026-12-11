"use strict";

function createFirestoreAdapter(db) {
  if (!db || typeof db.runTransaction !== "function") throw new Error("stored_value_firestore_required");
  return {
    transact(handler) {
      return db.runTransaction(async native => {
        let wrote = false;
        const ref = documentPath => {
          const parts = String(documentPath).split("/");
          if (parts.length % 2 !== 0 || parts.some(part => !part)) throw new Error("stored_value_document_path_invalid");
          return db.doc(documentPath);
        };
        return handler({
          async get(documentPath) {
            if (wrote) throw new Error("stored_value_transaction_read_after_write");
            const snap = await native.get(ref(documentPath));
            return snap.exists ? { id: snap.id, ...snap.data() } : null;
          },
          create(documentPath, data) { wrote = true; native.create(ref(documentPath), data); },
          set(documentPath, data) { wrote = true; native.set(ref(documentPath), data); }
        });
      });
    }
  };
}

function assertEmulatorOnly(env = process.env) {
  const projectId = String(env.GCLOUD_PROJECT || env.FIREBASE_PROJECT_ID || "");
  if (!/^demo-jly-stored-value(?:-[a-z0-9-]+)?$/.test(projectId) || !env.FIRESTORE_EMULATOR_HOST) {
    throw new Error("stored_value_emulator_only");
  }
}

module.exports = { createFirestoreAdapter, assertEmulatorOnly };

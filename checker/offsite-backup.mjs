// © 2026 The Sensible Studio. All rights reserved. Not licensed for copying, reuse or redistribution.
// Pagemarks weekly outside backup: part 1 of 2 (see .github/workflows/offsite-backup.yml for part 2)
// Writes one file, pagemarks-export.json, holding everything needed to rebuild Pagemarks: every
// collection in the database (each person's Pagemarks, folders, Home and settings, the invite list,
// allowed sites and the rest), except the daily "backups", which are copies of the same thing.
// The workflow then locks the file in a password-protected 7-Zip archive and keeps it in a separate
// private repository, so a copy survives even if something goes wrong with the Firebase project.
// Privacy: this repository is public, so the log only prints totals, never titles or addresses.
import "./quiet-quota.mjs";   // first, so it covers everything below
import { recordRun } from "./job-status.mjs";   // v219: a line in Admin's "Automatic jobs" card
import { writeFileSync } from "node:fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, Timestamp, GeoPoint, DocumentReference } from "firebase-admin/firestore";

const SKIP = new Set(["backups"]);
const out = process.argv[2] || "pagemarks-export.json";

const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!raw) { console.error("Missing FIREBASE_SERVICE_ACCOUNT secret."); process.exit(1); }
initializeApp({ credential: cert(JSON.parse(raw)) });
const db = getFirestore();

// Firestore values that plain JSON can't hold are written as small labeled objects,
// so a restore can turn them back into the real thing.
function plain(v) {
  if (v instanceof Timestamp) return { __type: "timestamp", seconds: v.seconds, nanoseconds: v.nanoseconds };
  if (v instanceof GeoPoint) return { __type: "geopoint", latitude: v.latitude, longitude: v.longitude };
  if (v instanceof DocumentReference) return { __type: "ref", path: v.path };
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { __type: "bytes", base64: Buffer.from(v).toString("base64") };
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = plain(x); return o; }
  return v;
}

let docs = 0;
// One collection, with every document and every collection under it (listDocuments also finds
// documents that only hold collections, like users/{uid})
async function collectionTree(col) {
  const result = {};
  for (const ref of await col.listDocuments()) {
    const snap = await ref.get();
    const entry = {};
    if (snap.exists) { entry.data = plain(snap.data()); docs++; }
    const subs = await ref.listCollections();
    if (subs.length) {
      entry.collections = {};
      for (const sub of subs) entry.collections[sub.id] = await collectionTree(sub);
    }
    if (entry.data || entry.collections) result[ref.id] = entry;
  }
  return result;
}

const collections = {};
for (const col of await db.listCollections()) {
  if (SKIP.has(col.id)) continue;
  collections[col.id] = await collectionTree(col);
}
const people = Object.keys(collections.users || {}).length;
writeFileSync(out, JSON.stringify({
  format: "pagemarks-export", version: 1, made: new Date().toISOString(),
  note: "Every document is { data, collections }. Special values are labeled with __type.",
  collections
}));
console.log(`Exported ${docs} documents in ${Object.keys(collections).length} collections, for ${people} ${people === 1 ? "person" : "people"}.`);
// This part makes the copy; the next steps (in the workflow) lock it and save it. If those fail, GitHub emails the owner.
await recordRun(db, "offsiteBackup", `Made a copy of ${docs} documents for ${people} ${people === 1 ? "person" : "people"}; next it's locked and saved (GitHub emails you if that fails).`);

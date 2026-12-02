// © 2026 The Sensible Studio. All rights reserved. Not licensed for copying, reuse or redistribution.
// Shared by move-library.mjs and erase-person.mjs (run by the owner on GitHub).
// Privacy: this repository is public, so nothing here prints an email address, a title or a link:
// only counts. The emails come from the "Run workflow" form, read from GitHub's event file.
import { readFileSync } from "node:fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";

let inputs = {};
try { inputs = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).inputs || {}; } catch { /* run locally */ }
export const pick = (k) => String(inputs[k] ?? process.env[k.toUpperCase()] ?? "").trim();
export const pickEmail = (k) => pick(k).toLowerCase();
export const isEmail = (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);
export const DRY = pick("dry_run").toLowerCase() !== "no";

export function start() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) { console.error("Missing FIREBASE_SERVICE_ACCOUNT secret."); process.exit(1); }
  initializeApp({ credential: cert(JSON.parse(raw)) });
  return { db: getFirestore(), auth: getAuth() };
}

// The sign-in account for an email, or null if that email has never signed in to Pagemarks
export async function accountFor(auth, email) {
  try { return await auth.getUserByEmail(email); }
  catch (e) { if (e && e.code === "auth/user-not-found") return null; throw e; }
}

// Every document under a person's users/{uid}, with its path below that point, e.g.
// "pagemarks/abc" or "meta/folders". Includes deeper collections if any are ever added.
export async function listTree(docRef, below = "") {
  const out = [];
  for (const col of await docRef.listCollections()) {
    for (const ref of await col.listDocuments()) {
      const path = `${below}${col.id}/${ref.id}`;
      const snap = await ref.get();
      if (snap.exists) out.push({ path, data: snap.data() });
      out.push(...await listTree(ref, path + "/"));
    }
  }
  return out;
}

export async function writeAll(db, ops) {   // ops: [ref, data] to set, or [ref, null] to delete
  for (let i = 0; i < ops.length; i += 400) {
    const batch = db.batch();
    for (const [ref, data] of ops.slice(i, i + 400)) data === null ? batch.delete(ref) : batch.set(ref, data);
    await batch.commit();
  }
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

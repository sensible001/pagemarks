// © 2026 The Sensible Studio. All rights reserved. Not licensed for copying, reuse or redistribution.
// Pagemarks: a one-line note for Admin's "Automatic jobs" card each time a job finishes.
// It says when the job ran, where it ran (GitHub or Firebase) and a short result, in counts only:
// never web addresses, titles or emails.
// It writes only where Admin has asked for it: users/{uid}/meta/jobs with watch: true. Admin sets that
// the first time the owner opens it (the same way as the AI price check), so no Firestore rule changes
// are needed. A note that can't be saved never stops the job itself.
import { FieldValue } from "firebase-admin/firestore";

// Where this copy of the job is running, for keeping track as jobs move from GitHub to Firebase
export function runsOn() {
  if (process.env.GITHUB_ACTIONS === "true") return "GitHub";
  if (process.env.K_SERVICE || process.env.FUNCTION_TARGET || process.env.CLOUD_RUN_JOB) return "Firebase";
  return "Another computer";
}

export async function recordRun(db, job, summary, ok = true) {
  try {
    const users = await db.collection("users").listDocuments();
    for (const u of users) {
      const ref = db.doc(`users/${u.id}/meta/jobs`);
      const s = await ref.get();
      if (!s.exists || s.data().watch !== true) continue;
      await ref.set({ runs: { [job]: {
        at: FieldValue.serverTimestamp(), ok: !!ok, where: runsOn(),
        summary: String(summary || "").replace(/\s+/g, " ").trim().slice(0, 200)
      } } }, { merge: true });
    }
  } catch (e) {
    console.warn("Couldn't save this run's note for Admin:", e.message);
  }
}

// © 2026 The Sensible Studio. All rights reserved. Not licensed for copying, reuse or redistribution.
// Erase a person from Pagemarks — run by the owner on GitHub
// (Actions → "Erase a person" → Run workflow). See .github/workflows/erase-person.yml.
//
//   EMAIL    the person's sign-in email
//   CONFIRM  the same email again, typed a second time, so a typo can't erase the wrong person
//   DRY_RUN  "yes" (the default): only reports what would happen. Choose "no" to do it.
//
// It removes their Pagemarks and everything else of theirs (folders, Home, settings, suggestions
// visits, refused-save count), their invite, their daily backups, and their sign-in record.
// The weekly outside copies in pagemarks-backups can't be edited (they're locked); they age out
// within 12 weeks. This can't be undone, so download their Pagemarks first if they want them.
// Privacy: the log prints counts only.
import { start, pickEmail, isEmail, DRY, accountFor, listTree, writeAll, plural } from "./people-common.mjs";
import { recordRun } from "./job-status.mjs";   // v219: a line in Admin's "Automatic jobs" card

const EMAIL = pickEmail("email"), CONFIRM = pickEmail("confirm");
if (!isEmail(EMAIL)) { console.error("Give the person's email."); process.exit(1); }
if (EMAIL !== CONFIRM) { console.error("The two emails don't match, so nothing was erased. Type the same email in both boxes."); process.exit(1); }

const { db, auth } = start();
const acct = await accountFor(auth, EMAIL);
const uid = acct ? acct.uid : null;
const docs = uid ? await listTree(db.collection("users").doc(uid)) : [];
const pagemarks = docs.filter((d) => d.path.startsWith("pagemarks/")).length;
const invite = db.collection("allowlist").doc(EMAIL);
const librarian = db.collection("librarian").doc(EMAIL);
const refusals = uid ? db.collection("refusals").doc(uid) : null;
const backups = uid ? (await db.collection("backups").where("uid", "==", uid).get()).docs : [];
const hasInvite = (await invite.get()).exists;
const hasLibrarian = (await librarian.get()).exists;
const hasRefusals = refusals ? (await refusals.get()).exists : false;

if (!uid && !hasInvite && !hasLibrarian) { console.error("Nothing found for that email. Check the spelling."); process.exit(1); }
console.log(`Found ${plural(pagemarks, "Pagemark")}, ${plural(docs.length - pagemarks, "other item")} (folders, Home, settings), ${plural(backups.length, "daily backup document")}.`);
console.log(`Also: ${hasInvite ? "an invite" : "no invite"}, ${hasLibrarian ? "their suggestions count" : "no suggestions count"}, ${hasRefusals ? "a refused-save count" : "no refused saves"}, ${uid ? "a sign-in record" : "no sign-in record"}.`);
if (DRY) {
  console.log("Nothing was changed (\"Just report\" was Yes). Run again and choose No to erase.");
  await recordRun(db, "erasePerson", "Report only: nothing changed.");
  process.exit(0);
}

// The invite goes first, so they can't sign back in halfway through
await writeAll(db, [[invite, null], [librarian, null], ...(refusals ? [[refusals, null]] : [])]);
if (uid) await db.recursiveDelete(db.collection("users").doc(uid));
await writeAll(db, backups.map((d) => [d.ref, null]));
if (uid) await auth.deleteUser(uid);
console.log(`Erased ${plural(pagemarks, "Pagemark")} and everything else for that person, including ${plural(backups.length, "daily backup document")} and their sign-in record.`);
console.log("The weekly outside copies age out within 12 weeks. Done.");
await recordRun(db, "erasePerson", `Erased one person: ${plural(pagemarks, "Pagemark")} and their backups.`);

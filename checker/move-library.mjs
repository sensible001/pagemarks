// © 2026 The Sensible Studio. All rights reserved. Not licensed for copying, reuse or redistribution.
// Move a person's Pagemarks to a different Google account — run by the owner on GitHub
// (Actions → "Move a library" → Run workflow). See .github/workflows/move-library.yml.
//
//   FROM     the email they used to sign in with
//   TO       the new email. They must sign in once at www.pagemarks.com with it first
//            (they'll see "Invitation needed"; that's expected), so Pagemarks knows the account.
//   DRY_RUN  "yes" (the default): only reports what would happen. Choose "no" to do it.
//
// It copies everything (Pagemarks, folders, Home, settings, how many times they can ask for suggestions, and the refused-save
// count), checks the copy is complete, invites the new email, and then removes the old account's
// copy and invite. The daily backups still hold the old copy for 14 days, just in case.
// The new account must have no Pagemarks yet, so nothing is ever mixed together or overwritten.
// Privacy: the log prints counts only.
import { start, pickEmail, isEmail, DRY, accountFor, listTree, writeAll, plural } from "./people-common.mjs";
import { recordRun } from "./job-status.mjs";   // v219: a line in Admin's "Automatic jobs" card

const FROM = pickEmail("from"), TO = pickEmail("to");
if (!isEmail(FROM) || !isEmail(TO)) { console.error("Give both email addresses."); process.exit(1); }
if (FROM === TO) { console.error("The two emails are the same: there's nothing to move."); process.exit(1); }

const { db, auth } = start();
const oldAcct = await accountFor(auth, FROM);
if (!oldAcct) { console.error("No Pagemarks sign-in found for the old email. Check the spelling."); process.exit(1); }
const newAcct = await accountFor(auth, TO);
if (!newAcct) {
  console.error("The new email hasn't signed in to Pagemarks yet. Ask them to sign in once at www.pagemarks.com with it (they'll see \"Invitation needed\"), then run this again.");
  process.exit(1);
}

const oldUser = db.collection("users").doc(oldAcct.uid);
const newUser = db.collection("users").doc(newAcct.uid);
const docs = await listTree(oldUser);
const existing = await listTree(newUser);
const pagemarks = docs.filter((d) => d.path.startsWith("pagemarks/"));
if (existing.some((d) => d.path.startsWith("pagemarks/"))) {
  console.error("The new account already has Pagemarks of its own, so nothing was moved (moving would mix two libraries). If those can go, erase the new account first with \"Erase a person\", ask them to sign in once again, then run this again.");
  process.exit(1);
}

const side = {
  librarian: [db.collection("librarian").doc(FROM), db.collection("librarian").doc(TO)],
  refusals: [db.collection("refusals").doc(oldAcct.uid), db.collection("refusals").doc(newAcct.uid)],
  invite: [db.collection("allowlist").doc(FROM), db.collection("allowlist").doc(TO)]
};
const got = {};
for (const [k, [from]] of Object.entries(side)) { const s = await from.get(); got[k] = s.exists ? s.data() : null; }

console.log(`Found ${plural(pagemarks.length, "Pagemark")} and ${plural(docs.length - pagemarks.length, "other item")} (folders, Home, settings) on the old account.`);
console.log(`Also: ${got.invite ? "an invite" : "no invite"}, ${got.librarian ? "their suggestions count" : "no suggestions count"}, ${got.refusals ? "a refused-save count" : "no refused saves"}.`);
if (DRY) {
  console.log("Nothing was changed (\"Just report\" was Yes). Run again and choose No to move them.");
  await recordRun(db, "moveLibrary", "Report only: nothing changed.");
  process.exit(0);
}

// 1. Copy everything to the new account
const copies = docs.map((d) => [newUser.collection(d.path.split("/")[0]).doc(d.path.split("/").slice(1).join("/")), d.data]);
if (got.librarian) {
  const lib = { ...got.librarian };
  if (lib.status === "waiting" || lib.status === "working") lib.status = "done";   // don't carry a half-finished request
  copies.push([side.librarian[1], lib]);
}
if (got.refusals) copies.push([side.refusals[1], { ...got.refusals, email: TO }]);
copies.push([side.invite[1], got.invite || { at: new Date() }]);   // invite the new email
await writeAll(db, copies);

// 2. Check the copy is complete before removing anything
const copied = await listTree(newUser);
const want = new Set(docs.map((d) => d.path));
const have = new Set(copied.map((d) => d.path));
const missing = [...want].filter((p) => !have.has(p));
if (missing.length) {
  console.error(`The copy is missing ${plural(missing.length, "item")}, so the old account was left untouched. Run it again; if it keeps failing, ask for help.`);
  process.exit(1);
}

// 3. Remove the old account's copy and invite (the daily backups keep it for 14 days)
await db.recursiveDelete(oldUser);
await writeAll(db, [[side.librarian[0], null], [side.refusals[0], null], [side.invite[0], null]]);
console.log(`Moved ${plural(pagemarks.length, "Pagemark")} and everything else to the new account, invited the new email, and removed the old account's copy and invite.`);
console.log("Done. They can now sign in with the new email.");
await recordRun(db, "moveLibrary", `Moved ${plural(pagemarks.length, "Pagemark")} to a new email.`);

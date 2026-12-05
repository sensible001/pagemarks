// © 2026 The Sensible Studio. All rights reserved. Not licensed for copying, reuse or redistribution.
// Pagemarks v31 — app logic
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect,
  onAuthStateChanged, signOut
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, onSnapshot, setDoc, updateDoc, deleteDoc, getDoc,
  writeBatch, serverTimestamp, Timestamp, getDocsFromServer, getDocsFromCache, getDocFromServer, query, limit, increment, where
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { firebaseConfig } from "./config.js";
import { checkPagemark, quickCheck, textAllowed, familyDnsAllows, REFUSAL_MESSAGE } from "./content-rules.js?v=228";
import { ALLOWED_SITES, setExtraAllowed } from "./allowed-sites.js?v=228";

// ---------- Firebase ----------
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
let db;
try {
  db = initializeFirestore(app, {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
  });
} catch {
  db = initializeFirestore(app, {});
}

// ---------- State ----------
let user = null;
let isAdmin = false;
let pagemarks = [];          // [{id, ...data}]
let trashed = [];            // Recently deleted (deletedAt set): kept 30 days, then erased for good
const TRASH_DAYS = 30;
let trashPurged = false;
let unsubPagemarks = null;
let unsubInvites = null;
let view = { type: "all", value: null };   // all | later | unfiled | folder | tag | broken | moved | unknown
let editingId = null;
let extraFolders = [];       // folders you created that may still be empty (synced in Firestore)
let homePins = [];           // folders pinned to the top of Home, in the order you pinned them
let homeWide = [];           // pinned folders shown full width on Home: [{ p: path, at: "top" | "bottom" }]
let unsubMeta = null;

// ---------- Helpers ----------
const $ = (sel) => document.querySelector(sel);
const el = (tag, attrs = {}, ...children) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const c of children) if (c != null) n.append(c);
  return n;
};

// ---------- Quick save (from the browser extension or an iPhone Shortcut) ----------
// https://www.pagemarks.com/#save?u=<address>&t=<title>&src=ext
// From the button's panel (1.12): &f=<folder>&auto=1 saves into that folder and closes by itself.
const QUICK = (() => {
  const h = location.hash || "";
  if (!h.startsWith("#save?")) return null;
  const p = new URLSearchParams(h.slice(6));
  const url = (p.get("u") || "").trim();
  if (!url) return null;
  return { url, title: (p.get("t") || "").trim(), src: p.get("src") || "", folder: p.has("f") ? p.get("f") : null, auto: p.get("auto") === "1" };
})();
if (QUICK) document.body.classList.add("quick");
let quickOpened = false, quickSaved = false, quickFinished = false;
let quickWaiting = null;   // v196: saved on this device, still waiting for the database (a promise)
// The save window is small, so your Text size applies only as far as the form still fits without
// scrolling: Largest, then Larger, then Large, then Standard. (Resizing the window tries again.)
function fitQuick() {
  if (!QUICK || !window.pmApplyDisplay) return;
  const form = document.querySelector("#dlg-edit form");
  const want = { large: 1.1, larger: 1.25, largest: 1.5 }[prefs.size] || 1;
  for (const cap of [1.5, 1.25, 1.1, 1].filter((c) => c <= want)) {
    window.pmZoomCap = cap;
    window.pmApplyDisplay(prefs);
    if (!form || !document.getElementById("dlg-edit").open || form.scrollHeight <= form.clientHeight + 1) return;
  }
}
// Notes that appear a moment later ("Already saved", the https note) can change what fits
if (QUICK) {
  const refit = new MutationObserver(() => fitQuick());
  for (const id of ["dup-warning", "https-note"]) {
    const n = document.getElementById(id);
    if (n) refit.observe(n, { attributes: true, attributeFilter: ["hidden"], childList: true, characterData: true, subtree: true });
  }
}

// ---------- Quiet mode (Alt+Q) ----------
// For screen sharing: Home on its own, centered like a simple page of links. The header, sidebar,
// welcome cards, Librarian and update note are hidden, and the tab says "Links" with a plain icon.
// Alt+Q turns it on and off. Remembered per browser.
const QUIET_KEY = "pm-quiet";
function quietOn() { try { return localStorage.getItem(QUIET_KEY) === "on"; } catch { return false; } }
const QUIET_ICON = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="5" y="4" width="22" height="24" rx="4" fill="#8a8578"/><rect x="10" y="10" width="12" height="2.5" rx="1.2" fill="#fff"/><rect x="10" y="15" width="12" height="2.5" rx="1.2" fill="#fff"/><rect x="10" y="20" width="8" height="2.5" rx="1.2" fill="#fff"/></svg>');
let normalIcons = null;
function applyQuiet() {
  const on = quietOn();
  document.body.classList.toggle("quiet", on);
  document.title = on ? "Links" : "Pagemarks";
  const icons = [...document.querySelectorAll('link[rel="icon"]')];
  if (!normalIcons) normalIcons = icons.map((l) => l.getAttribute("href"));
  icons.forEach((l, i) => l.setAttribute("href", on ? QUIET_ICON : normalIcons[i]));
  const lab = document.getElementById("all-label");
  if (lab) lab.textContent = on ? "All links" : "All Pagemarks";
  const t = document.getElementById("quiet-toggle");
  if (t) t.checked = on;
}
// The Pagemarks button keeps its own copy (its panel goes quiet too). Whichever was changed last wins.
const QUIET_AT_KEY = "pm-quiet-at";
function quietAt() { try { return Number(localStorage.getItem(QUIET_AT_KEY)) || 0; } catch { return 0; } }
function setQuiet(on, from) {
  const at = from && from.at ? from.at : Date.now();
  try { localStorage.setItem(QUIET_KEY, on ? "on" : "off"); localStorage.setItem(QUIET_AT_KEY, String(at)); } catch { /* ignore */ }
  applyQuiet();
  if (!from && typeof buttonPost === "function") { try { buttonPost({ type: "quiet", on, at }); } catch { /* no button */ } }
  if (on) {
    // Quiet mode is Home on its own: close Settings and any open dialog, leave Organize
    document.querySelectorAll("dialog[open]").forEach((d) => { try { d.close(); } catch { /* ignore */ } });
    if (typeof editing !== "undefined" && editing && user) setEditing(false);
    if (typeof closeAdmin === "function") closeAdmin();
    if (typeof clearSearch === "function") clearSearch();
    window.scrollTo(0, 0);
  }
  if (typeof render === "function" && user) render();
}
document.addEventListener("keydown", (e) => {
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyQ") {
    e.preventDefault();
    setQuiet(!quietOn());
  }
  // Press / to jump to search (not while typing somewhere, or with a window open)
  if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !QUICK) {
    const t = e.target;
    const typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    const search = document.getElementById("search");
    if (!typing && !document.querySelector("dialog[open]") && search && search.offsetParent) {
      e.preventDefault();
      search.focus();
      search.select();
    }
  }
});
applyQuiet();
document.getElementById("quiet-toggle")?.addEventListener("change", (e) => setQuiet(e.target.checked));

function showScreen(name) {
  for (const s of ["loading", "signin", "notinvited", "offline", "app", "saved"]) {
    $(`#screen-${s}`).hidden = s !== name;
  }
}

let toastTimer;
// Messages stay on screen until you click OK (or the next message replaces them), so there's
// always time to read them. They don't block anything else. Actions whose result you can see
// (starring, saving, deleting, moving) don't show a message at all.
// Messages appear in the middle of the screen and wait for OK (or Enter / Esc),
// so they can't be missed while you carry on.
function toast(msg) {
  const dlg = $("#toast");
  $("#toast-text").textContent = msg;
  if (!dlg.open) dlg.showModal();
  $("#toast-ok").focus();
}
$("#toast").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("#toast").close(); } });

// Styled replacement for the browser's confirm()/alert(). Resolves true if OK was clicked.
function ask({ title, text, ok = "OK", cancel = "Cancel", danger = false }) {
  const dlg = $("#dlg-confirm");
  $("#confirm-title").textContent = title;
  $("#confirm-text").textContent = text || "";
  $("#confirm-text").hidden = !text;
  const okBtn = $("#confirm-ok");
  okBtn.textContent = ok;
  okBtn.className = "btn " + (danger ? "danger-solid" : "primary");
  $("#confirm-cancel").textContent = cancel;
  $("#confirm-cancel").hidden = cancel === null;
  return new Promise((resolve) => {
    dlg.returnValue = "cancel";
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true });
    dlg.showModal();
    (danger ? $("#confirm-cancel") : okBtn).focus();
  });
}
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ---------- Content rules ----------
// A refused save records only a COUNT on the account (never the site or text), then explains politely.
function countRefusals(n) {
  if (!user || n < 1) return;
  setDoc(doc(db, "refusals", user.uid), { email: user.email, count: increment(Math.min(n, 1000)) }, { merge: true })
    .catch((e) => console.warn("Refusal count not saved", e));
}
async function refuse(n, title = "This can't be saved", host = "") {
  countRefusals(n);
  if (!host) { await ask({ title, text: REFUSAL_MESSAGE, ok: "OK", cancel: null }); return; }
  const wantsReview = await ask({
    title,
    text: REFUSAL_MESSAGE + `\n\nThink ${host} was refused by mistake? You can ask for a review. Only the site's name is sent, nothing about you or the page.`,
    ok: "OK", cancel: "Ask for a review"
  });
  if (!wantsReview) requestReview(host);
}

// "Ask for a review": sends only the site's name, by the person's choice. The owner sees these in Settings.
async function requestReview(host) {
  try {
    await setDoc(doc(collection(db, "reviewRequests")), { host: String(host).slice(0, 253), at: serverTimestamp() });
    toast(`Thanks. ${host} will be reviewed. If it's allowed, you'll be able to save it.`);
  } catch (e) {
    console.error(e);
    toast("Couldn't send that. Please try again.");
  }
}

// Sites approved by the owner, on top of the built-in list (allowed-sites.js)
async function loadAllowedSites() {
  try {
    const s = await getDoc(doc(db, "config", "allowedSites"));
    setExtraAllowed(s.exists() ? s.data().sites : []);
    return s.exists() ? (s.data().sites || []) : [];
  } catch { return []; }
}

// ---------- Organize mode ----------
let editing = false;
try { editing = localStorage.getItem("pm-editing") === "1"; } catch { /* ignore */ }
function setEditing(on, { fromAddress = false } = {}) {
  const was = editing;
  editing = on;
  // v228: turning Organize on adds a step, so Back (or a phone's swipe) turns it off again;
  // Done takes that step away, so the next Back isn't wasted.
  if (!fromAddress && pmLoaded && !QUICK) {
    try {
      if (on && !was) history.pushState({ pmOrg: 1, enter: 1 }, "", location.href);
      else if (!on && was && history.state && history.state.enter) history.back();
    } catch { /* ignore */ }
  }
  try { localStorage.setItem("pm-editing", on ? "1" : "0"); } catch { /* ignore */ }
  if (!on) selected.clear();
  document.body.classList.toggle("editing", on);
  const b = $("#btn-editmode");
  b.textContent = on ? "✓ Done" : "Organize";
  b.classList.toggle("primary", on);
  if (!on && ["ok", "broken", "moved", "unknown", "unsafe", "changed", "http", "trash"].includes(view.type)) view = { type: "all", value: null };
  render();
}

function withScheme(raw) {
  const s = raw.trim();
  if (!s) return "";
  return /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : "https://" + s;
}

function parseUrl(raw) {
  try {
    const u = new URL(withScheme(raw));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u;
  } catch { return null; }
}

// Used for duplicate detection: ignores http/https, www., trailing slash, #hash and tracking codes.
function normalizeUrl(raw) {
  const u = parseUrl(raw);
  if (!u) return (raw || "").trim().toLowerCase();
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const params = [...u.searchParams.entries()]
    .filter(([k]) => !/^(utm_|fbclid$|gclid$|mc_cid$|mc_eid$|ref$)/i.test(k))
    .sort(([a], [b]) => a.localeCompare(b));
  const qs = params.length ? "?" + new URLSearchParams(params).toString() : "";
  let path = u.pathname.replace(/\/+$/, "");
  return host + (u.port ? ":" + u.port : "") + path + qs;
}

function hostOf(url) {
  const u = parseUrl(url);
  return u ? u.hostname.replace(/^www\./, "") : "";
}

function parseTags(s) {
  return [...new Set(
    (s || "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean)
  )];
}

function cleanFolder(s) {
  return (s || "").split("/").map((p) => p.trim()).filter(Boolean).join(" / ");
}

function dateOf(b) {
  const c = b.createdAt;
  if (c && typeof c.toDate === "function") return c.toDate();
  return new Date();
}

function fmtDate(d) {
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function pmCol() { return collection(db, "users", user.uid, "pagemarks"); }

// Free title lookup (microlink.io). Falls back quietly if it fails or hits its daily limit.
async function lookupPage(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const r = await fetch("https://api.microlink.io/?url=" + encodeURIComponent(url), { signal: ctrl.signal });
    const j = await r.json();
    if (j.status === "success" && j.data) {
      return { title: j.data.title || "", description: j.data.description || "" };
    }
  } catch { /* ignore */ }
  finally { clearTimeout(timer); }
  return null;
}

// ---------- Auth ----------
$("#btn-signin").addEventListener("click", async () => {
  $("#signin-error").hidden = true;
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  try {
    await signInWithPopup(auth, provider);
  } catch (e) {
    if (e.code === "auth/popup-blocked" || e.code === "auth/operation-not-supported-in-this-environment") {
      await signInWithRedirect(auth, provider);
    } else if (e.code !== "auth/popup-closed-by-user" && e.code !== "auth/cancelled-popup-request") {
      $("#signin-error").textContent = "Sign-in failed: " + (e.message || e.code);
      $("#signin-error").hidden = false;
    }
  }
});

// v196: once the database has confirmed you're invited, this browser remembers it (for your account
// only), so next time Pagemarks opens straight away from the copy kept on this device and checks
// again in the background. Signing out forgets it.
const OK_KEY = "pm-ok";
function rememberedOk(uid) {
  try { const v = JSON.parse(localStorage.getItem(OK_KEY) || "null"); return v && v.uid === uid ? v : null; } catch { return null; }
}
function rememberOk(uid, admin) { try { localStorage.setItem(OK_KEY, JSON.stringify({ uid, admin: !!admin })); } catch { /* ignore */ } }
function forgetOk() { try { localStorage.removeItem(OK_KEY); } catch { /* ignore */ } }
// v202: also tells the browser button, which then clears its copy of your Home and library
const doSignOut = () => { forgetOk(); try { buttonPost({ type: "signed-out" }); } catch { /* no button */ } return signOut(auth); };
$("#btn-retry-offline").addEventListener("click", () => location.reload());
$("#btn-signout").addEventListener("click", () => { $("#dlg-settings").close(); doSignOut(); });
$("#btn-signout-ni").addEventListener("click", doSignOut);
// The "Try Pagemarks" demo (see demo-fb.js): leaving erases the sandbox
// ---------- Display: text size, Light/Dark, font, holidays (Settings → Display) ----------
// Saved with your account (users/{uid}/meta/prefs), and copied to this browser ("pm-prefs") so the
// page can apply them before it draws. Text size zooms the whole page, like Ctrl and + in a browser.
const PREFS_KEY = "pm-prefs";
let prefs = (() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") || {}; } catch { return {}; } })();
// v206: holidays start on (Civic, Everyday and all four faiths); anyone can untick them in Settings
for (const k of ["civic", "everyday", "christian", "jewish", "muslim", "hindu"]) if (prefs[k] === undefined) prefs[k] = true;
if (prefs.religious && prefs.christian === undefined) prefs.christian = true;   // the earlier single "Religious" box
const darkQuery = matchMedia("(prefers-color-scheme: dark)");
function applyPrefs() {
  if (window.pmApplyDisplay) window.pmApplyDisplay(prefs);
  if (QUICK) fitQuick();
  const theme = prefs.theme || "light";
  const dark = document.documentElement.getAttribute("data-theme") === "dark";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#161513" : "#3f8069");
  for (const r of document.querySelectorAll('input[name="pref-size"]')) r.checked = r.value === (prefs.size || "standard");
  for (const r of document.querySelectorAll('input[name="pref-theme"]')) r.checked = r.value === theme;
  const font = ["literata", "atkinson"].includes(prefs.font) ? prefs.font : "gentium";   // an older choice that's gone → Gentium Plus
  for (const r of document.querySelectorAll('input[name="pref-font"]')) r.checked = r.value === font;
  for (const r of document.querySelectorAll('input[name="pref-spacing"]')) r.checked = r.value === (prefs.spacing === "roomy" ? "roomy" : "normal");
  for (const k of HOLIDAY_KINDS) { const c = document.getElementById("pref-" + k); if (c) c.checked = !!prefs[k]; }
  const all = document.getElementById("pref-allfaiths");
  if (all) {
    const n = FAITHS.filter((k) => prefs[k]).length;
    all.checked = n === FAITHS.length;
    all.indeterminate = n > 0 && n < FAITHS.length;
  }
  renderHoliday();
  if (typeof layoutHome === "function" && user && view && view.type === "home") { try { render(); } catch { /* ignore */ } }
  try { buttonSend(); } catch { /* still loading: Pagemarks sends it once your library is in */ }   // the button's panels follow Appearance and Font
}
function storePrefsLocally() { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* ignore */ } }
function setPrefs(changes) {
  prefs = { ...prefs, ...changes };
  storePrefsLocally();
  applyPrefs();
  if (user) setDoc(doc(db, "users", user.uid, "meta", "prefs"), { ...changes, updatedAt: serverTimestamp() }, { merge: true }).catch(() => {});
}
const setPref = (key, value) => setPrefs({ [key]: value });
async function loadPrefs() {
  try {
    const snap = await getDoc(doc(db, "users", user.uid, "meta", "prefs"));
    if (snap.exists()) {
      const d = snap.data();
      prefs = { size: d.size, theme: d.theme, font: d.font, spacing: d.spacing };
      for (const k of HOLIDAY_KINDS) prefs[k] = d[k] === undefined ? true : !!d[k];   // not chosen yet: on
      if (d.christian === undefined && d.religious) prefs.christian = true;   // the earlier single "Religious" box
      storePrefsLocally();
      applyPrefs();
    }
  } catch { /* keep this browser's copy */ }
}
darkQuery.addEventListener?.("change", () => { if (prefs.theme === "auto") applyPrefs(); });
let prefsResize = 0;
window.addEventListener("resize", () => { if (prefs.size && prefs.size !== "standard") { clearTimeout(prefsResize); prefsResize = setTimeout(() => { window.pmApplyDisplay?.(prefs); if (QUICK) fitQuick(); }, 120); } });
document.querySelectorAll('input[name="pref-size"]').forEach((r) => r.addEventListener("change", () => setPref("size", r.value)));
document.querySelectorAll('input[name="pref-theme"]').forEach((r) => r.addEventListener("change", () => setPref("theme", r.value)));
document.querySelectorAll('input[name="pref-font"]').forEach((r) => r.addEventListener("change", () => setPref("font", r.value)));
document.querySelectorAll('input[name="pref-spacing"]').forEach((r) => r.addEventListener("change", () => setPref("spacing", r.value)));
for (const k of ["civic", "everyday", "christian", "jewish", "muslim", "hindu"]) {
  document.getElementById("pref-" + k)?.addEventListener("change", (e) => setPref(k, e.target.checked));
}
document.getElementById("pref-allfaiths")?.addEventListener("change", (e) => {
  setPrefs({ christian: e.target.checked, jewish: e.target.checked, muslim: e.target.checked, hindu: e.target.checked });
});

// Holidays: worked out in this browser from its region (language setting, then time zone).
// Nothing about where you are is saved or sent anywhere.
function holidayRegion() {
  try {
    const loc = new Intl.Locale(navigator.language || "en-US");
    const r = (loc.maximize().region || "").toUpperCase();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    if (r === "US" || /^America\/(New_York|Chicago|Denver|Los_Angeles|Phoenix|Anchorage|Detroit|Boise|Indiana|Kentucky|North_Dakota|Juneau|Sitka|Nome|Adak|Menominee|Yakutat|Metlakatla)/.test(tz) || tz === "Pacific/Honolulu") return "US";
    return r;
  } catch { return ""; }
}
function nthWeekday(y, m, weekday, n) {           // n = 1..4, or -1 for the last one
  if (n > 0) { const d = new Date(y, m, 1); const off = (weekday - d.getDay() + 7) % 7; return new Date(y, m, 1 + off + 7 * (n - 1)); }
  const d = new Date(y, m + 1, 0); const off = (d.getDay() - weekday + 7) % 7; return new Date(y, m, d.getDate() - off);
}
function easter(y) {                                // Western (Gregorian) Easter Sunday
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(y, month - 1, day);
}
// Dates from other calendars (Jewish, Islamic, Chinese), worked out by the browser itself
const calCache = new Map();
function calendarDays(y, cal) {
  const key = y + cal;
  if (calCache.has(key)) return calCache.get(key);
  const fm = new Intl.DateTimeFormat("en-US-u-ca-" + cal, { month: cal === "hebrew" ? "long" : "numeric", day: "numeric", timeZone: "UTC" });
  const map = new Map();
  try {
    for (let d = new Date(Date.UTC(y, 0, 1)); d.getUTCFullYear() === y; d.setUTCDate(d.getUTCDate() + 1)) {
      const p = Object.fromEntries(fm.formatToParts(d).map((x) => [x.type, x.value]));
      const k = p.month + " " + p.day;
      if (!map.has(k)) map.set(k, []);
      const prev = map.get(k), day = new Date(y, d.getUTCMonth(), d.getUTCDate());
      // v221: every time the date comes round: an Islamic date can come twice in one year
      // (Ramadan in both January and December 2030); a run of days with the same name counts once
      if (!prev.length || day - prev[prev.length - 1] > 2 * 86400e3) prev.push(day);
    }
  } catch { /* calendar not available in this browser: those days are simply skipped */ }
  calCache.set(key, map);
  return map;
}
// Diwali follows the Hindu lunar calendar, which browsers don't have, so its dates are listed here
// (the main day, Lakshmi Puja). Some US temples observe it a day earlier. Add years as they come.
const DIWALI = { 2026: [10, 8], 2027: [9, 29], 2028: [9, 17], 2029: [10, 5], 2030: [9, 26], 2031: [10, 14], 2032: [10, 2], 2033: [9, 22], 2034: [10, 10], 2035: [9, 30] };
// kind: civic | everyday | christian | jewish | muslim | hindu (each matches a checkbox in Settings → Display)
// v221: a holiday can last several days (days) and begin the evening before (eve), as Jewish and
// Muslim holidays do: "… begins tonight" on the day before, then a line on each of its days.
// holidayEvents() lists them; holidaysFor() turns them into one line per day.
const ORD = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"];
function holidayEvents(y, region) {
  const list = [];
  const add = (kind, date, icon, text, more = {}) => { if (date) list.push({ date, icon, text, kind, days: 1, ...more }); };
  const addAll = (kind, dates, icon, text, more) => (dates || []).forEach((d) => add(kind, d, icon, text, more));
  const us = region === "US";
  const day = (m, d) => new Date(y, m, d);
  // Civic: US federal holidays (New Year's Day everywhere)
  add("civic", day(0, 1), "🎉", "Happy New Year");
  if (us) {
    add("civic", nthWeekday(y, 0, 1, 3), "🤝", "Martin Luther King Jr. Day");
    add("civic", nthWeekday(y, 1, 1, 3), "🏛️", "Happy Presidents' Day");
    add("civic", nthWeekday(y, 4, 1, -1), "🎗️", "Memorial Day, remembering those who gave their lives");
    add("civic", day(5, 19), "🔔", "Juneteenth, celebrating freedom");
    add("civic", day(6, 4), "🎆", "Happy Independence Day");
    add("civic", nthWeekday(y, 8, 1, 1), "🛠️", "Happy Labor Day");
    add("civic", nthWeekday(y, 9, 1, 2), "🌎", "Columbus Day and Indigenous Peoples' Day");
    add("civic", day(10, 11), "🎖️", "Veterans Day, thank you to all who served");
    add("civic", nthWeekday(y, 10, 4, 4), "🍂", "Happy Thanksgiving");
  }
  // Everyday celebrations
  addAll("everyday", calendarDays(y, "chinese").get("1 1"), "🧧", "Happy Lunar New Year");
  add("everyday", day(1, 14), "💝", "Happy Valentine's Day");
  add("everyday", day(2, 17), "☘️", "Happy St. Patrick's Day");
  if (us) {
    add("everyday", nthWeekday(y, 4, 0, 2), "💐", "Happy Mother's Day");
    add("everyday", day(5, 14), "⭐", "Flag Day");
    add("everyday", nthWeekday(y, 5, 0, 3), "👔", "Happy Father's Day");
    const firstMon = nthWeekday(y, 10, 1, 1);
    add("everyday", new Date(y, 10, firstMon.getDate() + 1), "🗳️", "Election Day");
  }
  add("everyday", day(9, 31), "🎃", "Happy Halloween");
  add("everyday", day(11, 31), "🥂", "Happy New Year's Eve");
  // Christian
  const e = easter(y);
  const fromEaster = (n) => new Date(y, e.getMonth(), e.getDate() + n);
  add("christian", day(0, 6), "👑", "Epiphany");
  add("christian", fromEaster(-46), "✝️", "Ash Wednesday");
  add("christian", fromEaster(-7), "🌿", "Palm Sunday");
  add("christian", fromEaster(-3), "🍞", "Holy Thursday");
  add("christian", fromEaster(-2), "✝️", "Good Friday");
  add("christian", e, "🌷", "He is risen, Happy Easter");
  add("christian", fromEaster(49), "🕊️", "Pentecost");
  add("christian", day(7, 15), "💙", "The Assumption of Mary");
  add("christian", day(10, 1), "✨", "All Saints' Day");
  const xmas = day(11, 25);
  add("christian", new Date(y, 11, 25 - (xmas.getDay() || 7) - 21), "🕯️", "The First Sunday of Advent");
  add("christian", day(11, 8), "🌹", "The Immaculate Conception");
  add("christian", day(11, 24), "🌟", "Christmas Eve");
  add("christian", xmas, "🎄", "Merry Christmas");
  // Jewish: each begins at sundown the evening before ("… begins tonight"); date = its first full day
  const heb = calendarDays(y, "hebrew");
  addAll("jewish", heb.get("Nisan 15"), "🫓", "Happy Passover", { days: region === "IL" ? 7 : 8, eve: "Passover begins tonight" });
  addAll("jewish", heb.get("Tishri 1"), "🍎", "Shanah Tovah, Happy Rosh Hashanah", { days: 2, eve: "Rosh Hashanah begins tonight" });
  addAll("jewish", heb.get("Tishri 10"), "✡️", "Yom Kippur", { eve: "Yom Kippur begins tonight" });
  // Hanukkah: eight days, from the evening before the first. v222: which day it is, no reminders
  addAll("jewish", heb.get("Kislev 25"), "🕎", "Happy Hanukkah", { days: 8, eve: "Hanukkah begins tonight",
    each: (i) => (i < 7 ? `Happy Hanukkah · ${ORD[i]} day` : "Happy Hanukkah · the last day") });
  // Muslim (by the calculated calendar; local moon sighting can shift these by a day). Each begins at
  // sunset the evening before. Ramadan's greeting shows on its first day only, not all month.
  const isl = calendarDays(y, "islamic-umalqura");
  addAll("muslim", isl.get("9 1"), "🌙", "Ramadan Mubarak", { eve: "Ramadan begins tonight" });
  addAll("muslim", isl.get("10 1"), "☪️", "Eid al-Fitr, Eid Mubarak", { days: 3, eve: "Eid al-Fitr begins tonight" });
  addAll("muslim", isl.get("12 10"), "🕋", "Eid al-Adha, Eid Mubarak", { days: 4, eve: "Eid al-Adha begins tonight" });
  // Hindu
  const dw = DIWALI[y];
  add("hindu", dw && day(dw[0], dw[1]), "🪔", "Happy Diwali");
  return list.sort((a, b) => a.date - b.date);
}
const plusDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
// One line per day: the evening before (if any), then each day of the holiday
function dayLines(h) {
  const out = [];
  if (h.eve) out.push({ date: plusDays(h.date, -1), icon: h.icon, text: h.eve, kind: h.kind });
  for (let i = 0; i < h.days; i++) out.push({ date: plusDays(h.date, i), icon: h.icon, text: h.each ? h.each(i) : h.text, kind: h.kind });
  return out;
}
function holidaysFor(y, region) {
  return holidayEvents(y, region).flatMap(dayLines).sort((a, b) => a.date - b.date);
}
const HOLIDAY_KINDS = ["civic", "everyday", "christian", "jewish", "muslim", "hindu"];
const FAITHS = ["christian", "jewish", "muslim", "hindu"];
function todaysHolidays(now = new Date()) {
  if (!HOLIDAY_KINDS.some((k) => prefs[k])) return [];
  const same = (a) => a.getFullYear() === now.getFullYear() && a.getMonth() === now.getMonth() && a.getDate() === now.getDate();
  // v221: last year's and next year's lists too: Hanukkah can run into January, and a holiday on
  // January 1 begins the evening of December 31
  const y = now.getFullYear(), r = holidayRegion();
  return [y - 1, y, y + 1].flatMap((yy) => holidaysFor(yy, r)).filter((h) => same(h.date) && prefs[h.kind]);
}
function renderHoliday() {
  const line = document.getElementById("holiday-line");
  const regionNote = document.getElementById("holiday-region");
  if (regionNote) {
    const r = holidayRegion();
    let name = "";
    try { name = r ? new Intl.DisplayNames(["en"], { type: "region" }).of(r) : ""; } catch { /* ignore */ }
    regionNote.textContent = name ? ` (${name === "United States" ? "the United States" : name}, from your browser's settings)` : "";
  }
  if (!line) return;
  const hs = (typeof view !== "undefined" && view && view.type === "home") ? todaysHolidays() : [];
  const parts = [];
  hs.forEach((h, i) => {
    if (i) parts.push(el("span", { class: "holiday-sep", "aria-hidden": "true", text: " · " }));
    parts.push(el("span", { class: "holiday-icon", "aria-hidden": "true", text: h.icon }), " " + h.text);
  });
  line.replaceChildren(...parts);
  line.hidden = !hs.length;
}
// Owner only: every day on the list this year, to check the dates and wording
const KIND_LABEL = { civic: "Civic", everyday: "Everyday", christian: "Christian", jewish: "Jewish", muslim: "Muslim", hindu: "Hindu" };
function renderHolidayList() {
  const box = document.getElementById("holiday-all-list");
  if (!box || !isAdmin) return;
  const y = new Date().getFullYear();
  const fmt = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" });
  const dfmt = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" });
  // v221: one row per holiday, with its whole span: "Fri, Dec 4 (evening) – Sat, Dec 12"
  const rows = [y, y + 1].flatMap((yy) => holidayEvents(yy, holidayRegion()).map((h) => ({ ...h, yy, from: h.eve ? plusDays(h.date, -1) : h.date }))
    .sort((a, b) => a.from - b.from));   // in order of when each begins, evening included
  const span = (h) => {
    const last = plusDays(h.date, h.days - 1);
    if (!h.eve && h.days === 1) return [fmt.format(h.date)];
    return [h.eve ? fmt.format(plusDays(h.date, -1)) + ", evening" : fmt.format(h.date), el("span", { class: "hl-to", text: "to " + fmt.format(last) })];
  };
  let lastYear = null;
  box.replaceChildren(...rows.flatMap((h) => {
    const out = [];
    if (h.yy !== lastYear) { lastYear = h.yy; out.push(el("li", { class: "hl-year", text: String(h.yy) })); }
    out.push(el("li", {},
      el("span", { class: "hl-date" }, ...span(h)),
      el("span", { class: "hl-text" }, el("span", { class: "holiday-icon", text: h.icon }), " " + h.text,
        // v222: a holiday of more than one line: each day's line, as Home shows it
        (h.eve || h.days > 1) ? el("ul", { class: "hl-days" }, ...dayLines(h).map((d) =>
          el("li", {}, el("span", { class: "hl-day-date", text: dfmt.format(d.date) }), " " + d.text))) : null),
      el("span", { class: "hl-kind", text: KIND_LABEL[h.kind] + (prefs[h.kind] ? "" : " (off)") })));
    return out;
  }));
}
document.getElementById("holiday-all")?.addEventListener("toggle", (e) => { if (e.target.open) renderHolidayList(); });
applyPrefs();

const DEMO = document.documentElement.classList.contains("demo");
$("#demo-leave").addEventListener("click", doSignOut);
if (DEMO) $("#btn-signout").textContent = "Leave the demo";

onAuthStateChanged(auth, async (u) => {
  if (unsubPagemarks) { unsubPagemarks(); unsubPagemarks = null; }
  if (unsubInvites) { unsubInvites(); unsubInvites = null; }
  if (unsubMeta) { unsubMeta(); unsubMeta = null; }
  if (typeof unsubRefusals === "function") { unsubRefusals(); unsubRefusals = null; }
  if (typeof unsubLibrarian === "function") { unsubLibrarian(); unsubLibrarian = null; }
  if (typeof unsubLibraryAll === "function") { unsubLibraryAll(); unsubLibraryAll = null; }
  if (typeof unsubReview === "function") { unsubReview(); unsubReview = null; libReview = null; }
  extraFolders = [];
  homePins = [];
  homeWide = [];
  user = u;
  pagemarks = [];
  if (!u) { showScreen("signin"); updateConnection(); return; }

  // v196: confirmed on this device before → open now, check again in the background
  const known = DEMO ? null : rememberedOk(u.uid);
  if (known) {
    isAdmin = !!known.admin;
    enterApp(u);
    checkInvite(u).then((r) => {
      if (user !== u) return;                       // signed out (or someone else) meanwhile
      if (r.status === "ok") {
        rememberOk(u.uid, r.admin);
        if (r.admin !== isAdmin) location.reload();  // rare: owner status changed
      } else if (r.status === "notinvited") {
        forgetOk(); location.reload();              // no longer invited: start again, which says so
      }
      // "unreachable": stay as we are (offline); the next visit checks again
    });
    return;
  }

  showScreen("loading");
  const r = await checkInvite(u);
  if (user !== u) return;
  if (r.status === "unreachable") {
    $("#offline-email").textContent = u.email;
    showScreen("offline");
    return;
  }
  if (r.status === "notinvited") {
    $("#notinvited-email").textContent = u.email;
    showScreen("notinvited");
    return;
  }
  isAdmin = r.admin;
  if (!DEMO) rememberOk(u.uid, isAdmin);
  enterApp(u);
});

function enterApp(u) {
  $("#me-email").textContent = u.email;
  $("#invite-section").hidden = !isAdmin;
  document.querySelectorAll(".owner-only").forEach(el => { el.hidden = !isAdmin; });
  checkPreviewCard();
  loadAllowedSites();
  loadPrefs();
  showScreen("app");
  startPagemarks();
  startLibrarian();
  startReview();
  if (isAdmin) startInvites();
  updateConnection();
}

// Is this account invited, and is it the owner? → { status: "ok" | "notinvited" | "unreachable", admin }
async function checkInvite(u) {
  const email = (u.email || "").toLowerCase();
  // Step 1: read your own invite. The rules always let a signed-in person read their own entry,
  // so the answer is "exists" or "doesn't exist", never "permission denied". A refusal here only
  // means the database hasn't received the new sign-in yet (it happens right after signing in),
  // so it is treated like a dropped connection: wait, refresh the sign-in and ask again.
  const retry = async (fn, { deniedIsAnswer }) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      try { return { ok: true, value: await fn() }; }
      catch (err) {
        const denied = err && err.code === "permission-denied";
        if (denied && deniedIsAnswer) return { ok: false, denied: true };
        if (denied) { try { await u.getIdToken(true); } catch (e) {} }
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
      }
    }
    return { ok: false, denied: false };
  };

  const inviteCheck = await retry(async () => (await getDocFromServer(doc(db, "allowlist", email))).exists(), { deniedIsAnswer: false });
  if (!inviteCheck.ok) return { status: "unreachable", admin: false };

  // Step 2: now that the database has confirmed the sign-in, ask whether this is the owner.
  // Only the owner may list the invite list, so here "permission denied" really does mean "not the owner".
  const adminCheck = await retry(() => getDocsFromServer(query(collection(db, "allowlist"), limit(1))), { deniedIsAnswer: true });
  const admin = adminCheck.ok;
  const invited = admin || inviteCheck.value;
  if (!invited && !adminCheck.denied) return { status: "unreachable", admin: false };
  if (!invited) return { status: "notinvited", admin: false };
  return { status: "ok", admin };
}

// ---------- v196: Offline ----------
// When Pagemarks can't reach its database, it keeps working from the copy on this device, and
// anything you change waits here until the connection is back. A small "Offline" beside the page
// heading says so (click it for the details). It shows only after a few seconds of being out of
// touch, so a slow moment doesn't flash it, and it goes away by itself once everything has been sent.
let syncMeta = { fromCache: false, pending: false };
let offlineTimer = null;
const outOfTouch = () => !!user && (!navigator.onLine || syncMeta.fromCache || syncMeta.pending);
function showOffline(on) { const n = $("#offline-note"); if (n) n.hidden = !on; }
function updateConnection(meta) {
  if (meta) syncMeta = { fromCache: !!meta.fromCache, pending: !!meta.hasPendingWrites };
  if (!outOfTouch()) { clearTimeout(offlineTimer); offlineTimer = null; showOffline(false); return; }
  if (!navigator.onLine) { showOffline(true); return; }
  if (!offlineTimer) offlineTimer = setTimeout(() => { offlineTimer = null; showOffline(outOfTouch()); }, 4000);
}
window.addEventListener("online", () => updateConnection());
window.addEventListener("offline", () => updateConnection());
$("#offline-note")?.addEventListener("click", () => toast(
  "Pagemarks can't reach the internet just now, so it's showing the copy saved on this device. " +
  "You can keep using it. Anything you save or change is kept here, and reaches your other devices when you're back online."));

// ---------- Live data ----------
const metaRef = () => doc(db, "users", user.uid, "meta", "folders");
function saveExtraFolders(list) {
  const before = new Set(extraFolders);
  extraFolders = [...new Set(list)].sort((a, b) => a.localeCompare(b));
  render();
  // Note when each folder appeared (created, renamed or moved), so the Librarian's whole-library
  // review leaves folders you've just arranged alone for 7 days
  const touched = {};
  for (const p of extraFolders) if (!before.has(p)) touched[p] = serverTimestamp();
  const data = { paths: extraFolders, updatedAt: serverTimestamp() };
  if (Object.keys(touched).length) data.folderTouched = touched;
  return setDoc(metaRef(), data, { merge: true });
}
// Pin a folder's group to the top of Home (newly pinned folders go after those already pinned)
function saveHomePins(list) {
  homePins = [...new Set(list)];
  render();
  return setDoc(metaRef(), { homePins, updatedAt: serverTimestamp() }, { merge: true });
}
// Wide: a folder's card spans the whole width of Home (pinned or not; Wide is about room, not importance), in its own row at the top or bottom,
// its Pagemarks in two columns. Saved with your account, next to your pins.
const homeWideOf = (path) => homeWide.find((w) => w.p === path) || null;
function saveHomeWideList(list) {
  homeWide = list;
  render();
  return setDoc(metaRef(), { homeWide, updatedAt: serverTimestamp() }, { merge: true });
}
// v207: a card on Home is Regular (1 column), Wide (2 columns, in the flow) or Full width (above or below the others).
// homeWide holds the Wide ones as { p, span: 2, cols } and the Full width ones as { p, full: true, cols }.
// v208: a Full width card goes above the others when moved to top, and below them when not.
const isFullWidth = (w) => !!w && (w.full === true || w.at === "top" || w.at === "bottom");
const isSpan2 = (w) => !!w && w.span === 2 && !isFullWidth(w);
function saveHomeSize(path, size) {   // "regular" | "wide" | "full"
  const old = homeWideOf(path);
  const cols = old && old.cols ? { cols: size === "wide" ? Math.min(old.cols, 2) : old.cols } : {};
  homeWide = homeWide.filter((w) => w.p !== path);
  if (size === "wide") homeWide.push({ p: path, span: 2, ...cols });
  if (size === "full") homeWide.push({ p: path, full: true, ...cols });
  render();
  return setDoc(metaRef(), { homeWide, updatedAt: serverTimestamp() }, { merge: true });
}
function saveHomeWide(path, at) {   // a Full width card: at "top" | "bottom"
  const old = homeWideOf(path);
  homeWide = homeWide.filter((w) => w.p !== path);
  if (at) homeWide.push(old && old.cols ? { p: path, at, cols: old.cols } : { p: path, at });   // keeps its columns
  render();
  return setDoc(metaRef(), { homeWide, updatedAt: serverTimestamp() }, { merge: true });
}
// v206: a wide card lists its Pagemarks in 1, 2 or 3 columns (2 unless chosen)
function saveHomeWideCols(path, cols) {
  homeWide = homeWide.map((w) => w.p === path ? { ...w, cols } : w);
  render();
  return setDoc(metaRef(), { homeWide, updatedAt: serverTimestamp() }, { merge: true });
}
const wideCols = (w) => { const c = [1, 2, 3].includes(w && w.cols) ? w.cols : 2; return isSpan2(w) ? Math.min(c, 2) : c; };
const homePinned = (path) => homePins.includes(path);
async function toggleHomePin(path) {
  const on = !homePinned(path);
  await saveHomePins(on ? [...homePins, path] : homePins.filter((p) => p !== path));
  if (on && !pagemarks.some((b) => b.starred && b.folder === path))
    toast("Pinned. Home shows starred Pagemarks, so click ☆ on the ones in this folder you want there.");
}

// A folder stays when you move its last Pagemark out (you may be reorganizing), but when you DELETE
// Pagemarks, any folder they leave empty goes too (see dropEmptiedFolders). Folders you create stay
// until you delete them, and "Remove empty folders" in Organize clears out any that are left.
let metaLoaded = false, pmLoaded = false, syncing = false, relocating = 0;
async function syncFolders() {
  // Paused while a folder is being moved/renamed, so the old name isn't re-recorded mid-move
  if (!metaLoaded || !pmLoaded || syncing || relocating) return;
  const known = new Set(extraFolders);
  const missing = [...new Set(pagemarks.map((b) => b.folder).filter(Boolean))].filter((f) => !known.has(f));
  if (!missing.length) return;
  syncing = true;
  try { await saveExtraFolders([...extraFolders, ...missing]); } catch (e) { console.error(e); }
  finally { syncing = false; }
}

function startPagemarks() {
  metaLoaded = false; pmLoaded = false;
  unsubMeta = onSnapshot(metaRef(), (s) => {
    extraFolders = s.exists() ? (s.data().paths || []) : [];
    homePins = s.exists() ? (s.data().homePins || []) : [];
    homeWide = s.exists() ? (s.data().homeWide || []) : [];
    // v208: Full width cards used to have their own Above / Below; now Move to top decides (moved: above, not: below)
    if (!QUICK && homeWide.some((w) => w.at === "top" || w.at === "bottom")) {
      const pins = homePins.filter((p) => !homeWide.some((w) => w.p === p && w.at === "bottom"));
      for (const w of homeWide) if (w.at === "top" && !pins.includes(w.p)) pins.push(w.p);
      homePins = pins;
      homeWide = homeWide.map(({ at, ...w }) => (at === "top" || at === "bottom" ? { ...w, full: true } : w));
      setDoc(metaRef(), { homePins, homeWide, updatedAt: serverTimestamp() }, { merge: true }).catch(() => {});
    }
    metaLoaded = true;
    if (pmLoaded && view.type === "folder" && !allFolderPaths().includes(view.value)) view = { type: "home", value: null };   // v227
    render();
    if (!QUICK) syncFolders();
  }, (err) => console.error(err));
  if (QUICK) { startQuickPagemarks(); return; }
  // v196: also told when the connection or pending changes come and go (for "Offline")
  unsubPagemarks = onSnapshot(pmCol(), { includeMetadataChanges: true }, (snap) => {
    updateConnection(snap.metadata);
    if (pmLoaded && !snap.docChanges().length) return;   // only the connection changed: nothing to redraw
    const everything = snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: "estimate" }) }));
    pagemarks = everything.filter((b) => !b.deletedAt);
    trashed = everything.filter((b) => b.deletedAt);
    if (!trashPurged) { trashPurged = true; purgeTrash(); }
    if (!pmLoaded && pagemarks.some((b) => b.starred) && view.type === "all") view = { type: "home", value: null };
    const firstLoad = !pmLoaded;
    pmLoaded = true;
    if (firstLoad) showAddressView({ first: true });   // v227: open the view the address names
    render();
    syncFolders();
    buttonHello();
    buttonSend();
    openFromHash();
    if (QUICK && !quickOpened) { quickOpened = true; openQuick(); }
  }, (err) => {
    console.error(err);
    toast("Could not load Pagemarks. Check the Firestore rules.");
  });
}

// The save window doesn't need your whole library, only the folder list (above) and whether this
// one page is already saved. Looking up just that page costs a few reads instead of one per
// Pagemark, which keeps Pagemarks well inside Firebase's daily allowance.
let quickMatches = [];   // v220: broken Pagemarks on the same website as the page being saved
async function startQuickPagemarks() {
  const n = normalizeUrl(QUICK.url || "");
  const found = new Map();
  if (n) {
    for (const q of [query(pmCol(), where("normUrl", "==", n), limit(5)), query(pmCol(), where("url", "==", QUICK.url), limit(5))]) {
      // v196: on a weak connection, wait at most 3 seconds, then use what this device already knows
      let got = null;
      try { got = await Promise.race([getDocsFromServer(q), wait(3000).then(() => { throw new Error("slow"); })]); }
      catch { try { got = await getDocsFromCache(q); } catch { /* nothing known here */ } }
      if (got) got.forEach((d) => found.set(d.id, { id: d.id, ...d.data() }));   // couldn't check: the form still opens, just without "Already saved"
    }
  }
  pagemarks = [...found.values()].filter((b) => !b.deletedAt);   // Recently deleted doesn't count as saved
  // v220: broken Pagemarks from the same website, in case this page is where one of them went.
  // Two small lookups (found broken by the checker, or marked broken by you), at most 3 seconds.
  if (n && !pagemarks.length) {
    const site = siteOf(QUICK.url);
    const broken = new Map();
    for (const q of [query(pmCol(), where("link.status", "==", "broken"), limit(300)), query(pmCol(), where("markedBroken", "==", true), limit(300))]) {
      let got = null;
      try { got = await Promise.race([getDocsFromServer(q), wait(3000).then(() => { throw new Error("slow"); })]); }
      catch { try { got = await getDocsFromCache(q); } catch { /* not known here */ } }
      if (got) got.forEach((d) => { const b = { id: d.id, ...d.data() }; if (!b.deletedAt && siteOf(b.url) === site && !(b.link && b.link.cert)) broken.set(d.id, b); });
    }
    quickMatches = [...broken.values()].sort((a, b) => dateOf(b) - dateOf(a)).slice(0, 3);
    pagemarks.push(...quickMatches);
  }
  pmLoaded = true;
  if (!quickOpened) { quickOpened = true; openQuick(); }
}

// ---------- Site icons ----------
// The daily checker reads the icon each site itself declares and saves its address on the
// Pagemark (b.icon), so icons stay current. When the checker couldn't reach a site (some sites
// turn away its servers, or it hasn't checked a new Pagemark yet) and saved no icon, your browser
// tries the site's usual /favicon.ico first.
// Then Google's icon service fills in; if that fails too, the site's first letter.
// No referrer is sent, so a site can't see which page you're on. Nothing is saved.
const GOOGLE_ICON = (host) => `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`;
// An address on this computer or the home network (localhost, a router at 192.168.1.1, a printer,
// a name with no dot). Browsers now ask "…wants to access other apps and services on this device"
// before a page may contact one, so Pagemarks never asks those for an icon: they get a letter.
function isLocalHost(host) {
  const h = (host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || !h.includes(".") && !h.includes(":")) return true;   // "localhost", "nas", "printer"
  if (/(^|\.)(localhost|local|lan|home|internal|intranet|corp|home\.arpa)$/.test(h)) return true;
  const ip = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ip) {
    const [a, b] = [+ip[1], +ip[2]];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return h === "::1" || /^(fc|fd|fe8|fe9|fea|feb)/.test(h);
}
function favImg(b, host, box) {
  if (isLocalHost(parseUrl(b.url || "")?.hostname || host)) { box.textContent = ((b.title || "").trim()[0] || host[0] || "?").toUpperCase(); return document.createTextNode(""); }
  const own = typeof b.icon === "string" && /^(https:\/\/|data:image\/)/i.test(b.icon) ? b.icon : "";
  const site = parseUrl(b.url || "");
  // Not for sites the checker read without finding an icon (it already tried /favicon.ico there)
  const reached = b.link?.status === "ok" || b.link?.status === "moved";
  // Always over https, even for an older http:// Pagemark (most sites answer both; if not, Google fills in)
  const usual = !own && (!reached || site?.protocol === "http:") && site ? "https://" + site.host + "/favicon.ico" : "";
  const tries = [own || usual, GOOGLE_ICON(host)].filter(Boolean);
  let i = 0;
  const img = el("img", { alt: "", loading: "lazy", referrerpolicy: "no-referrer", src: tries[0] });
  img.addEventListener("error", () => {
    if (++i < tries.length) { img.src = tries[i]; return; }
    box.textContent = host[0].toUpperCase();
  });
  return img;
}

// ---------- Your own order ----------
// A title that starts with a number, a period and a closing parenthesis, then a space ("1.) Weather")
// sorts by that number (natural sorting puts 2 before 10) and shows without it, so you see "Weather".
// The number shows, in gray, in Organize; the Edit window always has the full title.
const ORDER_RE = /^(\d{1,3})\.\)\s+/;
function titleParts(t) {
  const m = t && t.match(ORDER_RE);
  return m ? [el("span", { class: "order-num", text: m[0] }), t.slice(m[0].length)] : [t];
}
const plainTitle = (t) => (t || "").replace(ORDER_RE, "");

// ---------- Rendering ----------
let unsafeHrefs = new Map();   // links that ask before opening (see the click handler below)
let pmHrefs = new Map();       // every Pagemark's link, for the live check when you open one
const LINK_LABEL = { ok: "Working", moved: "Moved", broken: "Broken", unknown: "Couldn't check", unsafe: "May be unsafe" };
// Not secure (http): an address that starts with http:// instead of https://.
// The daily checker tries the https version and notes link.https: "yes", "no" or "" (couldn't tell).
const isHttp = (b) => parseUrl(b.url || "")?.protocol === "http:";
const httpsOf = (url) => (url || "").trim().replace(/^http:/i, "https:");
const NOT_SECURE = "Not secure (http)";
// A small open padlock, drawn in the text color so it works in Light and Dark
function httpMark(extra = "") {
  const svg = `<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7.5" width="10" height="7" rx="1.5"/><path d="M5.5 7.5V5a2.5 2.5 0 0 1 4.9-.7"/></svg>`;
  const m = el("span", { class: "http-mark " + extra, title: NOT_SECURE, role: "img", "aria-label": NOT_SECURE });
  m.innerHTML = svg;
  return m;
}
const selected = new Set();
let expanded = new Set();
try { expanded = new Set(JSON.parse(localStorage.getItem("pm-expanded") || "[]")); } catch { /* ignore */ }
const saveExpanded = () => { try { localStorage.setItem("pm-expanded", JSON.stringify([...expanded])); } catch { /* ignore */ } };

// Your own judgement beats the daily checker. "Mark as broken" always wins.
// "It works" only answers what the checker couldn't: it counts while the checker says
// "Couldn't check" (or the site refused it or had a server error), and lasts 6 months.
// A site that refused the checker (403) or had a server error (5xx): may still open for people
// (or refused the connection): the checker marks these "weak".
const weakBroken = (b) => !!b.link && b.link.status === "broken" && !b.link.cert && (b.link.weak || b.link.code === 403 || b.link.code >= 500);
// Security warning: the site's certificate is wrong for this address, so browsers warn people too.
// It's listed with Broken, under its own word; link.alt is the other www form when that one works.
const certWarning = (b) => !b.markedBroken && !!b.link && b.link.status === "broken" && !!b.link.cert;
const CONFIRM_DAYS = 182;
const confirmedOn = (b) => (b.confirmedWorking && b.confirmedWorking.toDate) ? b.confirmedWorking.toDate() : null;
const confirmedOk = (b) => {
  const when = confirmedOn(b);
  return !b.markedBroken && !!when && b.link && (b.link.status === "unknown" || weakBroken(b))
    && Date.now() - when.getTime() < CONFIRM_DAYS * 24 * 3600 * 1000;
};
// "May be unsafe": the daily checker found signs this is no longer the place you saved
// (a new owner, a harmful-site list, a parked page, or sending visitors elsewhere).
// It beats everything except your own "Mark as broken"; "It's fine" silences that one reason.
const riskActive = (b) => !b.markedBroken && !!(b.link && b.link.risk && b.link.risk.kind) && b.riskOk !== b.link.risk.kind;
function riskText(b) {
  const r = (b.link && b.link.risk) || {};
  const other = r.host && hostOf(b.url) !== r.host ? r.host : "";
  switch (r.kind) {
    case "malware": return "It's on a list of harmful websites (malware or scams)" + (other ? `, and it now sends you to ${other}` : "") + ".";
    case "adult": return "It's now on the family-safe blocklist (adult or harmful content)" + (other ? `, and it now sends you to ${other}` : "") + ".";
    case "newOwner": return `Its address was registered again on ${new Date(r.since).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })}, after you saved it, so it probably belongs to someone else now.`;
    case "strangeRedirect": return `It now sends visitors to an unrelated website${other ? ` (${other})` : ""}.`;
    case "parked": return "It looks parked or for sale, so the original website is probably gone.";
    default: return "The checker found signs it may not be the website you saved.";
  }
}
// "Looks different": the page's title now has nothing in common with the one you saved.
// A gentle note rather than a warning, since websites do get redesigned.
const driftActive = (b) => !!(b.link && b.link.drift && b.link.drift.kind === "changed") && b.changeOk !== b.link.drift.title
  && !b.markedBroken && !riskActive(b) && (b.link.status === "ok" || b.link.status === "moved" || b.link.status === "unknown");
const linkStatus = (b) => b.markedBroken ? "broken" : riskActive(b) ? "unsafe" : confirmedOk(b) ? "ok" : ((b.link && b.link.status) || "pending");

function filtered() {
  let list = pagemarks;
  // The search box always looks through all your Pagemarks, wherever you are
  const searchingAll = $("#search").value.trim() !== "";
  if (searchingAll) { /* everything */ }
  else if (view.type === "home") list = list.filter((b) => b.starred);
  else if (view.type === "later") list = list.filter((b) => b.readLater);
  else if (view.type === "unfiled") list = list.filter((b) => !b.folder);
  else if (view.type === "folder") {
    // This folder's Pagemarks and its sub-folders'; each folder gets its own card
    list = list.filter((b) => b.folder && isInside(b.folder, view.value));
  }
  else if (view.type === "tag") list = list.filter((b) => (b.tags || []).includes(view.value));
  else if (view.type === "changed") list = list.filter(driftActive);
  else if (view.type === "http") list = list.filter(isHttp);
  else if (["ok", "broken", "moved", "unknown", "unsafe"].includes(view.type)) list = list.filter((b) => linkStatus(b) === view.type);

  const terms = $("#search").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length) {
    list = list.filter((b) => {
      const hay = [b.title, b.url, b.description, b.notes, b.folder, ...(b.tags || [])]
        .join(" ").toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }

  const sort = $("#sort").value;
  list = [...list];
  // Natural order: numbers in titles count as numbers, so "2. …" comes before "10. …"
  if (sort === "az") list.sort((a, b) => (a.title || a.url).localeCompare(b.title || b.url, undefined, { sensitivity: "base", numeric: true }));
  else if (sort === "old") list.sort((a, b) => dateOf(a) - dateOf(b));
  else list.sort((a, b) => dateOf(b) - dateOf(a));
  // Pinned Pagemarks stay at the top of their folder's card (sort still applies within each card)
  if (!searchingAll) list.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
  return list;
}

function viewTitle() {
  if ($("#search").value.trim()) return "Search results";
  if (view.type === "home") return "Home";
  if (view.type === "later") return "Read later";
  if (view.type === "unfiled") return "Unfiled";
  if (view.type === "folder") return view.value;
  if (view.type === "tag") return "Tag: " + view.value;
  if (view.type === "ok") return "Working links";
  if (view.type === "broken") return "Broken links";
  if (view.type === "moved") return "Moved pages";
  if (view.type === "unknown") return "Couldn't check";
  if (view.type === "http") return NOT_SECURE;
  if (view.type === "trash") return "Recently deleted";
  return quietOn() ? "All links" : "All Pagemarks";
}

// Build a nested folder tree with counts that include subfolders.
function buildTree() {
  const root = { children: new Map(), count: 0 };
  for (const p of extraFolders) {
    let node = root;
    let path = "";
    for (const part of p.split(" / ")) {
      path = path ? path + " / " + part : part;
      if (!node.children.has(part)) node.children.set(part, { name: part, path, children: new Map(), count: 0 });
      node = node.children.get(part);
    }
  }
  for (const b of pagemarks) {
    if (!b.folder) continue;
    let node = root;
    let path = "";
    for (const part of b.folder.split(" / ")) {
      path = path ? path + " / " + part : part;
      if (!node.children.has(part)) node.children.set(part, { name: part, path, children: new Map(), count: 0 });
      node = node.children.get(part);
      node.count++;
    }
  }
  return root;
}

function renderTree(node, depth) {
  const items = [];
  const kids = [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  for (const k of kids) {
    const hasKids = k.children.size > 0;
    const open = expanded.has(k.path);
    const active = view.type === "folder" && view.value === k.path;
    const toggle = hasKids
      ? el("button", {
          class: "twisty", "aria-label": (open ? "Collapse " : "Expand ") + k.name, "aria-expanded": open ? "true" : "false",
          onclick: (e) => { e.stopPropagation(); open ? expanded.delete(k.path) : expanded.add(k.path); saveExpanded(); render(); }
        }, open ? "▾" : "▸")
      : el("span", { class: "twisty-space" });
    const li = el("li", {},
      el("div", { class: "tree-row", style: `padding-left:${depth * 14}px` },
        toggle,
        el("button", {
          class: "nav-item" + (active ? " active" : ""), title: k.path,
          draggable: editing ? "true" : "false", "data-folder": k.path,
          onclick: () => setView({ type: "folder", value: k.path })
        }, el("span", { class: "label", text: k.name }), " ", el("span", { class: "count", text: String(k.count) }))
      )
    );
    const btn = li.querySelector(".nav-item");
    btn.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData("application/x-pm-folder", k.path);
      e.dataTransfer.effectAllowed = "move";
      document.body.classList.add("dragging", "dragging-folder");   // the top-level drop spot only shows for folders
    });
    btn.addEventListener("dragend", endDrag);
    makeDropTarget(btn, k.path);
    items.push(li);
    if (hasKids && open) items.push(...renderTree(k, depth + 1));
  }
  return items;
}

// A calm first visit: while someone's library is empty, Home and All Pagemarks show one card with
// two ways to begin (bring your favorites, or save a first page) instead of empty lists and tips.
function renderFirstVisit() {
  const show = !!(user && pmLoaded && !pagemarks.length && !QUICK && (view.type === "home" || view.type === "all") && !$("#search").value.trim());
  $("#first-visit").hidden = !show;
  document.body.classList.toggle("first-visit-on", show);
  if (show) for (const id of ["#home", "#list", "#sort-wrap", "#empty", "#bulk-bar", "#ext-card", "#lib-welcome", "#guide-welcome"]) $(id).hidden = true;
}
$("#fv-import").addEventListener("click", () => $("#file-import").click());
$("#fv-add").addEventListener("click", () => $("#btn-add").click());

function render() {
  try { renderMain(); } finally { renderFirstVisit(); renderHealthReport(); buttonSend(); syncAddress(); }
}

// The daily report: one calm line at the top of Home after each link check. It says how many
// Pagemarks work and what needs fixing, with a link straight to the fixes (Organize → Broken first).
// When everything works, it simply says so. Not shown in Quiet mode.
function renderHealthReport() {
  const box = $("#health-report");
  const onHome = view.type === "home" && !$("#search").value.trim() && !quietOn() && !QUICK && pmLoaded;
  const checked = pagemarks.map((b) => b.link && b.link.checkedAt && b.link.checkedAt.toMillis ? b.link.checkedAt.toMillis() : 0);
  const last = Math.max(0, ...checked);
  if (!onHome || !last || !$("#first-visit").hidden) { box.hidden = true; return; }
  const n = (fn) => pagemarks.filter(fn).length;
  const ok = n((b) => linkStatus(b) === "ok" && !driftActive(b));
  const parts = [
    ["broken", n((b) => linkStatus(b) === "broken" && !certWarning(b)), "broken"],
    ["cert", n((b) => linkStatus(b) === "broken" && certWarning(b)), n((b) => linkStatus(b) === "broken" && certWarning(b)) === 1 ? "security warning" : "security warnings"],
    ["moved", n((b) => linkStatus(b) === "moved"), "moved"],
    ["unsafe", n((b) => linkStatus(b) === "unsafe"), "may be unsafe"],
    ["changed", n(driftActive), n(driftActive) === 1 ? "looks different" : "look different"],
    ["unknown", n((b) => linkStatus(b) === "unknown"), "couldn't be checked"],
  ].filter((p) => p[1] > 0);
  // In the member's own time zone, so it reads true anywhere in the world
  const at = new Date(last);
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const daysBack = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(last).setHours(0, 0, 0, 0)) / 864e5);
  const when = daysBack === 0 ? `Checked today at ${time}` : daysBack === 1 ? `Checked yesterday at ${time}` : "Last checked " + fmtDate(at);
  const dot = el("span", { class: "dot dot-ok", "aria-hidden": "true" });
  if (!parts.length) {
    box.replaceChildren(dot, el("span", { text: `${when}: all ${ok.toLocaleString()} ${ok === 1 ? "Pagemark works" : "Pagemarks work"}.` }));
  } else {
    const text = el("span", {}, `${when}: `, el("strong", { text: `${ok.toLocaleString()} working` }),
      ...parts.map(([, c, label]) => `, ${c.toLocaleString()} ${label}`), ".");
    const fix = parts.find((p) => p[0] !== "unknown");
    const kids = [dot, text];
    if (fix) {
      const label = fix[0] === "broken" ? "Fix broken links ›" : fix[0] === "cert" ? "Fix security warnings ›" : fix[0] === "moved" ? "Update moved links ›" : "Review ›";
      const to = fix[0] === "cert" ? "broken" : fix[0];   // security warnings are listed with Broken
      kids.push(el("button", { type: "button", class: "link-btn health-fix", text: label, onclick: () => { setEditing(true); setView({ type: to, value: null }); } }));
    }
    box.replaceChildren(...kids);
  }
  box.hidden = false;
}

function renderMain() {
  if (quietOn() && view.type !== "home") view = { type: "home", value: null };   // Quiet mode shows Home only
  // Drop selections that no longer exist
  const ids = new Set(pagemarks.map((b) => b.id));
  for (const id of [...selected]) if (!ids.has(id)) selected.delete(id);

  renderLibrarian();
  renderGuideWelcome();

  // Counts
  const count = (fn) => pagemarks.filter(fn).length;
  $("#count-all").textContent = pagemarks.length;
  $("#count-home").textContent = pagemarks.filter((b) => b.starred).length;
  const later = count((b) => b.readLater);
  $("#count-later").textContent = later;
  const unfiled = count((b) => !b.folder);
  $("#count-unfiled").textContent = unfiled;
  // Read later and Unfiled only appear when they hold something (or while you're looking at them)
  $("#count-later").closest("li").hidden = later === 0 && view.type !== "later";
  $("#count-unfiled").closest("li").hidden = unfiled === 0 && view.type !== "unfiled";
  // v199: one button for every suggestion waiting (Unfiled ones and a whole-library review alike)
  const lrN = lrLeft().length;
  $("#btn-review").textContent = lrN ? `Review suggestions (${lrN})` : "Review suggestions";
  $("#btn-review").hidden = lrN === 0 && !reviewOpen();
  $("#btn-review").classList.toggle("active", view.type === "libreview");
  $("#btn-tidy").hidden = unfiled === 0;
  for (const s of ["ok", "broken", "moved", "unknown", "unsafe"]) $(`#count-${s}`).textContent = count((b) => linkStatus(b) === s);
  $("#li-unsafe").hidden = $("#count-unsafe").textContent === "0" && view.type !== "unsafe";
  unsafeHrefs = new Map(pagemarks.filter((b) => linkStatus(b) === "unsafe").map((b) => [parseUrl(b.url)?.href || b.url, b]));
  pmHrefs = new Map(pagemarks.map((b) => [parseUrl(b.url)?.href || b.url, b]));
  $("#count-changed").textContent = count(driftActive);
  $("#li-changed").hidden = $("#count-changed").textContent === "0" && view.type !== "changed";
  $("#count-http").textContent = count(isHttp);
  $("#li-http").hidden = $("#count-http").textContent === "0" && view.type !== "http";
  $("#count-trash").textContent = trashed.length;
  $("#trash-nav").hidden = !trashed.length && view.type !== "trash";
  const checked = count((b) => linkStatus(b) !== "pending");
  $("#health-note").textContent = checked ? "" : "Links are checked every day.";

  // Sidebar nav state
  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === view.type);
  });

  // Folder tree
  const tree = buildTree();
  const emptyN = emptyFolders().length;
  $("#folders-remove-empty").hidden = !emptyN;
  $("#folders-remove-empty").textContent = `Remove empty folders (${emptyN})`;
  const fl = $("#folder-list");
  fl.replaceChildren(...renderTree(tree, 0));
  if (!tree.children.size) fl.append(el("li", { class: "muted", text: "None yet" }));
  const allFolders = allFolderPaths();
  const opts = () => allFolders.map((f) => el("option", { value: f }));
  $("#folder-options").replaceChildren(...opts());

  // Tags
  const tagCounts = new Map();
  for (const b of pagemarks) for (const t of b.tags || []) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  const tags = [...tagCounts.keys()].sort((a, b) => a.localeCompare(b));
  const tl = $("#tag-list");
  tl.replaceChildren(...tags.map((t) => el("button", {
    class: "chip" + (view.type === "tag" && view.value === t ? " active" : ""),
    onclick: () => setView({ type: "tag", value: t }),
    text: `${t} (${tagCounts.get(t)})`
  })));
  if (!tags.length) tl.append(el("span", { class: "muted", text: "None yet" }));

  // List
  $("#view-title").textContent = viewTitle();
  renderHoliday();
  $("#folder-tools").hidden = view.type !== "folder" || !!$("#search").value.trim();
  if (view.type === "folder") {
  }
  $("#folder-delete").hidden = !(view.type === "folder" && !pagemarks.some((b) => b.folder && isInside(b.folder, view.value)));
  // v199: every suggestion is reviewed on one Suggestions page
  $("#libreview").hidden = view.type !== "libreview";
  $("#btn-filters").hidden = view.type === "libreview";   // not needed while reviewing
  if (view.type === "libreview") {
    for (const id of ["#home", "#list", "#sort-wrap", "#empty", "#bulk-bar", "#ext-card", "#lib-welcome"]) $(id).hidden = true;
    renderLibReview();
    return;
  }
  $("#trash-note").hidden = view.type !== "trash" || !!$("#search").value.trim();
  if (view.type === "trash" && !$("#search").value.trim()) {
    for (const id of ["#home", "#sort-wrap", "#bulk-bar", "#ext-card", "#https-all"]) $(id).hidden = true;
    renderTrash();
    return;
  }

  const items = filtered();
  const onHome = view.type === "home" && !$("#search").value.trim();
  $("#home").hidden = !onHome;
  renderExtCard(onHome);
  $("#list").hidden = onHome;
  $("#sort-wrap").hidden = onHome;
  if (onHome) {
    renderHome(items);
    $("#empty").hidden = true;
    $("#bulk-bar").hidden = true;
    return;
  }
  const cards = listCards(items);
  $("#list").replaceChildren(...cards);
  $("#empty").hidden = cards.length > 0;
  if (!cards.length) {
    const q = $("#search").value.trim();
    const inFolder = view.type === "folder" && !q;
    $("#empty-title").textContent = q ? `Nothing matches “${q}”.` : inFolder ? "This folder is empty." : "No Pagemarks here yet.";
    $("#empty-hint").textContent = q ? "Search looks through all your Pagemarks: titles, addresses, notes, tags and folders."
      : inFolder
      ? (editing ? "Drag Pagemarks onto it in the sidebar, or tick them elsewhere and use Move to folder…" : "Click Organize to move Pagemarks here.")
      : "Click + Add to save a Pagemark, or import your favorites in Settings.";
  }
  renderBulkBar(items);
  renderHttpsAll(items);
}

// Simple outline folder icon (drawn in the site's green)
function folderIcon() {
  const box = el("span", { class: "sub-icon", "aria-hidden": "true" });
  box.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5V18a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9.5a2 2 0 0 0-2-2h-7.2l-1.7-2.2A2 2 0 0 0 8.5 4.5H5a2 2 0 0 0-2 2v1z"/></svg>';
  return box;
}

// Folders in reading order: Unfiled first, then A–Z, each folder followed by its sub-folders
function cmpPath(a, b) {
  if (a === b) return 0;
  if (a === "") return -1;
  if (b === "") return 1;
  const A = a.split(" / "), B = b.split(" / ");
  for (let i = 0; i < Math.min(A.length, B.length); i++) {
    const c = A[i].localeCompare(B[i], undefined, { sensitivity: "base", numeric: true });
    if (c) return c;
  }
  return A.length - B.length;
}

// Every list (a folder, All Pagemarks, Read later, a tag, search results, link health) shows its
// Pagemarks grouped by folder, one card per folder like Home's, in a single column.
// In a folder, its sub-folders follow as cards of their own. In Organize, empty sub-folders show
// too, as places to drag Pagemarks.
function listCards(items) {
  const inFolder = view.type === "folder" && !$("#search").value.trim();
  const groups = new Map();
  if (inFolder && editing) {
    groups.set(view.value, []);
    for (const p of allFolderPaths()) if (isInside(p, view.value)) groups.set(p, []);
  }
  for (const b of items) {
    const g = b.folder || "";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(b);
  }
  return [...groups.keys()].sort(cmpPath).map((g) => {
    const list = groups.get(g);
    const current = inFolder && g === view.value;
    const parts = g ? g.split(" / ") : ["Unfiled"];
    const heading = el("h3", { class: "home-group-title", title: g || "Unfiled" }, folderIcon(),
      el("span", { class: "hg-name" },
        parts.length > 1 ? el("span", { class: "hg-parent", text: parts.slice(0, -1).join(" / ") + " / " }) : null,
        parts[parts.length - 1]));
    if (!current) heading.addEventListener("click", () => setView(g ? { type: "folder", value: g } : { type: "unfiled", value: null }));
    const body = list.length ? el("ul", { class: "bm-list" }, ...list.map(renderItem))
      : el("p", { class: "home-hint", text: "Empty. Drag Pagemarks here, or onto this folder in the sidebar." });
    const card = el("section", { class: "home-group list-group" + (current ? "" : " linked") }, heading, body);
    if (editing && g) makeDropTarget(card, g);
    return card;
  });
}

function linkBadge(b) {
  const s = linkStatus(b);
  // Each dot has a text name too, so the status isn't shown by color alone
  const dot = (cls, label) => el("span", { class: "dot " + cls, title: label, role: "img", "aria-label": label });
  if (s === "pending") return dot("dot-pending", "Not checked yet");
  if (b.markedBroken) return dot("dot-broken", "Broken (marked by you)");
  if (s === "unsafe") return dot("dot-unsafe", "May be unsafe: " + riskText(b));
  if (confirmedOk(b)) return dot("dot-ok dot-confirmed", "Working · you confirmed it on " + fmtDate(confirmedOn(b)) + " (the checker can't reach this site)");
  const when = b.link.checkedAt && b.link.checkedAt.toDate ? " · checked " + fmtDate(b.link.checkedAt.toDate()) : "";
  const why = b.link.reason ? ` (${b.link.reason})` : "";
  return dot("dot-" + s, (certWarning(b) ? "Security warning" : LINK_LABEL[s]) + why + when);
}

function renderItem(b) {
  const host = hostOf(b.archivedFrom || b.url);   // v218: an archived copy still shows the original site
  const safeHref = parseUrl(b.url) ? parseUrl(b.url).href : "#";
  const s = linkStatus(b);

  const box = el("input", { type: "checkbox", class: "pick", "aria-label": "Select" });
  box.checked = selected.has(b.id);
  box.addEventListener("change", () => { box.checked ? selected.add(b.id) : selected.delete(b.id); render(); });

  const fav = el("div", { class: "fav", "aria-hidden": "true" });
  if (host) {
    fav.append(favImg(b, host, fav));
  } else fav.textContent = "?";

  const title = el("a", { class: "bm-title", href: safeHref, target: "_blank", rel: "noopener noreferrer" }, ...titleParts(b.title || host || b.url));
  // The status dot sits in its own column, so a long title wraps beside it instead of below it
  const titleText = el("div", { class: "title-text" }, title);
  if (b.pinned) titleText.prepend(pinIcon());
  if (s === "broken") titleText.append(el("span", { class: "pill pill-broken", text: certWarning(b) ? "Security warning" : "Broken" }));
  if (s === "unsafe") titleText.append(el("span", { class: "pill pill-unsafe", text: "May be unsafe" }));
  if (driftActive(b)) titleText.append(el("span", { class: "pill pill-moved", text: "Looks different" }));
  if (s === "moved") titleText.append(el("span", { class: "pill pill-moved", text: "Moved" }));
  if (isHttp(b)) titleText.append(httpMark("edit-only"));
  if (b.readLater) titleText.append(el("span", { class: "later-badge", text: "Read later" }));
  const titleLine = el("div", { class: "title-line" }, linkBadge(b), titleText);

  const meta = el("div", { class: "bm-meta" });
  meta.append(host);
  if (b.archivedFrom) meta.append(el("span", { class: "meta-why why-archived", text: " · Archived copy" }));
  // What's wrong, in a quiet word after the address (Organize shows these as pills instead).
  // "Couldn't check" has no pill, so its word shows in Organize too.
  const why = s === "broken" ? [certWarning(b) ? "Security warning" : "Broken", "why-broken"] : s === "moved" ? ["Moved", "why-moved"]
    : driftActive(b) ? ["Looks different", "why-moved"] : s === "unknown" ? ["Couldn't check", "why-unknown"] : null;
  if (why) meta.append(el("span", { class: "meta-why " + why[1] + (s === "unknown" ? "" : " calm-only"), text: " · " + why[0] }));
  // When it was saved: a detail for Organize, not for everyday browsing
  meta.append(el("span", { class: "edit-only", text: " · Saved " + fmtDate(dateOf(b)) }));
  // The folder isn't repeated here: each list card's heading already names it

  const body = el("div", { class: "bm-body" }, titleLine, meta);

  // Delete right from the problem list (Organize only). In the link-health views every row has its
  // own Delete beside Edit instead, so this one isn't repeated there.
  const inHealth = HEALTH_VIEWS.includes(view.type) && !$("#search").value.trim();
  const delBtn = () => inHealth ? "" : el("button", { class: "btn small danger edit-only", text: "Delete", onclick: () => deleteOne(b) });
  const archiveLink = () => (b.link && b.link.archiveUrl)
    ? el("a", { href: b.link.archiveUrl, target: "_blank", rel: "noopener noreferrer", text: "Open the archived copy" })
    : el("a", { href: "https://web.archive.org/web/*/" + b.url, target: "_blank", rel: "noopener noreferrer", text: "Look for an archived copy" });
  if (driftActive(b)) {
    body.append(el("div", { class: "fix-row" },
      el("span", { text: `This page looks very different from when you saved it. It's now titled “${b.link.drift.title}”. If it's not what you saved:` }), " ",
      archiveLink(), " ",
      el("button", { class: "btn small", text: "Mark as broken", onclick: () => setMarkedBroken(b, true) }), " ",
      el("button", { class: "btn small", text: "It's fine", onclick: () => setChangeOk(b) }), " ", delBtn()));
  }
  if (s === "unsafe") {
    body.append(el("div", { class: "fix-row unsafe-row" },
      el("span", { text: riskText(b) + " Opening it isn't recommended." }), " ",
      archiveLink(), " ",
      el("button", { class: "btn small", text: "Mark as broken", onclick: () => setMarkedBroken(b, true) }), " ",
      el("button", { class: "btn small", text: "It's fine", onclick: () => setRiskOk(b) }), " ", delBtn()));
  }
  if (s === "broken" && certWarning(b)) {
    // The page isn't gone: browsers warn about this address. Offer the form that works.
    const fix = el("div", { class: "fix-row" },
      el("span", { text: `Browsers show a security warning here: ${b.link.reason || "the site's security certificate has a problem"}.` }));
    if (b.link.alt) fix.append(" ", el("span", { text: "This address works instead:" }), " ",
      el("button", { class: "btn small", text: "Use " + (parseUrl(b.link.alt)?.hostname || b.link.alt), onclick: () => useAlt(b) }));
    fix.append(" ", delBtn());
    body.append(fix);
  } else if (s === "broken") {
    const reason = !b.markedBroken && b.link && b.link.reason ? `: ${b.link.reason}` : "";
    const fix = el("div", { class: "fix-row" },
      el("span", { text: b.markedBroken ? "You marked this page as broken." : `This page no longer loads${reason}.` }), " ", archiveLink());
    if (b.link && b.link.archiveUrl) fix.append(" ", el("button", { class: "btn small", text: "Use the archived copy", onclick: () => useArchive(b) }));
    // v220: the page may live on at a new address. Edit can change it, but that wasn't obvious.
    fix.append(" ", el("button", { class: "btn small", text: "New address…", onclick: () => openNewAddress(b) }));
    if (b.markedBroken) fix.append(" ", el("button", { class: "btn small", text: "Not broken", onclick: () => setMarkedBroken(b, false) }));
    fix.append(" ", delBtn());
    body.append(fix);
    body.append(el("div", { class: "fix-row muted new-address-tip", text: "Found the page somewhere else? Use New address… to point this Pagemark there. Its notes, tags, star and saved date stay." }));
    if (!b.markedBroken && weakBroken(b)) body.append(el("div", { class: "fix-row" },
      el("span", { text: "Some sites turn away automated checks. If it opens for you:" }), " ",
      el("button", { class: "btn small", text: "It works", onclick: () => setConfirmed(b, true) })));
  }
  if (s === "unknown") {
    const why = b.link && b.link.reason ? ` (${b.link.reason})` : "";
    const again = confirmedOn(b) ? " It's been 6 months since you confirmed it." : "";
    body.append(el("div", { class: "fix-row" },
      el("span", { text: "The checker couldn't verify this page" + why + "." + again + " Open it and let Pagemarks know:" }), " ",
      el("button", { class: "btn small", text: "It works", onclick: () => setConfirmed(b, true) }), " ",
      el("button", { class: "btn small", text: "Mark as broken", onclick: () => setMarkedBroken(b, true) }), " ",
      archiveLink()));
  }
  if (b.archivedFrom) {
    const when = snapshotDate(b.url);
    body.append(el("div", { class: "fix-row edit-only" },
      el("span", { text: `This opens the Internet Archive's copy${when ? " from " + fmtDate(when) : ""}, because the original page no longer loads. The original address was ` }),
      el("span", { class: "mono", text: hostOf(b.archivedFrom) + (parseUrl(b.archivedFrom)?.pathname || "") }), ". ",
      el("button", { class: "btn small", text: "Use the original address", onclick: () => useOriginal(b) })));
  }
  if (confirmedOk(b)) {
    const until = new Date(confirmedOn(b).getTime() + CONFIRM_DAYS * 24 * 3600 * 1000);
    body.append(el("div", { class: "fix-row confirmed-note" },
      el("span", { text: `You confirmed this page works on ${fmtDate(confirmedOn(b))}. The checker still watches it, and Pagemarks will ask again in ${until.toLocaleDateString(undefined, { month: "long", year: "numeric" })}.` }), " ",
      el("button", { class: "btn small", text: "Undo", onclick: () => setConfirmed(b, false) })));
  }
  if (isHttp(b)) {
    const fix = el("div", { class: "fix-row" });
    const https = b.link && b.link.https;
    if (https === "no") fix.append(el("span", { text: "This address isn't secure (http), and the website doesn't offer a secure version." }));
    else {
      fix.append(el("span", { text: https === "yes" ? "This address isn't secure (http). Its secure version works:" : "This address isn't secure (http). If its secure version opens for you:" }), " ");
      if (https !== "yes") fix.append(el("a", { href: httpsOf(b.url), target: "_blank", rel: "noopener noreferrer", text: "Open the secure version" }), " ");
      fix.append(el("button", { class: "btn small", text: "Use https", onclick: () => useHttps(b) }));
    }
    body.append(fix);
  }
  if (s === "moved" && b.link.finalUrl) {
    if (suspiciousMove(b.url, b.link.finalUrl)) body.append(el("div", { class: "fix-row warn-text", text: "Goes to a home or sign-in page, so the original may be gone." }));
    body.append(el("div", { class: "fix-row" },
      el("span", { text: "Now goes to " }),
      el("span", { class: "mono", text: hostOf(b.link.finalUrl) + (parseUrl(b.link.finalUrl)?.pathname || "") }),
      " ",
      el("button", { class: "btn small", text: "Update link", onclick: () => updateLink(b) })
    ));
  }

  if (b.description) body.append(el("p", { class: "bm-desc", text: b.description }));
  if (b.notes) body.append(el("p", { class: "bm-notes", text: b.notes }));
  if ((b.tags || []).length) {
    body.append(el("div", { class: "bm-tags" },
      ...b.tags.map((t) => el("button", { class: "chip", text: t, onclick: () => setView({ type: "tag", value: t }) }))));
  }

  const actions = el("div", { class: "bm-actions" },
    el("button", {
      class: "btn small", title: b.pinned ? "Unpin from the top of its folder" : "Pin to the top of its folder",
      text: b.pinned ? "Unpin" : "Pin",
      onclick: () => updateDoc(doc(pmCol(), b.id), { pinned: !b.pinned, updatedAt: serverTimestamp() })
    }),
    el("button", {
      class: "btn small",
      title: b.readLater ? "Mark as read" : "Read later",
      text: b.readLater ? "✓ Read" : "Later",
      onclick: () => updateDoc(doc(pmCol(), b.id), { readLater: !b.readLater, updatedAt: serverTimestamp() })
    }),
    el("button", { class: "btn small", text: "Edit", onclick: () => openEdit(b) })
  );
  if (inHealth) actions.append(el("button", { class: "btn small danger", text: "Delete", onclick: () => deleteOne(b) }));

  const side = el("div", { class: "bm-side" }, starButton(b), actions);
  const li = el("li", { class: "bm" + (selected.has(b.id) ? " picked" : "") + (b.pinned ? " pinned" : ""), draggable: editing ? "true" : "false" }, box, fav, body, side);
  li.addEventListener("dragstart", (e) => {
    if (e.target !== li) return;
    const ids = selected.has(b.id) ? [...selected] : [b.id];
    e.dataTransfer.setData("application/x-pm-ids", JSON.stringify(ids));
    e.dataTransfer.effectAllowed = "move";
    document.body.classList.add("dragging");
    if (ids.length > 1) {
      const ghost = el("div", { class: "drag-ghost", text: `${ids.length} Pagemarks` });
      document.body.append(ghost);
      e.dataTransfer.setDragImage(ghost, 10, 10);
      setTimeout(() => ghost.remove(), 0);
    }
  });
  li.addEventListener("dragend", endDrag);
  return li;
}

async function setMarkedBroken(b, on) {
  const data = { markedBroken: on, updatedAt: serverTimestamp() };
  if (on) data.confirmedWorking = null;
  await updateDoc(doc(pmCol(), b.id), data);
  toast(on ? "Marked as broken. It's now listed under Broken." : "No longer marked as broken.");
}

async function setChangeOk(b) {
  await updateDoc(doc(pmCol(), b.id), { changeOk: b.link.drift.title, updatedAt: serverTimestamp() });
  toast("OK. Pagemarks will tell you if it changes again.");
}

async function setRiskOk(b) {
  const ok = await ask({
    title: "Keep this Pagemark?",
    text: "Only choose this if you're sure the website is still the one you saved.\n\nPagemarks will warn you again if the checker finds a different problem.",
    ok: "It's fine", cancel: "Cancel"
  });
  if (!ok) return;
  await updateDoc(doc(pmCol(), b.id), { riskOk: b.link.risk.kind, updatedAt: serverTimestamp() });
  toast("OK. The warning is gone, and the checker keeps watching it.");
}

async function setConfirmed(b, on) {
  await updateDoc(doc(pmCol(), b.id), { confirmedWorking: on ? serverTimestamp() : null, markedBroken: false, updatedAt: serverTimestamp() });
  toast(on ? "Thanks. It's now listed under Working, and the checker keeps watching it." : "Back to Couldn't check.");
}

// Switch a Pagemark from http:// to https:// (same page, so its link status stays)
async function useHttps(b) {
  const u = parseUrl(httpsOf(b.url));
  if (!u) return;
  try {
    await updateDoc(doc(pmCol(), b.id), { url: u.href, normUrl: normalizeUrl(u.href), ...(b.link ? { link: { ...b.link, https: null } } : {}), updatedAt: serverTimestamp() });
  } catch (e) { console.error(e); toast("Couldn't change it. Are you online?"); }
}

// Security warning: switch to the other www form, which the checker found works
async function useAlt(b) {
  const u = parseUrl(b.link.alt);
  if (!u) return;
  try {
    await updateDoc(doc(pmCol(), b.id), {
      url: u.href, normUrl: normalizeUrl(u.href),
      link: { ...b.link, status: "ok", reason: "", fails: 0, cert: false, weak: false, alt: "" }, confirmedWorking: null,
      updatedAt: serverTimestamp()
    });
    toast("Switched to " + u.hostname + ".");
  } catch (e) { console.error(e); toast("Couldn't change it. Are you online?"); }
}

// ---------- v218: keep a page that now lives only in the Internet Archive ----------
// The Pagemark's address becomes the archived copy the checker found (always https), so it opens
// and checks like any working page. Title, folder, notes, tags, star and pin stay. The original
// address is kept in archivedFrom; "Use the original address" (Organize) switches back.
const archiveHttps = (u) => String(u || "").replace(/^http:\/\/web\.archive\.org\//i, "https://web.archive.org/");
function snapshotDate(u) {
  const m = /web\.archive\.org\/web\/(\d{4})(\d{2})(\d{2})/i.exec(u || "");
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
}
async function useArchive(b) {
  const u = parseUrl(archiveHttps(b.link && b.link.archiveUrl));
  if (!u) return;
  try {
    await updateDoc(doc(pmCol(), b.id), {
      url: u.href, normUrl: normalizeUrl(u.href), archivedFrom: b.url,
      link: { status: "ok", code: 200, finalUrl: "", reason: "", fails: 0, archiveUrl: "", risk: null, reg: null, scan: null, drift: null, browser: null },
      markedBroken: false, confirmedWorking: null, riskOk: null, changeOk: null,
      updatedAt: serverTimestamp()
    });
    toast("Done. It now opens the archived copy, and it's listed under Working.");
  } catch (e) { console.error(e); toast("Couldn't change it. Are you online?"); }
}
async function useOriginal(b) {
  const u = parseUrl(b.archivedFrom);
  if (!u) return;
  try {
    await updateDoc(doc(pmCol(), b.id), {
      url: u.href, normUrl: normalizeUrl(u.href), archivedFrom: null, link: { status: "pending" },
      markedBroken: false, confirmedWorking: null, riskOk: null, changeOk: null,
      updatedAt: serverTimestamp()
    });
    toast("Back to the original address. The link check will look at it tonight.");
  } catch (e) { console.error(e); toast("Couldn't change it. Are you online?"); }
}

async function updateLink(b) {
  const u = parseUrl(b.link.finalUrl);
  if (!u) return;
  await updateDoc(doc(pmCol(), b.id), {
    url: u.href, normUrl: normalizeUrl(u.href),
    link: { ...b.link, status: "ok", finalUrl: "", reason: "", fails: 0, risk: null, reg: null, scan: null, drift: null, browser: null }, confirmedWorking: null, riskOk: null, changeOk: null,
    updatedAt: serverTimestamp()
  });
}

function setView(v, { fromAddress = false } = {}) {
  closeAdmin();
  hideUndo();
  view = v;
  clearSearch();   // search covers everything, so going somewhere ends it
  selected.clear();
  document.querySelector(".sidebar").classList.remove("open");
  if (!fromAddress) syncAddress(true);   // v227: a new step for Back
  render();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// ---------- v227: each view has its own address ----------
// Home is www.pagemarks.com; the others go after the #, which never reaches the server, so this
// works on any static host (GitHub Pages, Cloudflare Pages). Back and Forward step through views,
// and Refresh keeps your place. Folder "Music / Guitar" is #folder=Music/Guitar, spaces as +.
const ORGANIZE_VIEWS = ["ok", "broken", "moved", "unknown", "unsafe", "changed", "http", "trash"];
const ADDRESS_VIEWS = ["all", "later", "unfiled", ...ORGANIZE_VIEWS];
const addrPart = (t) => t.replace(/%/g, "%25").replace(/\+/g, "%2B").replace(/#/g, "%23").replace(/ /g, "+");
const addrUnpart = (t) => { const u = t.replace(/\+/g, " "); try { return decodeURIComponent(u); } catch { return u; } };
function viewToHash(v) {
  if (v.type === "folder" && v.value) return "#folder=" + v.value.split(" / ").map(addrPart).join("/");
  if (v.type === "tag" && v.value) return "#tag=" + addrPart(v.value);
  if (v.type === "libreview") return "#suggestions";
  if (ADDRESS_VIEWS.includes(v.type)) return "#" + v.type;
  return "";   // Home
}
// The view an address names, or null when the # belongs to something else (#edit=, #save?, …)
function hashToView(h) {
  if (!h || h === "#") return { type: "home", value: null };
  let m;
  if ((m = /^#folder=(.+)$/.exec(h))) return { type: "folder", value: cleanFolder(addrUnpart(m[1])) };
  if ((m = /^#tag=(.+)$/.exec(h))) return { type: "tag", value: addrUnpart(m[1]) };
  if (h === "#suggestions") return { type: "libreview", value: null };
  return ADDRESS_VIEWS.includes(h.slice(1)) ? { type: h.slice(1), value: null } : null;
}
const sameView = (a, b) => a.type === b.type && (a.value || null) === (b.value || null);
// Can this view be shown? A folder or tag that's gone (renamed, deleted, an old bookmark) can't.
function viewExists(v) {
  if (v.type === "folder") return allFolderPaths().includes(v.value) || !metaLoaded;
  if (v.type === "tag") return pagemarks.some((b) => (b.tags || []).includes(v.value));
  if (v.type === "libreview") return reviewOpen() || lrAll().length > 0;
  return true;
}
// Put the current view in the address bar: push = a new step for Back; otherwise replace this one
function syncAddress(push = false) {
  if (QUICK || !pmLoaded) return;
  if (location.hash && hashToView(location.hash) === null) return;   // another link (#edit=…) is being handled
  const h = viewToHash(view);
  if (location.hash === h || (!h && !location.hash)) return;
  const url = location.pathname + location.search + h;
  try { push ? history.pushState({ pmOrg: editing ? 1 : 0 }, "", url) : history.replaceState(history.state, "", url); } catch { /* ignore */ }
}
// Back, Forward, or an address typed or opened from a bookmark
function showAddressView({ first = false } = {}) {
  if (QUICK || !pmLoaded) return;
  let v = hashToView(location.hash || "");
  if (!v) return;
  if (!viewExists(v)) v = { type: "home", value: null };
  if (ORGANIZE_VIEWS.includes(v.type) && !editing) { view = v; setEditing(true, { fromAddress: true }); }
  if (first) { view = v; syncAddress(); return; }   // the first drawing follows straight after
  if (!sameView(v, view)) setView(v, { fromAddress: true });
  else syncAddress();
}
window.addEventListener("popstate", (e) => {
  showAddressView();
  // v228: stepping back past where Organize was turned on turns it off
  const v = hashToView(location.hash || "");
  if (editing && !(e.state && e.state.pmOrg) && !(v && ORGANIZE_VIEWS.includes(v.type))) setEditing(false, { fromAddress: true });
});
window.addEventListener("hashchange", () => showAddressView());

// ---------- Search ----------
// Search always covers all your Pagemarks. Going to any page (Home, a folder, a tag) clears it.
function syncSearchClear() { $("#search-clear").hidden = !$("#search").value; }
function clearSearch() { $("#search").value = ""; syncSearchClear(); }

document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (btn.dataset.view === "home") clearSearch();
    setView({ type: btn.dataset.view, value: null });
  });
});
$("#brand-home").addEventListener("click", (e) => {
  closeAdmin();
  e.preventDefault();
  clearSearch();
  setView({ type: pagemarks.some((b) => b.starred) ? "home" : "all", value: null });
});
syncSearchClear();   // in case the browser restored a search after a reload
$("#search").addEventListener("input", () => { closeAdmin(); syncSearchClear(); selected.clear(); render(); });
$("#search").addEventListener("keydown", (e) => {
  if (e.key === "Escape" && $("#search").value) {
    e.preventDefault();
    e.stopPropagation();   // Esc here only clears the search (it doesn't also leave Organize)
    clearSearch(); selected.clear(); render();
  }
});
$("#search-clear").addEventListener("click", () => {
  clearSearch(); selected.clear(); render();
  $("#search").focus();
});
$("#btn-filters").addEventListener("click", () => document.querySelector(".sidebar").classList.toggle("open"));
$("#sort").addEventListener("change", render);

// ---------- Folders: move, rename, drag and drop ----------
const parentOf = (path) => path.includes(" / ") ? path.slice(0, path.lastIndexOf(" / ")) : "";
const nameOf = (path) => path.split(" / ").pop();
const isInside = (path, folder) => path === folder || path.startsWith(folder + " / ");

function endDrag() {
  document.body.classList.remove("dragging", "dragging-folder");
  document.querySelectorAll(".drop-over").forEach((n) => n.classList.remove("drop-over"));
}

// Rewrites every Pagemark under `from` so it sits under `to` instead (merges if `to` exists).
async function relocateFolder(from, to) {
  if (from === to) return 0;
  relocating++;
  try { return await relocateFolderNow(from, to); }
  finally { relocating--; syncFolders(); }
}

async function relocateFolderNow(from, to) {
  const affected = pagemarks.filter((b) => b.folder && isInside(b.folder, from));
  // Update the folder list first so the old folder doesn't linger as an empty copy
  if (extraFolders.some((p) => isInside(p, from))) {
    await saveExtraFolders(extraFolders.map((p) => (isInside(p, from) ? to + p.slice(from.length) : p)));
    const move = (p) => (isInside(p, from) ? to + p.slice(from.length) : p);
    if (homePins.some((p) => isInside(p, from))) await saveHomePins(homePins.map(move));
    if (homeWide.some((w) => isInside(w.p, from))) await saveHomeWideList(homeWide.map((w) => ({ ...w, p: move(w.p) })));
  }
  for (let i = 0; i < affected.length; i += 400) {
    const batch = writeBatch(db);
    for (const b of affected.slice(i, i + 400)) {
      batch.update(doc(pmCol(), b.id), { folder: to + b.folder.slice(from.length), updatedAt: serverTimestamp() });
    }
    await batch.commit();
  }
  // Keep open/closed state and the current view pointing at the new place
  expanded = new Set([...expanded].map((p) => (isInside(p, from) ? to + p.slice(from.length) : p)));
  const parent = parentOf(to);
  if (parent) expanded.add(parent);
  saveExpanded();
  if (view.type === "folder" && isInside(view.value, from)) view = { type: "folder", value: to + view.value.slice(from.length) };
  render();
  return affected.length;
}

async function moveFolder(from, destParent) {
  if (destParent && isInside(destParent, from)) { toast("A folder can't go inside itself."); return; }
  if (parentOf(from) === destParent) return;
  const to = destParent ? destParent + " / " + nameOf(from) : nameOf(from);
  const n = await relocateFolder(from, to);
}

async function movePagemarksTo(ids, folder) {
  for (let i = 0; i < ids.length; i += 400) {
    const batch = writeBatch(db);
    for (const id of ids.slice(i, i + 400)) batch.update(doc(pmCol(), id), { folder, folderMovedAt: serverTimestamp(), updatedAt: serverTimestamp() });
    await batch.commit();
  }
  for (const id of ids) selected.delete(id);
  const parent = parentOf(folder);
  if (parent) { expanded.add(parent); saveExpanded(); }
}

function makeDropTarget(node, folderPath) {
  node.addEventListener("dragover", (e) => {
    const types = [...e.dataTransfer.types];
    if (!types.includes("application/x-pm-folder") && !types.includes("application/x-pm-ids")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    node.classList.add("drop-over");
  });
  node.addEventListener("dragleave", () => node.classList.remove("drop-over"));
  node.addEventListener("drop", async (e) => {
    e.preventDefault();
    endDrag();
    const folder = e.dataTransfer.getData("application/x-pm-folder");
    const ids = e.dataTransfer.getData("application/x-pm-ids");
    if (folder) await moveFolder(folder, folderPath);
    else if (ids && folderPath) await movePagemarksTo(JSON.parse(ids), folderPath);
  });
}
makeDropTarget($("#folders-heading"), "");

// Move / rename dialog
const dlgFolder = $("#dlg-folder");
let folderMode = null;

function allFolderPaths() {
  const set = new Set();
  for (const f of [...pagemarks.map((b) => b.folder), ...extraFolders]) {
    if (!f) continue;
    const parts = f.split(" / ");
    for (let i = 1; i <= parts.length; i++) set.add(parts.slice(0, i).join(" / "));
  }
  return [...set].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

function openFolderDialog(mode, parentForNew = "") {
  if (mode !== "new" && view.type !== "folder") return;
  folderMode = mode;
  newFolderParent = parentForNew;
  const path = view.value;
  $("#folder-error").hidden = true;
  $("#folder-rename-wrap").hidden = false;
  if (mode === "new") {
    $("#folder-heading").textContent = parentForNew ? `New folder inside “${nameOf(parentForNew)}”` : "New folder";
    $("#folder-sub").textContent = parentForNew ? parentForNew : "At the top level";
    $("#folder-newname").value = "";
    $("#folder-newname").placeholder = "e.g. Blockchain";
    $("#folder-ok").textContent = "Create";
    dlgFolder.showModal();
    $("#folder-newname").focus();
    return;
  }
  $("#folder-newname").placeholder = "";
  if (mode === "move") {
    dlgFolderPickMove(path);
    return;
  } else {
    $("#folder-heading").textContent = `Rename “${nameOf(path)}”`;
    $("#folder-sub").textContent = parentOf(path) ? `Inside “${parentOf(path)}”` : "";
    $("#folder-newname").value = nameOf(path);
    $("#folder-ok").textContent = "Rename";
  }
  dlgFolder.showModal();
  $("#folder-newname").focus();
}

let newFolderParent = "";
$("#folder-move").addEventListener("click", () => openFolderDialog("move"));
$("#folder-new").addEventListener("click", () => openFolderDialog("new", view.value));
$("#folder-new-top").addEventListener("click", () => openFolderDialog("new", ""));
$("#folder-delete").addEventListener("click", async () => {
  const path = view.value;
  if (!(await ask({ title: `Delete the folder “${nameOf(path)}”?`, text: "It's empty, so nothing else is deleted.", ok: "Delete", danger: true }))) return;
  await saveExtraFolders(extraFolders.filter((p) => !isInside(p, path)));
  if (homePins.some((p) => isInside(p, path))) await saveHomePins(homePins.filter((p) => !isInside(p, path)));
  if (homeWide.some((w) => isInside(w.p, path))) await saveHomeWideList(homeWide.filter((w) => !isInside(w.p, path)));
  setView(parentOf(path) ? { type: "folder", value: parentOf(path) } : { type: "all", value: null });
});
$("#folder-rename").addEventListener("click", () => openFolderDialog("rename"));
$("#folder-cancel").addEventListener("click", () => dlgFolder.close());

$("#form-folder").addEventListener("submit", async (e) => {
  e.preventDefault();
  const path = view.value;
  if (folderMode === "new") {
    const name = $("#folder-newname").value.trim();
    const err = $("#folder-error");
    if (!name) { err.textContent = "Please type a name."; err.hidden = false; return; }
    if (name.includes("/")) { err.textContent = "Folder names can't contain “/”."; err.hidden = false; return; }
    if (!textAllowed(name)) { err.textContent = "That name isn't allowed under Pagemarks' content rules."; err.hidden = false; countRefusals(1); return; }
    const full = newFolderParent ? newFolderParent + " / " + name : name;
    if (allFolderPaths().some((p) => p.toLowerCase() === full.toLowerCase())) { err.textContent = "A folder with that name is already here."; err.hidden = false; return; }
    dlgFolder.close();
    await saveExtraFolders([...extraFolders, full]);
    if (newFolderParent) { expanded.add(newFolderParent); saveExpanded(); }
    setView({ type: "folder", value: full });
    toast(`Created “${name}”. Drag Pagemarks onto it, or use Move to folder…`);
    return;
  }
  {
    const name = $("#folder-newname").value.trim();
    const err = $("#folder-error");
    if (!name) { err.textContent = "Please type a name."; err.hidden = false; return; }
    if (name.includes("/")) { err.textContent = "Folder names can't contain “/”. Use Move folder to put it inside another folder."; err.hidden = false; return; }
    if (!textAllowed(name)) { err.textContent = "That name isn't allowed under Pagemarks' content rules."; err.hidden = false; countRefusals(1); return; }
    dlgFolder.close();
    const parent = parentOf(path);
    const to = parent ? parent + " / " + name : name;
    const n = await relocateFolder(path, to);
  }
});

// ---------- Folder picker (used for every "choose a folder") ----------
let pickState = null;

function pickFolder({ title, ok = "Move here", current = null, here = null, allowNone = true, noneLabel = "Unfiled", exclude = () => false }) {
  pickState = { selected: current ?? null, here, allowNone, noneLabel, exclude, resolve: null, created: [] };
  $("#pick-title").textContent = title;
  $("#pick-ok").textContent = ok;
  $("#pick-search").value = "";
  $("#pick-error").hidden = true;
  $("#pick-new-row").hidden = true;
  renderPickList();
  const dlg = $("#dlg-pick");
  dlg.showModal();
  $("#pick-search").focus();
  const sel = $("#pick-list .pick-row.selected");
  if (sel) sel.scrollIntoView({ block: "center" });
  return new Promise((resolve) => { pickState.resolve = resolve; });
}

function finishPick(value) {
  const st = pickState;
  if (!st) return;
  pickState = null;
  $("#dlg-pick").close();
  st.resolve(value);
}

function renderPickList() {
  const st = pickState;
  const q = $("#pick-search").value.trim().toLowerCase();
  const paths = [...new Set([...allFolderPaths(), ...st.created])].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  const rows = [];
  const mk = (value, label, depth, sub) => {
    const row = el("li", { class: "pick-row" + (st.selected === value ? " selected" : ""), role: "option", tabindex: "0", style: `padding-left:${0.8 + depth * 1.25}rem` },
      value === "" ? el("span", { class: "pick-none-icon", "aria-hidden": "true" }) : folderIcon(),
      el("span", { class: "pick-name", text: label }),
      sub ? el("span", { class: "pick-sub", text: sub }) : null,
      st.here !== null && st.here === value ? el("span", { class: "pick-sub", text: "current" }) : null,
      el("span", { class: "pick-check", "aria-hidden": "true", text: st.selected === value ? "✓" : "" })
    );
    row.addEventListener("click", () => { st.selected = value; renderPickList(); });
    row.addEventListener("dblclick", () => finishPick(value));
    row.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); finishPick(value); } });
    return row;
  };
  if (st.allowNone && (!q || st.noneLabel.toLowerCase().includes(q))) rows.push(mk("", st.noneLabel, 0));
  for (const p of paths) {
    if (st.exclude(p)) continue;
    if (q) {
      if (!p.toLowerCase().includes(q)) continue;
      rows.push(mk(p, nameOf(p), 0, parentOf(p)));
    } else {
      rows.push(mk(p, nameOf(p), p.split(" / ").length - 1));
    }
  }
  if (!rows.length) rows.push(el("li", { class: "pick-empty muted", text: "No folder matches. Use + New folder to make one." }));
  $("#pick-list").replaceChildren(...rows);
  $("#pick-ok").disabled = st.selected === null;
  renderPickWhere();
}

// While making a new folder: where it will go (inside the highlighted folder, or at the top level)
function renderPickWhere() {
  const where = $("#pick-new-where");
  if (!pickState || $("#pick-new-row").hidden) { where.hidden = true; return; }
  const parent = pickState.selected || "";
  where.replaceChildren(...(parent
    ? ["Inside: ", el("strong", { text: parent }), ". Click another folder above to change it, or ",
       el("button", { type: "button", class: "link-btn", text: "put it at the top level", onclick: () => { pickState.selected = pickState.allowNone ? "" : null; renderPickList(); } }), "."]
    : ["Inside: ", el("strong", { text: "top level" }), ". Click a folder above to put it inside."]));
  where.hidden = false;
}

$("#pick-search").addEventListener("input", () => {
  renderPickList();
  // If the search leaves exactly one folder, select it so Enter moves there
  const only = [...document.querySelectorAll("#pick-list .pick-row")];
  if (only.length === 1) only[0].click();
});
$("#pick-search").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); if (pickState && pickState.selected !== null) finishPick(pickState.selected); }
  if (e.key === "ArrowDown") { e.preventDefault(); document.querySelector("#pick-list .pick-row")?.focus(); }
});
$("#pick-list").addEventListener("keydown", (e) => {
  const rows = [...document.querySelectorAll("#pick-list .pick-row")];
  const i = rows.indexOf(document.activeElement);
  if (e.key === "ArrowDown" && i < rows.length - 1) { e.preventDefault(); rows[i + 1].focus(); }
  if (e.key === "ArrowUp") { e.preventDefault(); (i > 0 ? rows[i - 1] : $("#pick-search")).focus(); }
});
$("#form-pick").addEventListener("submit", (e) => { e.preventDefault(); if (pickState && pickState.selected !== null) finishPick(pickState.selected); });
$("#pick-cancel").addEventListener("click", () => finishPick(null));
$("#dlg-pick").addEventListener("cancel", (e) => { e.preventDefault(); finishPick(null); });

// "+ New folder" inside the picker: creates it inside the highlighted folder (or at the top level)
// What you searched for becomes the new folder's name; the search clears so every folder shows again,
// ready to click the one it should go inside.
$("#pick-new").addEventListener("click", () => {
  if (!pickState) return;
  const typed = $("#pick-search").value.trim();
  $("#pick-new-row").hidden = false;
  $("#pick-new-name").placeholder = "New folder name";
  $("#pick-new-name").value = typed;
  if (typed) { $("#pick-search").value = ""; }
  renderPickList();
  document.querySelector("#pick-list .pick-row.selected")?.scrollIntoView({ block: "nearest" });
  $("#pick-new-name").focus();
});
$("#pick-new-cancel").addEventListener("click", () => { $("#pick-new-row").hidden = true; $("#pick-error").hidden = true; renderPickWhere(); });
async function createInPicker() {
  const st = pickState;
  const name = $("#pick-new-name").value.trim();
  const err = $("#pick-error");
  if (!name) { err.textContent = "Please type a name."; err.hidden = false; return; }
  if (name.includes("/")) { err.textContent = "Folder names can't contain “/”."; err.hidden = false; return; }
  if (!textAllowed(name)) { err.textContent = "That name isn't allowed under Pagemarks' content rules."; err.hidden = false; countRefusals(1); return; }
  const parent = st.selected || "";
  const full = parent ? parent + " / " + name : name;
  if (allFolderPaths().some((p) => p.toLowerCase() === full.toLowerCase())) { err.textContent = "That folder already exists here."; err.hidden = false; return; }
  err.hidden = true;
  st.created.push(full);
  st.selected = full;
  $("#pick-new-row").hidden = true;
  $("#pick-new-where").hidden = true;
  $("#pick-search").value = "";
  renderPickList();
  document.querySelector("#pick-list .pick-row.selected")?.scrollIntoView({ block: "center" });
  saveExtraFolders([...extraFolders, full]);
  if (parent) { expanded.add(parent); saveExpanded(); }
}
$("#pick-new-ok").addEventListener("click", createInPicker);
$("#pick-new-name").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); createInPicker(); } });

// Move a whole folder with the picker
async function dlgFolderPickMove(path) {
  const dest = await pickFolder({
    title: `Move “${nameOf(path)}” into…`, ok: "Move here",
    current: parentOf(path), noneLabel: "Top level (no parent folder)",
    exclude: (p) => isInside(p, path)
  });
  if (dest === null) return;
  await moveFolder(path, dest);
}

// Folder field in the Add / Edit dialog
function syncFolderField() {
  const v = $("#f-folder").value;
  $("#f-folder-label").textContent = v ? v : "Unfiled";
  $("#f-folder-btn").classList.toggle("empty", !v);
}
$("#f-folder-btn").addEventListener("click", async () => {
  const f = await pickFolder({ title: "Choose a folder", ok: "Choose", current: $("#f-folder").value });
  if (f === null) return;
  $("#f-folder").value = f;
  syncFolderField();
  setTimeout(refreshEditSuggest, 0);
});

// ---------- Star (Home) and Pin ----------
function starButton(b) {
  return el("button", {
    type: "button", class: "star-btn" + (b.starred ? " on" : ""),
    title: b.starred ? "Remove from Home" : "Add to Home", "aria-label": b.starred ? "Remove from Home" : "Add to Home",
    "aria-pressed": b.starred ? "true" : "false", text: b.starred ? "★" : "☆",
    onclick: (e) => { e.preventDefault(); e.stopPropagation(); toggleStar(b); }
  });
}
async function toggleStar(b) {
  await updateDoc(doc(pmCol(), b.id), { starred: !b.starred, updatedAt: serverTimestamp() });
}
function pinIcon() {
  const s = el("span", { class: "pin-icon", title: "Pinned to the top of this folder", role: "img", "aria-label": "Pinned" });
  s.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
  return s;
}

// On Home, Move to top / Move back appears on each folder card only in Organize; the calm view stays clean.
// (Stored as homePins, as before, so cards moved to the top earlier stay there.)
const UP_ARROW = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="up-arrow"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5"/></svg>';
function homePinButton(g, full) {
  const on = homePinned(g);
  const back = full ? "below the other cards" : "back in A–Z order";
  const btn = el("button", { type: "button", class: "btn small edit-only hg-pin" + (on ? " on" : ""),
    title: on ? "Put this card " + back : (full ? "Put this card above the other cards" : "Move this card to the top of Home"),
    "aria-label": on ? "Move " + g + " " + back : "Move " + g + " to the top of Home" });
  if (on) btn.textContent = "Move back"; else btn.innerHTML = UP_ARROW + "Move to top";
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleHomePin(g).catch((err) => { console.error(err); toast("Couldn't save that. Please try again."); });
  });
  return btn;
}

// Home: starred Pagemarks as tiles, grouped by their folder
// ---------- Browser button (extension) ----------
// Fill in the Chrome Web Store address once the listing is published; until then the Home card stays hidden.
// The Pagemarks browser button in the Chrome Web Store (Unlisted: only people with this link can find it)
const EXTENSION_URL = "https://chromewebstore.google.com/detail/pagemarks/nbkhamahlmmlpgddhcjmmmnjnmagkbof";
// Firefox: the signed add-on is kept on this site (www.pagemarks.com/firefox/), not listed on Mozilla's site.
// Firefox checks firefox/updates.json for new versions on its own.
const FIREFOX_URL = "https://www.pagemarks.com/firefox/pagemarks-1.18.xpi";
const extInstalled = () => document.documentElement.hasAttribute("data-pagemarks-extension");
const isFirefox = () => /Firefox\//.test(navigator.userAgent) && !/Mobile|Android|FxiOS/.test(navigator.userAgent);
// Desktop Chrome, Edge, Brave, Opera and Vivaldi install from the Chrome Web Store; desktop Firefox from this site
const extSupported = () => isFirefox() || (/Chrome\//.test(navigator.userAgent) && !/Mobile|Android|CriOS/.test(navigator.userAgent));
const extUrl = () => isFirefox() ? FIREFOX_URL : EXTENSION_URL;
// The Firefox file installs in place (Firefox asks first), so it opens in the same tab
function setExtLink(a) {
  a.href = extUrl() || "#";
  if (isFirefox()) { a.removeAttribute("target"); a.textContent = "Add to Firefox"; }
}
function extCardDismissed() { try { return localStorage.getItem("pm-ext-card") === "dismissed"; } catch { return false; } }

// Owner-only preview: www.pagemarks.com/#preview-card shows the card even when it would normally be hidden
let previewCard = false;
function checkPreviewCard() {
  if (location.hash !== "#preview-card") return;
  history.replaceState(null, "", location.pathname + location.search);
  if (!isAdmin) return;
  previewCard = true;
  clearSearch();
  setView({ type: "home", value: null });
}
window.addEventListener("hashchange", checkPreviewCard);

// Opening a Pagemark, wherever its link appears (list, Home, Tidy up, Review):
// 1. If the daily checker found it may be unsafe, ask first.
// 2. Otherwise a live check: ask Cloudflare's harmful-site list about the website right now
//    (it may have been listed since the last daily check). Takes a moment; if the check can't be done, it just opens.
const openTab = (href) => {
  // Open a blank tab, cut its link back to Pagemarks, then go (same protection as rel="noopener")
  const w = window.open("about:blank", "_blank");
  if (!w) { toast("Your browser blocked the new tab. Allow pop-ups for pagemarks.com, or click again."); return; }
  try { w.opener = null; } catch { /* ignore */ }
  w.location.href = href;
};
document.addEventListener("click", async (e) => {
  const a = e.target.closest && e.target.closest("a[href]");
  if (!a) return;
  const b = pmHrefs.get(a.href);
  if (!b) return;
  if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;   // background tabs: leave to the browser
  e.preventDefault();
  e.stopPropagation();
  if (unsafeHrefs.has(a.href)) {
    const go = await ask({
      title: "This website may not be safe",
      text: riskText(b) + "\n\nIt may not be the website you saved. To see the original instead, use “Look for an archived copy” under it.",
      ok: "Open anyway", cancel: "Don't open", danger: true
    });
    if (go) openTab(a.href);
    return;
  }
  const host = parseUrl(a.href)?.hostname || "";
  const alreadyOk = b.riskOk === "malware" || b.riskOk === "adult";
  const allowed = alreadyOk || !host ? true
    : await Promise.race([familyDnsAllows(host), new Promise((r) => setTimeout(() => r(true), 1500))]);
  if (allowed) { openTab(a.href); return; }
  const go = await ask({
    title: "This website may not be safe",
    text: `${host} is now on a list of harmful or adult websites. It may have changed since you saved it.\n\nTo see the original instead, use “Look for an archived copy” under it in Organize.`,
    ok: "Open anyway", cancel: "Don't open", danger: true
  });
  if (go) openTab(a.href);
}, true);

// "Skip to your Pagemarks" moves keyboard focus to the list heading without changing the address
document.querySelector(".skip-link")?.addEventListener("click", (e) => {
  e.preventDefault();
  const h = $("#view-title");
  h.focus();
  h.scrollIntoView({ block: "start" });
});

function renderExtCard(onHome) {
  const normal = !!EXTENSION_URL && extSupported() && !extInstalled() && !extCardDismissed();
  const show = onHome && (normal || previewCard);
  $("#ext-card").hidden = !show;
  if (show) setExtLink($("#ext-card-add"));
}
$("#ext-card-add").addEventListener("click", (e) => {
  if (!EXTENSION_URL) { e.preventDefault(); toast("Preview: this will open the Chrome Web Store once the button is published"); }
});
$("#ext-card-close").addEventListener("click", () => {
  $("#ext-card").hidden = true;
  if (previewCard) { previewCard = false; return; }   // a preview never hides the real card
  try { localStorage.setItem("pm-ext-card", "dismissed"); } catch { /* ignore */ }
  toast("You'll find the Pagemarks button in Settings");
});

function renderExtSettings() {
  const installed = extInstalled();
  $("#ext-installed").hidden = !installed;
  $("#ext-get").hidden = installed || !EXTENSION_URL;
  $("#ext-soon").hidden = installed || !!EXTENSION_URL;
  if (EXTENSION_URL) setExtLink($("#ext-settings-add"));
  $("#ext-firefox-note").hidden = installed || !isFirefox();
}

// Home's order, shared with the Pagemarks button's panel so the two always match:
// pinned folders first (in the order you pinned them), then A–Z, then Unfiled; inside a card,
// pinned Pagemarks first, then A–Z
function homeGroupOrder(names) {
  const rank = (g) => { const i = homePins.indexOf(g); return i < 0 ? Infinity : i; };
  return names.sort((a, b) => rank(a) - rank(b)
    || (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b, undefined, { sensitivity: "base" })));
}
const homeItemOrder = (list) => list.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)
  || (a.title || a.url).localeCompare(b.title || b.url, undefined, { sensitivity: "base", numeric: true }));

function renderHome(items) {
  const box = $("#home");
  // A pinned folder shows on Home even before anything in it is starred, with a hint
  const folderExists = (p) => extraFolders.includes(p) || pagemarks.some((b) => b.folder === p);
  const pinnedEmpty = homePins.filter((p) => folderExists(p) && !items.some((b) => b.folder === p));
  if (!items.length && (!pinnedEmpty.length || !editing)) {
    box.replaceChildren(el("div", { class: "empty" },
      el("p", { text: "Your Home page is empty." }),
      el("p", { class: "muted", text: "Click Organize, then the ☆ on any Pagemark you visit often, and it will appear here, grouped by folder." })));
    return;
  }
  const groups = new Map();
  for (const p of pinnedEmpty) groups.set(p, []);
  for (const b of items) {
    const g = b.folder || "";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(b);
  }
  const names = homeGroupOrder([...groups.keys()]);
  const cards = names.map((g) => {
    const list = homeItemOrder(groups.get(g));
    const parts = g ? g.split(" / ") : ["Unfiled"];
    // A pinned folder with nothing starred only shows in Organize; the calm view stays clean
    const wide = g && list.length ? homeWideOf(g) : null;
    const full = isFullWidth(wide), span2 = isSpan2(wide);
    const heading = el("h3", { class: "home-group-title", "aria-level": "2", title: g || "Unfiled" }, folderIcon(),
      el("span", { class: "hg-name" },
        parts.length > 1 ? el("span", { class: "hg-parent", text: parts.slice(0, -1).join(" / ") + " / " }) : null,
        parts[parts.length - 1]),
      g ? homePinButton(g, full) : null);
    if (g) heading.addEventListener("click", () => setView({ type: "folder", value: g }));
    const body = list.length ? el("ul", { class: "home-list" }, ...list.map(homeTile))
      : el("p", { class: "home-hint", text: "Nothing starred here yet. Open this folder and click ☆ on the Pagemarks you want on Home." });
    const card = el("section", { class: "home-group" + (g ? " linked" : "") + (list.length ? "" : " edit-only") +
      (full ? " wide c" + wideCols(wide) : span2 ? " span2 c" + wideCols(wide) : "") },
      heading, body, g && list.length ? homeWideControls(g) : null);
    card._empty = !list.length;
    card._wide = full ? (homePinned(g) ? "top" : "bottom") : null;   // moved to top: above the others; if not, below
    card._span = span2 ? 2 : 1;
    return card;
  });
  layoutHome(box, cards);
}

// Home's columns: each card is placed in the shortest column, in order, using the card heights of the
// calm view, even while in Organize. So every card stays in the same column when you switch; in
// Organize a card may grow a little (Pin buttons, stars) but never jumps to another column.
// Pinned folders with nothing starred (Organize only) go at the end, so they never push other cards around.
let homeCols = 0;
function homeColumnCount(box) {
  const w = box.clientWidth || box.parentElement.clientWidth || 800;
  return Math.max(1, Math.min(3, Math.floor((w + 16) / (250 + 16))));
}
// Organize only: Regular · Wide · Full width on any folder card; and for Wide or Full width, how many
// columns its Pagemarks use. (Where a Full width card goes follows Move to top: above the others, or below.)
function homeWideControls(g) {
  const w = homeWideOf(g);
  const size = isFullWidth(w) ? "full" : isSpan2(w) ? "wide" : "regular";
  const fail = (err) => { console.error(err); toast("Couldn't save that. Please try again."); };
  const btn = (text, on, title, run) => el("button", { type: "button", class: "btn small hw-btn" + (on ? " on" : ""), "aria-pressed": on ? "true" : "false", title, text,
    onclick: (e) => { e.stopPropagation(); if (!on) run().catch(fail); } });
  const sizes = el("span", { class: "hw-group", role: "group", "aria-label": "Card width" },
    btn("Regular", size === "regular", "One column, like most cards", () => saveHomeSize(g, "regular")),
    btn("Wide", size === "wide", "Two columns wide, in with the other cards", () => saveHomeSize(g, "wide")),
    btn("Full width", size === "full", "Across the whole width of Home: above the other cards if moved to top, below them if not", () => saveHomeSize(g, "full")));
  const cols = size === "regular" ? null : el("span", { class: "hw-group hw-sep hw-cols", role: "group", "aria-label": "Columns in this card" },
    el("span", { class: "hw-label", text: "Columns" }),
    ...(size === "wide" ? [1, 2] : [1, 2, 3]).map((n) => btn(String(n), wideCols(w) === n,
      n === 1 ? "List these Pagemarks in 1 column" : `List these Pagemarks in ${n} columns`, () => saveHomeWideCols(g, n))));
  return el("div", { class: "hw-controls edit-only" }, sizes, cols);
}

// v207: the flow is a grid of small rows, so a Wide card can span two columns. Where each card goes is
// decided once, from its height in the calm view (so nothing jumps when you switch to Organize); its exact
// position then follows its real height, and is redone whenever a card changes size.
// A Wide card that leaves a space above it in one column lets a later card drop into that space if it fits.
const HOME_ROW = 4, HOME_GAP = 16;
let homeObserver = null;
function homePlan(heights, spans, n) {
  const colH = new Array(n).fill(0), gaps = [], plan = [];
  heights.forEach((h, i) => {
    const s = spans[i];
    if (s === 1) {
      const gi = gaps.findIndex((g) => g.bottom - g.top >= h + HOME_GAP);
      if (gi >= 0) { plan.push({ col: gaps[gi].col, gap: true }); gaps[gi].top += h + HOME_GAP; return; }
      const k = colH.indexOf(Math.min(...colH));
      plan.push({ col: k, gap: false }); colH[k] += h + HOME_GAP; return;
    }
    let best = 0, by = Infinity;
    for (let c = 0; c + s <= n; c++) { const t = Math.max(...colH.slice(c, c + s)); if (t < by) { by = t; best = c; } }
    for (let k = best; k < best + s; k++) { if (colH[k] < by) gaps.push({ col: k, top: colH[k], bottom: by }); colH[k] = by + h + HOME_GAP; }
    plan.push({ col: best, gap: false });
  });
  return plan;
}
function homePlace(cards, plan, spans, n) {
  const colH = new Array(n).fill(0), gaps = [];
  cards.forEach((c, i) => {
    const h = c.offsetHeight, s = spans[i], p = plan[i];
    let y;
    if (s === 1) {
      const gi = p.gap ? gaps.findIndex((g) => g.col === p.col && g.bottom - g.top >= h + HOME_GAP) : -1;
      if (gi >= 0) { y = gaps[gi].top; gaps[gi].top += h + HOME_GAP; }
      else { y = colH[p.col]; colH[p.col] += h + HOME_GAP; }
    } else {
      y = Math.max(...colH.slice(p.col, p.col + s));
      for (let k = p.col; k < p.col + s; k++) { if (colH[k] < y) gaps.push({ col: k, top: colH[k], bottom: y }); colH[k] = y + h + HOME_GAP; }
    }
    c.style.gridColumn = `${p.col + 1} / span ${s}`;
    c.style.gridRow = `${Math.round(y / HOME_ROW) + 1} / span ${Math.max(1, Math.ceil((h + HOME_GAP) / HOME_ROW))}`;
  });
}
function layoutHome(box, cards) {
  const n = homeColumnCount(box);
  homeCols = n;
  // Full width cards get their own rows above or below the others
  const top = cards.filter((c) => c._wide === "top"), bottom = cards.filter((c) => c._wide === "bottom");
  cards = cards.filter((c) => !c._wide);
  const flow = [...cards.filter((c) => !c._empty), ...cards.filter((c) => c._empty)];   // Organize-only cards go last
  const spans = flow.map((c) => (c._span === 2 && n >= 2 ? 2 : 1));   // two columns on screen: a Wide card fills the width
  const grid = el("div", { class: "home-cols", style: `--home-n: ${n}` }, ...flow);
  box.replaceChildren(
    top.length ? el("div", { class: "home-wide" }, ...top) : "",
    grid,
    bottom.length ? el("div", { class: "home-wide" }, ...bottom) : "");
  flow.forEach((c, i) => { c.style.gridColumn = `span ${spans[i]}`; c.style.gridRow = "auto"; });
  // Decide from the calm view's heights, measured in one step before the page is drawn, so nothing flickers
  const organizing = document.body.classList.contains("editing");
  if (organizing) document.body.classList.remove("editing");
  const plan = homePlan(flow.map((c) => (c._empty ? 0 : c.offsetHeight)), spans, n);
  if (organizing) document.body.classList.add("editing");
  homePlace(flow, plan, spans, n);
  // Keep positions right when a card changes height (Organize, a font loading, a long title wrapping)
  if (homeObserver) homeObserver.disconnect();
  if (window.ResizeObserver) {
    let queued = false;
    homeObserver = new ResizeObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; if (grid.isConnected) homePlace(flow, plan, spans, n); });
    });
    flow.forEach((c) => homeObserver.observe(c));
  }
}
let homeResizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(homeResizeTimer);
  homeResizeTimer = setTimeout(() => {
    const box = $("#home");
    if (!box.hidden && homeColumnCount(box) !== homeCols) render();
  }, 150);
});

function homeTile(b) {
  const host = hostOf(b.url);
  const href = parseUrl(b.url) ? parseUrl(b.url).href : "#";
  const fav = el("span", { class: "fav tile-fav" });
  if (host) {
    fav.append(favImg(b, host, fav));
  }
  return el("li", { class: "home-row" },
    el("a", { class: "home-link", href, target: "_blank", rel: "noopener noreferrer", title: host },
      fav,
      el("span", { class: "home-title" }, ...titleParts(b.title || host || b.url))),
    starButton(b));
}

// ---------- The Pagemarks button's panel and side panel (1.11 and later) ----------
// The button lists your Home and can search your library, so it keeps a copy of both in this
// browser only. This page sends it whenever they change. Saving still happens here, signed in.
// The page and the button talk through window.postMessage (the button's script on pagemarks.com).
const buttonSupported = () => ["data-pagemarks-sync", "data-pagemarks-bar"].some((a) => document.documentElement.hasAttribute(a));
const buttonPost = (msg) => window.postMessage({ source: "pagemarks-app", ...msg }, location.origin);
// Site icon addresses to try, in pagemarks.com's own order (none for addresses on this computer or network)
function iconTries(b) {
  const site = parseUrl(b.url || "");
  if (!site || isLocalHost(site.hostname)) return [];
  const own = typeof b.icon === "string" && /^(https:\/\/|data:image\/)/i.test(b.icon) && b.icon.length < 2000 ? b.icon : "";
  const reached = b.link?.status === "ok" || b.link?.status === "moved";
  const usual = !own && (!reached || site.protocol === "http:") ? "https://" + site.host + "/favicon.ico" : "";
  return [own || usual, GOOGLE_ICON(hostOf(b.url))].filter(Boolean);
}
const forButton = (b) => linkStatus(b) !== "unsafe" && /^https?:/i.test(b.url || "");   // pages that ask before opening stay out
let buttonSentKey = "";
let buttonSendTimer = 0;
function buttonSend() {
  clearTimeout(buttonSendTimer);
  // Not from the small save window: it only loads the one Pagemark it's checking
  if (!buttonSupported() || !user || !pmLoaded || QUICK) return;
  buttonSendTimer = setTimeout(() => {
    // Home, grouped and ordered like the Home page
    const groups = new Map();
    for (const b of pagemarks) {
      if (!b.starred || !forButton(b)) continue;
      const g = b.folder || "";
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(b);
    }
    const home = homeGroupOrder([...groups.keys()]).map((g) => ({
      f: g, items: homeItemOrder(groups.get(g)).map((b) => ({ t: plainTitle(b.title) || hostOf(b.url), u: b.url, ic: iconTries(b) })) }));
    // The whole library (for search, and "Saved in …"), your folders, and the ones you used last
    const pages = pagemarks.filter(forButton).map((b) => ({ id: b.id, t: plainTitle(b.title) || hostOf(b.url), u: b.url, f: b.folder || "", ic: iconTries(b) }));
    const recent = [...new Set([...pagemarks].sort((a, b) => dateOf(b) - dateOf(a)).map((b) => b.folder).filter(Boolean))].slice(0, 6);
    // Your Appearance and Font, so the panels match pagemarks.com
    const display = { theme: prefs.theme || "light", font: ["literata", "atkinson"].includes(prefs.font) ? prefs.font : "gentium",
                      spacing: prefs.spacing === "roomy" ? "roomy" : "normal",
                      size: ["large", "larger", "largest"].includes(prefs.size) ? prefs.size : "standard" };   // v222: Text size (button 1.18 and later)
    const data = { home, pages, folders: allFolderPaths(), recent, display };
    const key = JSON.stringify(data);
    if (key === buttonSentKey) return;
    buttonSentKey = key;
    buttonPost({ type: "home-data", groups: home });               // 1.11 reads this
    buttonPost({ type: "library-data", pages, folders: data.folders, recent });   // 1.12 and later
    buttonPost({ type: "display", ...display });                                  // 1.14 and later
  }, 800);
}
window.addEventListener("message", (e) => {
  if (e.source !== window || !e.data || e.data.source !== "pagemarks-ext") return;
  // The button (re)connected: give it the latest
  if (e.data.type === "button-ready" || e.data.type === "bar-state") { buttonSentKey = ""; buttonSend(); }
  // Quiet mode (1.16 and later): the button says what it has; the one changed last wins
  const q = e.data.quiet || (e.data.type === "quiet" ? e.data : null);
  if (e.data.type === "button-ready" || e.data.type === "quiet") {
    if (q && typeof q.on === "boolean" && Number(q.at) > quietAt()) { if (q.on !== quietOn()) setQuiet(q.on, { at: Number(q.at) }); else try { localStorage.setItem(QUIET_AT_KEY, String(q.at)); } catch { /* ignore */ } }
    else if (e.data.type === "button-ready" && quietAt() > (q ? Number(q.at) || 0 : 0)) buttonPost({ type: "quiet", on: quietOn(), at: quietAt() });
  }
});
const buttonHello = () => { if (buttonSupported()) buttonPost({ type: "button-hello" }); };

// www.pagemarks.com/#edit=<id> opens that Pagemark to edit (the panel's Edit)
function openFromHash() {
  const m = /^#edit=([\w-]+)$/.exec(location.hash || "");
  if (!m || !pmLoaded || QUICK) return;
  history.replaceState(null, "", location.pathname + location.search);
  const b = pagemarks.find((x) => x.id === m[1]);
  if (b) openEdit(b);
}
window.addEventListener("hashchange", openFromHash);

// ---------- Bulk actions ----------
function renderBulkBar(shown) {
  $("#bulk-bar").hidden = shown.length === 0;
  const picked = shown.filter((b) => selected.has(b.id)).length;
  const box = $("#bulk-all");
  box.checked = picked > 0 && picked === shown.length;
  box.indeterminate = picked > 0 && picked < shown.length;
  $("#bulk-all-label").textContent = `Select all ${shown.length}`;
  $("#bulk-count").textContent = selected.size ? `${selected.size} selected` : "Tick boxes to move, tag or delete several at once";
  $("#bulk-count").classList.toggle("hint-text", !selected.size);
  $("#bulk-bar").classList.toggle("active", selected.size > 0);
  for (const id of ["bulk-move", "bulk-tag", "bulk-later", "bulk-delete"]) $("#" + id).disabled = selected.size === 0;
  const movedPicked = pagemarks.filter((b) => selected.has(b.id) && linkStatus(b) === "moved" && b.link.finalUrl).length;
  const upd = $("#bulk-update");
  upd.hidden = !(movedPicked > 0 || view.type === "moved");
  upd.disabled = movedPicked === 0;
  upd.textContent = movedPicked ? `Update ${movedPicked} link${movedPicked === 1 ? "" : "s"}` : "Update links";
}

// A redirect to a site's home page or a sign-in page usually means the original page is gone.
function suspiciousMove(oldUrl, newUrl) {
  const o = parseUrl(oldUrl), n = parseUrl(newUrl);
  if (!o || !n) return true;
  const oPath = o.pathname.replace(/\/+$/, ""), nPath = n.pathname.replace(/\/+$/, "");
  if (oPath && !nPath) return true;
  return /(^|[\/._-])(log-?in|sign-?in|signin|auth|sso|account\/login|session|404|not-?found|error)([\/._?-]|$)/i.test(n.pathname + n.search);
}

$("#bulk-update").addEventListener("click", async () => {
  const moved = pagemarks.filter((b) => selected.has(b.id) && linkStatus(b) === "moved" && b.link.finalUrl);
  const safe = moved.filter((b) => !suspiciousMove(b.url, b.link.finalUrl));
  const risky = moved.length - safe.length;
  const msg = `Update ${safe.length} link${safe.length === 1 ? "" : "s"} to their new addresses?` +
    (risky ? `\n\n${risky} will be left alone because they now go to a home page or sign-in page, which usually means the page is gone. Check those by hand.` : "");
  if (!safe.length) {
    await ask({ title: "Nothing to update", text: `All ${risky} selected pages now go to a home page or sign-in page, which usually means the original is gone. Check those by hand.`, ok: "OK", cancel: null });
    return;
  }
  if (!(await ask({ title: `Update ${plural(safe.length, "link")}?`, text: msg.split("\n\n")[1] || "Each one will point to its new address.", ok: "Update" }))) return;
  for (let i = 0; i < safe.length; i += 400) {
    const batch = writeBatch(db);
    for (const b of safe.slice(i, i + 400)) {
      const u = parseUrl(b.link.finalUrl);
      batch.update(doc(pmCol(), b.id), {
        url: u.href, normUrl: normalizeUrl(u.href),
        link: { ...b.link, status: "ok", finalUrl: "", reason: "", fails: 0, risk: null, reg: null, scan: null, drift: null, browser: null }, confirmedWorking: null, riskOk: null, changeOk: null,
        updatedAt: serverTimestamp()
      });
    }
    await batch.commit();
  }
  for (const b of safe) selected.delete(b.id);
  if (risky) toast(`${safe.length} link${safe.length === 1 ? "" : "s"} updated. ${risky} left for you to check: they lead to a home or sign-in page.`);
});

$("#bulk-all").addEventListener("change", () => {
  const shown = filtered();
  const allShown = shown.length > 0 && shown.every((b) => selected.has(b.id));
  if (allShown) selected.clear(); else shown.forEach((b) => selected.add(b.id));
  render();
});

async function bulkWrite(fn, doneMsg) {
  const ids = [...selected];
  for (let i = 0; i < ids.length; i += 400) {
    const batch = writeBatch(db);
    for (const id of ids.slice(i, i + 400)) fn(batch, doc(pmCol(), id), pagemarks.find((b) => b.id === id));
    await batch.commit();
  }
  selected.clear();
}

const dlgBulk = $("#dlg-bulk");
let bulkMode = null;
function openBulk(mode) {
  bulkMode = mode;
  $("#bulk-heading").textContent = mode === "move" ? `Move ${selected.size} to folder` : `Add a tag to ${selected.size}`;
  $("#bulk-label").textContent = mode === "move" ? "Folder (leave empty for Unfiled)" : "Tag";
  $("#bulk-input").value = "";
  $("#bulk-input").setAttribute("list", mode === "move" ? "folder-options" : "");
  dlgBulk.showModal();
  $("#bulk-input").focus();
}
$("#bulk-move").addEventListener("click", async () => {
  const n = selected.size;
  const folder = await pickFolder({ title: `Move ${plural(n, "Pagemark")} to…`, ok: "Move here", here: view.type === "folder" ? view.value : null });
  if (folder === null) return;
  await bulkWrite((batch, ref) => batch.update(ref, { folder, folderMovedAt: serverTimestamp(), updatedAt: serverTimestamp() }),
    (k) => `${plural(k, "Pagemark")} moved to “${folder ? nameOf(folder) : "Unfiled"}”`);
});
$("#bulk-tag").addEventListener("click", () => openBulk("tag"));
$("#bulk-cancel").addEventListener("click", () => dlgBulk.close());
$("#form-bulk").addEventListener("submit", async (e) => {
  e.preventDefault();
  const val = $("#bulk-input").value;
  dlgBulk.close();
  if (bulkMode === "move") {
    const folder = cleanFolder(val);
    await bulkWrite((batch, ref) => batch.update(ref, { folder, folderMovedAt: serverTimestamp(), updatedAt: serverTimestamp() }),
      (n) => `${n} moved to ${folder || "Unfiled"}`);
  } else {
    const newTags = parseTags(val);
    if (!newTags.length) return;
    if (!textAllowed(newTags)) { await refuse(1, "That tag can't be added"); return; }
    await bulkWrite((batch, ref, b) => batch.update(ref, { tags: [...new Set([...(b?.tags || []), ...newTags])], updatedAt: serverTimestamp() }),
      (n) => `Tagged ${n}`);
  }
});
$("#bulk-later").addEventListener("click", () =>
  bulkWrite((batch, ref) => batch.update(ref, { readLater: true, updatedAt: serverTimestamp() }), (n) => `${n} marked Read later`));
$("#bulk-delete").addEventListener("click", async () => {
  const n = selected.size;
  if (!(await ask({ title: `Delete ${plural(n, "Pagemark")}?`, text: `They stay in Recently deleted for ${TRASH_DAYS} days, in case you change your mind. Folders they leave empty are removed too.`, ok: "Delete", danger: true }))) return;
  const doomed = pagemarks.filter((b) => selected.has(b.id));
  selected.clear();
  await trashPagemarks(doomed, `${plural(doomed.length, "Pagemark")} moved to Recently deleted.`);
});

// After deleting Pagemarks: the folders they were in go too, if nothing is left in them
// (no Pagemarks, no sub-folders), and so does any parent folder that this leaves empty.
async function dropEmptiedFolders(deleted) {
  const gone = new Set(deleted.map((b) => b.id));
  const used = pagemarks.filter((b) => !gone.has(b.id)).map((b) => b.folder).filter(Boolean);
  const candidates = new Set();
  for (const b of deleted) {
    if (!b.folder) continue;
    const parts = b.folder.split(" / ");
    for (let i = parts.length; i >= 1; i--) candidates.add(parts.slice(0, i).join(" / "));
  }
  if (!candidates.size) return;
  const removed = new Set();
  // Deepest first, so a parent is judged after its sub-folders
  for (const p of [...candidates].sort((a, b) => b.split(" / ").length - a.split(" / ").length)) {
    const hasPagemarks = used.some((f) => isInside(f, p));
    const hasSubfolder = allFolderPaths().some((f) => f !== p && isInside(f, p) && !removed.has(f) && ![...removed].some((r) => isInside(f, r)));
    if (!hasPagemarks && !hasSubfolder) removed.add(p);
  }
  if (!removed.size) return;
  await removeFolders(removed);
}

// Remove folders from the folder list (their Pagemarks, if any, are not touched by this)
async function removeFolders(paths) {
  const gone = (p) => [...paths].some((r) => isInside(p, r));
  relocating++;
  try {
    await saveExtraFolders(extraFolders.filter((p) => !gone(p)));
    if (homePins.some(gone)) await saveHomePins(homePins.filter((p) => !gone(p)));
    if (homeWide.some((w) => gone(w.p))) await saveHomeWideList(homeWide.filter((w) => !gone(w.p)));
  } catch (e) { console.error(e); }
  finally { relocating--; }
  if (view.type === "folder" && gone(view.value)) setView({ type: "all", value: null });
}

// Organize → "Remove empty folders": every folder with no Pagemarks in it or in its sub-folders
function emptyFolders() {
  const used = pagemarks.map((b) => b.folder).filter(Boolean);
  return allFolderPaths().filter((p) => !used.some((f) => isInside(f, p)));
}
$("#folders-remove-empty").addEventListener("click", async () => {
  const empty = emptyFolders();
  if (!empty.length) return;
  const ok = await ask({
    title: `Remove ${plural(empty.length, "empty folder")}?`,
    text: "Folders with no Pagemarks in them, or in their sub-folders, will be removed. No Pagemarks are affected.",
    ok: "Remove", danger: true
  });
  if (ok) await removeFolders(new Set(empty));
});

// ---------- Folder suggestions ----------
// Built-in matching: looks at where you've filed similar pages (same website, shared words).
const STOP = new Set("the and for with from your you this that what how are was were www com org net html http https index page pages home official site guide about into their them they have has our out not all can will just more one two new get use using lesson channels youtube".split(" "));
const words = (s) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w));
const siteOf = (url) => { const h = hostOf(url); const p = h.split("."); return p.length > 2 ? p.slice(-2).join(".") : h; };

// Everyday words that say nothing about a page's subject ("NY Daily News" is not about "Gen Art News")
const GENERIC = new Set("news daily blog blogs post posts article articles online free best top today times journal magazine media video videos watch shop store info review reviews world story stories".split(" "));
const meaningful = (list) => list.filter((w) => !GENERIC.has(w));

function folderSuggestions(b, max = 2) {
  const scores = new Map();
  const add = (f, n) => scores.set(f, (scores.get(f) || 0) + n);
  const host = hostOf(b.url), site = siteOf(b.url);
  const allMine = new Set(words(b.title + " " + (parseUrl(b.url)?.pathname || "")));
  const mine = new Set(meaningful([...allMine]));
  const filed = pagemarks.filter((p) => p.folder && p.id !== b.id);
  // Same website as Pagemarks already filed
  for (const p of filed) {
    if (hostOf(p.url) === host) add(p.folder, 4);
    else if (siteOf(p.url) === site) add(p.folder, 2);
  }
  // Words shared with a folder's own name (strong). Only the last part counts ("Gen Art News", not "Art"),
  // everyday words don't count, and partial matches need longer words ("garden" ~ "gardening").
  for (const f of allFolderPaths()) {
    const own = f.split(" / ").pop();
    const ownWords = words(own);
    if (ownWords.length === 1 && allMine.has(ownWords[0])) { add(f, 3); continue; }   // a folder simply named "News"
    for (const w of meaningful(ownWords)) {
      if (mine.has(w) || [...mine].some((m) => m.length >= 5 && w.length >= 5 && (m.startsWith(w) || w.startsWith(m)))) add(f, 3);
    }
  }
  // Words shared with titles already in a folder (weaker)
  for (const p of filed) {
    let shared = 0;
    for (const w of new Set(meaningful(words(p.title)))) if (mine.has(w)) shared++;
    if (shared) add(p.folder, Math.min(shared, 3) * 0.75);
  }
  return [...scores.entries()]
    .filter(([, s]) => s >= 2.5)
    .sort((a, b) => b[1] - a[1] || b[0].split(" / ").length - a[0].split(" / ").length)
    .slice(0, max)
    .map(([f]) => f);
}

// All suggestions for one Pagemark: a loaded one first (may be a new folder), then built-in matches
function suggestionsFor(b) {
  const out = [];
  if (b.suggestedFolder) out.push(b.suggestedFolder);
  for (const f of folderSuggestions(b)) if (!out.includes(f)) out.push(f);
  return out.slice(0, 3);
}

function suggestButton(f, onPick) {
  const exists = allFolderPaths().includes(f);
  return el("button", { type: "button", class: "btn suggest-btn" + (exists ? "" : " is-new"), title: exists ? f : "Creates this new folder", onclick: () => onPick(f) },
    folderIcon(), el("span", { class: "sb-name", text: f }), exists ? null : el("span", { class: "sb-new", text: "new" }));
}

// Load a suggestions file: { "suggestions": [ { "url": "...", "folder": "A / B" }, ... ] }
$("#file-suggest").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const status = $("#suggest-status");
  try {
    const data = JSON.parse(await file.text());
    const list = Array.isArray(data) ? data : data.suggestions || [];
    const byUrl = new Map(pagemarks.filter((b) => !b.folder).map((b) => [b.normUrl || normalizeUrl(b.url), b]));
    const updates = [];
    let missed = 0;
    for (const s of list) {
      const b = byUrl.get(normalizeUrl(s.url || ""));
      const folder = cleanFolder(s.folder || "");
      if (b && folder) updates.push([b.id, folder]); else missed++;
    }
    for (let i = 0; i < updates.length; i += 400) {
      const batch = writeBatch(db);
      for (const [id, folder] of updates.slice(i, i + 400)) batch.update(doc(pmCol(), id), { suggestedFolder: folder, suggestedBy: null });
      await batch.commit();
    }
    status.textContent = `Loaded ${plural(updates.length, "suggestion")}` + (missed ? ` (${missed} didn't match an Unfiled Pagemark)` : "") + ". Open Tidy up to review them.";
  } catch (err) {
    console.error(err);
    status.textContent = "Couldn't read that file: " + (err.message || err);
  } finally {
    e.target.value = "";
  }
});

// Suggestion line in the Add / Edit dialog (only while no folder is chosen)
function refreshEditSuggest() {
  const line = $("#f-suggest");
  if ($("#f-folder").value) { line.hidden = true; return; }
  const u = parseUrl($("#f-url").value);
  if (!u) { line.hidden = true; return; }
  const draft = { id: editingId, url: u.href, title: $("#f-title").value, suggestedFolder: editingId ? pagemarks.find((x) => x.id === editingId)?.suggestedFolder : "" };
  const list = suggestionsFor(draft);
  if (!list.length) { line.hidden = true; return; }
  line.replaceChildren(el("span", { class: "muted", text: "Suggested: " }), ...list.map((f) => suggestButton(f, (pick) => { $("#f-folder").value = pick; syncFolderField(); refreshEditSuggest(); })));
  line.hidden = false;
}
$("#f-url").addEventListener("input", () => setTimeout(refreshEditSuggest, 0));
$("#f-title").addEventListener("input", refreshEditSuggest);

// ---------- Tidy up ----------
const dlgTidy = $("#dlg-tidy");
let tidyQueue = [];
let tidyDone = 0;
let tidySkipped = new Set();   // skipped this time through; when only these are left, Tidy up finishes
let tidyRecent = [];

function nextTidy() {
  const ids = new Set(pagemarks.filter((b) => !b.folder).map((b) => b.id));
  tidyQueue = tidyQueue.filter((id) => ids.has(id));
  if (!tidyQueue.length) {
    $("#tidy-card").replaceChildren(el("p", { class: "tidy-finished", text: "All tidy. Every Pagemark is in a folder." }));
    $("#tidy-controls").hidden = true;
    return;
  }
  if (tidyQueue.every((id) => tidySkipped.has(id))) {
    const n = tidyQueue.length;
    $("#tidy-progress").textContent = `${tidyDone} filed · ${n} skipped`;
    $("#tidy-card").replaceChildren(
      el("p", { class: "tidy-finished", text: "That's everything for now." }),
      el("p", { class: "muted tidy-finished-note", text: `You skipped ${plural(n, "Pagemark")}. ${n === 1 ? "It stays" : "They stay"} in Unfiled for another time.` }),
      el("div", { class: "dlg-actions" },
        el("button", { type: "button", class: "btn", text: "Go through skipped again", onclick: () => { tidySkipped = new Set(); nextTidy(); } }),
        el("span", { class: "spacer" }),
        el("button", { type: "button", class: "btn primary", text: "Done", onclick: () => dlgTidy.close() }))
    );
    $("#tidy-controls").hidden = true;
    return;
  }
  const b = pagemarks.find((x) => x.id === tidyQueue[0]);
  const host = hostOf(b.url);
  const s = linkStatus(b);
  const skippedNow = tidyQueue.filter((id) => tidySkipped.has(id)).length;
  const toGo = tidyQueue.length - skippedNow;
  $("#tidy-progress").textContent = [`${tidyDone} filed`, skippedNow ? `${skippedNow} skipped` : null, `${toGo} to go`].filter(Boolean).join(" · ");
  const libBusy = librarian && (librarian.status === "waiting" || librarian.status === "working");
  $("#tidy-lib-note").hidden = !libBusy;
  $("#tidy-card").replaceChildren(
    el("div", { class: "title-line" }, linkBadge(b),
      el("div", { class: "title-text" }, el("a", { class: "bm-title", href: parseUrl(b.url)?.href || "#", target: "_blank", rel: "noopener noreferrer" }, ...titleParts(b.title || host)))),
    el("div", { class: "bm-meta", text: host + " · saved " + fmtDate(dateOf(b)) + (s !== "pending" ? " · " + LINK_LABEL[s] : "") })
  );
  $("#tidy-controls").hidden = false;
  // Suggestions first
  const own = b.suggestedFolder ? [b.suggestedFolder] : [];
  const hints = folderSuggestions(b).filter((f) => !own.includes(f));
  const sugg = [...own, ...hints];
  $("#tidy-suggest").hidden = !own.length;
  $("#tidy-suggest-label").textContent = b.suggestedBy === "librarian" ? "Suggested automatically" : "Suggested";
  $("#tidy-suggest-list").replaceChildren(...own.map((f) => suggestButton(f, fileTidy)));
  $("#tidy-hints").hidden = !hints.length;
  $("#tidy-hints-list").replaceChildren(...hints.map((f) => suggestButton(f, fileTidy)));
  const remainingSuggested = tidyQueue.filter((id) => pagemarks.find((x) => x.id === id)?.suggestedFolder).length;
  const allSuggested = reviewItems().length;
  $("#tidy-review-link").hidden = allSuggested < 2;
  $("#tidy-review-link").textContent = `Review all ${allSuggested} suggestions at once →`;
  // Quick picks: recently used, then biggest folders
  const counts = new Map();
  for (const p of pagemarks) if (p.folder) counts.set(p.folder, (counts.get(p.folder) || 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f);
  const picks = [...new Set([...tidyRecent, ...top])].filter((f) => !sugg.includes(f)).slice(0, 8);
  $("#tidy-picks").replaceChildren(...picks.map((f) => el("button", { type: "button", class: "chip", text: f, onclick: () => fileTidy(f) })));
}

// ---------- Suggested folders ----------
// v199: suggestions are reviewed on the Suggestions page (see "Suggestions" below). This sets a
// different suggested folder for some Unfiled Pagemarks ("Change folder…" there).
async function setSuggestion(ids, folderRaw) {
  const folder = cleanFolder(folderRaw);
  if (!folder || !ids.length) return;
  const batch = writeBatch(db);
  for (const id of ids) batch.update(doc(pmCol(), id), { suggestedFolder: folder });
  await batch.commit();
}

async function fileTidy(folderRaw) {
  const folder = cleanFolder(folderRaw);
  if (!folder) return;
  const id = tidyQueue.shift();
  tidyRecent = [folder, ...tidyRecent.filter((f) => f !== folder)].slice(0, 4);
  tidyDone++;
  nextTidy();
  await updateDoc(doc(pmCol(), id), { folder, suggestedFolder: null, suggestedBy: null, folderMovedAt: serverTimestamp(), updatedAt: serverTimestamp() });
}

$("#btn-tidy").addEventListener("click", () => {
  tidyQueue = pagemarks.filter((b) => !b.folder).sort((a, b) => dateOf(b) - dateOf(a)).map((b) => b.id);
  tidyDone = 0;
  tidySkipped = new Set();
  dlgTidy.showModal();
  nextTidy();
});
$("#tidy-file").addEventListener("click", async () => {
  const f = await pickFolder({ title: "File it in…", ok: "File here", allowNone: false });
  if (f) fileTidy(f);
});
$("#tidy-skip").addEventListener("click", () => { const id = tidyQueue.shift(); tidySkipped.add(id); tidyQueue.push(id); nextTidy(); });
$("#tidy-delete").addEventListener("click", async () => {
  const id = tidyQueue.shift();
  tidyDone++;
  nextTidy();
  const b = pagemarks.find((x) => x.id === id);
  if (b) await trashPagemarks([b], null);   // it waits in Recently deleted, in case
});
$("#tidy-close").addEventListener("click", () => dlgTidy.close());
$("#tidy-review-link").addEventListener("click", () => { dlgTidy.close(); openLibReview(); });

// ---------- Add / edit ----------
const dlgEdit = $("#dlg-edit");

function openEdit(b = null) {
  editingId = b ? b.id : null;
  $("#edit-heading").textContent = b ? "Edit Pagemark" : "Add Pagemark";
  $("#f-url").value = b ? b.url : "";
  $("#f-title").value = b ? b.title || "" : "";
  $("#f-desc").value = b ? b.description || "" : "";
  $("#f-folder").value = b ? b.folder || "" : (view.type === "folder" ? view.value : "");
  syncFolderField();
  $("#f-tags").value = b ? (b.tags || []).join(", ") : (view.type === "tag" ? view.value : "");
  $("#f-notes").value = b ? b.notes || "" : "";
  $("#f-later").checked = b ? !!b.readLater : view.type === "later";
  $("#f-star").checked = b ? !!b.starred : false;
  $("#f-pin").checked = b ? !!b.pinned : false;
  $("#btn-delete").hidden = !b;
  $("#dup-warning").hidden = true;
  checkHttps(false);
  if (!dlgEdit.open) dlgEdit.showModal();   // v220: it may already be open (save window → "Yes, update it")
  if (!b) $("#f-url").focus();   // Adding: start in Web address; the title above fills in once it's pasted
}

$("#btn-add").addEventListener("click", () => openEdit());

// v220: Edit, ready for a new address: the old one is selected, so pasting replaces it
function openNewAddress(b) {
  openEdit(b);
  $("#edit-heading").textContent = "New address";
  const f = $("#f-url");
  f.focus(); f.select();
}

function openQuick() {
  // The save address stays in the window's address, so reloading (Ctrl+R) brings back this form
  // In the small window, "Already saved" takes the place of the Suggested line, so the form
  // is the same height either way
  $("#f-suggest").before($("#dup-warning"));
  openEdit();
  $("#edit-heading").textContent = "Save a Pagemark";
  $("#f-url").value = QUICK.url;
  $("#f-title").value = QUICK.title;
  if (QUICK.folder !== null) { $("#f-folder").value = cleanFolder(QUICK.folder); syncFolderField(); }   // chosen in the button's panel
  const dup = checkDuplicate();
  refreshEditSuggest();
  if (!QUICK.title) doLookup(false);
  checkHttps(true);
  // Start at the top so the heading and address are the first thing you see; Enter still saves.
  $("#btn-save").focus({ preventScroll: true });
  dlgEdit.scrollTop = 0;
  requestAnimationFrame(() => { dlgEdit.scrollTop = 0; });
  const asking = !dup && showQuickMatches();
  fitQuick();
  // Save chosen in the panel: save straight away (it saves the same way as pressing Save here, with
  // the same family-safe check). If it's already saved, stay open and say so instead.
  // v220: also stay open to ask when it may be the new address of a broken Pagemark.
  if (QUICK.auto && QUICK.title && !dup && !asking) setTimeout(() => $("#form-edit").requestSubmit(), 0);
}

// v220: "Is this the new address of …?" Update keeps the old Pagemark (title, folder, notes, tags,
// star, pin and saved date) and gives it this address; the link check looks at it again tonight.
function showQuickMatches() {
  const box = $("#new-address-ask");
  if (!quickMatches.length) { box.hidden = true; return false; }
  const one = quickMatches.length === 1;
  box.replaceChildren(
    el("p", { class: "naa-q", text: one ? "Is this the new address of a Pagemark that no longer loads?" : "Is this the new address of one of these Pagemarks? They no longer load." }),
    el("ul", { class: "naa-list" }, ...quickMatches.map((b) => el("li", {},
      el("span", { class: "naa-title", text: plainTitle(b.title) || hostOf(b.url) }),
      el("span", { class: "naa-where", text: " · " + (b.folder ? b.folder : "Unfiled") + " · saved " + fmtDate(dateOf(b)) }), " ",
      el("button", { type: "button", class: "btn small primary", text: one ? "Yes, update it" : "Update this one", onclick: () => updateFromQuick(b) })))),
    el("button", { type: "button", class: "btn small", text: "No, save as new", onclick: () => {
      box.hidden = true; fitQuick();
      if (QUICK.auto && QUICK.title) $("#form-edit").requestSubmit();
    } }));
  $("#f-suggest").before(box);      // near the top of the small window, like "Already saved"
  box.hidden = false;
  return true;
}
function updateFromQuick(b) {
  const url = $("#f-url").value;
  $("#new-address-ask").hidden = true;
  openEdit(b);                       // the old Pagemark's title, folder, notes, tags, star and pin
  $("#edit-heading").textContent = "Save a Pagemark";
  $("#f-url").value = url;           // with the new address
  fitQuick();
  $("#form-edit").requestSubmit();
}

// Leaving quick-save: close the little window if we can, otherwise say so calmly.
function quickFinish(saved) {
  if (quickFinished) return;
  quickFinished = true;
  if (saved && quickWaiting) {
    // v196: saved on this device, but the database hasn't heard yet: say so, and keep the window
    // open (closing it is fine; the Pagemark is sent the next time Pagemarks is open here).
    $("#saved-title").textContent = "Saved on this device";
    $("#saved-mark").hidden = false;
    $("#saved-note").textContent = "Pagemarks can't reach the internet just now. Your Pagemark will reach your other devices once you're back online and Pagemarks is open here.";
    document.body.classList.remove("quick");
    showScreen("saved");
    quickWaiting.then(() => {
      $("#saved-title").textContent = "Saved to Pagemarks";
      $("#saved-note").textContent = QUICK.src === "share" ? "You can go back to what you were reading." : "It's on your other devices now too. You can close this window.";
    }, () => {
      $("#saved-title").textContent = "Nothing was saved";
      $("#saved-mark").hidden = true;
      $("#saved-note").textContent = "Pagemarks couldn't save it. Please try again.";
    });
    return;
  }
  if (QUICK.src === "ext") location.hash = "pm-done";   // the extension closes its window on this
  try { window.close(); } catch { /* ignore */ }
  setTimeout(() => {
    $("#saved-title").textContent = saved ? "Saved to Pagemarks" : "Nothing was saved";
    $("#saved-mark").hidden = !saved;
    // Shared from a phone: there's no window to close, just go back to where you were
    if (QUICK.src === "share") $("#saved-note").textContent = "You can go back to what you were reading.";
    document.body.classList.remove("quick");
    showScreen("saved");
  }, 350);
}

dlgEdit.addEventListener("close", () => { if (QUICK && quickOpened) quickFinish(quickSaved); });
$("#btn-cancel").addEventListener("click", () => dlgEdit.close());

function checkDuplicate() {
  const n = normalizeUrl($("#f-url").value);
  const w = $("#dup-warning");
  const dup = n && pagemarks.find((b) => b.id !== editingId && (b.normUrl || normalizeUrl(b.url)) === n);
  if (!dup) { w.hidden = true; return null; }
  w.replaceChildren(
    `Already saved on ${fmtDate(dateOf(dup))}` + (dup.folder ? ` in “${dup.folder}”` : "") + ". ",
    el("button", { type: "button", text: "Open it", onclick: () => openEdit(dup) })
  );
  w.hidden = false;
  if (QUICK) $("#f-suggest").hidden = true;
  return dup;
}

let lookupBusy = false;
async function doLookup(force = false) {
  const u = parseUrl($("#f-url").value);
  if (!u || lookupBusy) return;
  if (!force && $("#f-title").value.trim()) return;
  lookupBusy = true;
  const btn = $("#btn-lookup");
  btn.textContent = "Looking…";
  btn.disabled = true;
  const info = await lookupPage(u.href);
  if (info) {
    if (info.title && (force || !$("#f-title").value.trim())) $("#f-title").value = info.title;
    if (info.description && !$("#f-desc").value.trim()) $("#f-desc").value = info.description;
  } else if (force) {
    toast("Couldn't look up that page. Type a title instead.");
  }
  btn.textContent = "Look up";
  btn.disabled = false;
  lookupBusy = false;
}

// Not secure (http): a quiet line under the address. For a new Pagemark, Pagemarks first asks the
// page-lookup service whether the secure (https) version works, and if so uses it (with Undo).
let httpsKept = "";   // an http address you chose to keep with Undo
async function httpsWorks(httpsUrl) {
  const want = parseUrl(httpsUrl);
  if (!want) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const r = await fetch("https://api.microlink.io/?url=" + encodeURIComponent(want.href), { signal: ctrl.signal });
    const j = await r.json();
    const got = j.status === "success" && j.data ? parseUrl(j.data.url || "") : null;
    const bare = (h) => h.toLowerCase().replace(/^www\./, "");
    return !!got && got.protocol === "https:" && bare(got.hostname) === bare(want.hostname);
  } catch { return false; }
  finally { clearTimeout(timer); }
}
async function checkHttps(auto) {
  const note = $("#https-note");
  const raw = $("#f-url").value.trim();
  const u = parseUrl(raw);
  if (!u || u.protocol !== "http:") { note.hidden = true; return; }
  const useIt = () => { $("#f-url").value = httpsOf(raw); note.hidden = true; checkDuplicate(); };
  note.replaceChildren(httpMark(), el("span", { text: "This address isn't secure (http)." }), el("button", { type: "button", text: "Use https", onclick: useIt }));
  note.hidden = false;
  if (!auto || editingId || httpsKept === raw) return;
  if (await httpsWorks(httpsOf(raw)) && $("#f-url").value.trim() === raw) {
    $("#f-url").value = httpsOf(raw);
    note.replaceChildren(el("span", { text: "Using the secure address (https)." }),
      el("button", { type: "button", text: "Undo", onclick: () => { httpsKept = raw; $("#f-url").value = raw; checkDuplicate(); checkHttps(false); } }));
    checkDuplicate();
  }
}

$("#f-url").addEventListener("input", () => { checkDuplicate(); if (!/^http:/i.test($("#f-url").value.trim())) $("#https-note").hidden = true; });
$("#f-url").addEventListener("change", () => { checkDuplicate(); doLookup(false); checkHttps(true); });
$("#f-url").addEventListener("paste", () => setTimeout(() => { checkDuplicate(); doLookup(false); checkHttps(true); }, 0));
$("#btn-lookup").addEventListener("click", () => doLookup(true));

// Fair use: each person can keep up to 10,000 Pagemarks (far more than everyday use). The daily
// checks look at every Pagemark, so this keeps them quick for everyone.
const PAGEMARK_LIMIT = 10000;
const limitMessage = () => ask({
  title: "You've reached 10,000 Pagemarks",
  text: "That's the most one person can keep, so the daily checks stay quick for everyone. To add more, delete some you no longer need. Organize → Link health → Broken is a good place to start.",
  ok: "OK", cancel: null
});

$("#form-edit").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!editingId && pagemarks.length >= PAGEMARK_LIMIT) { await limitMessage(); return; }
  const u = parseUrl($("#f-url").value);
  if (!u) { toast("Please enter a valid web address."); $("#f-url").focus(); return; }

  const data = {
    url: u.href,
    normUrl: normalizeUrl(u.href),
    title: $("#f-title").value.trim() || hostOf(u.href),
    description: $("#f-desc").value.trim(),
    folder: cleanFolder($("#f-folder").value),
    tags: parseTags($("#f-tags").value),
    notes: $("#f-notes").value.trim(),
    readLater: $("#f-later").checked,
    updatedAt: serverTimestamp()
  };

  // The save window (from the browser button) also has Add to Home and Pin
  if (QUICK) { data.starred = $("#f-star").checked; data.pinned = $("#f-pin").checked; }

  // Content rules: checked at the moment of saving
  const saveBtn = $("#btn-save");
  if (saveBtn.disabled) return;   // v196: already checking or saving (a second tap or Enter)
  saveBtn.disabled = true; saveBtn.textContent = "Checking…";
  const verdict = await checkPagemark(data);
  if (!verdict.ok) {
    saveBtn.disabled = false; saveBtn.textContent = "Save";
    await refuse(1, undefined, verdict.why === "test" ? "" : hostOf(data.url));
    return;
  }

  // v196: the form closes as soon as the Pagemark is stored on this device; it doesn't wait for the
  // database to confirm. On a weak connection that confirmation can take a long time, or come only
  // once you're back online, and waiting for it left the window sitting there with Save ready to
  // tap again (each tap made another copy).
  saveBtn.textContent = "Saving…";
  const label = data.title || hostOf(data.url);
  let ref, write;
  if (editingId) {
    const before = pagemarks.find((x) => x.id === editingId);
    if (before && (before.folder || "") !== data.folder) data.folderMovedAt = serverTimestamp();
    if (before && normalizeUrl(before.url) !== data.normUrl) { data.link = { status: "pending" }; data.markedBroken = false; data.confirmedWorking = null; data.riskOk = null; data.changeOk = null; if (before.archivedFrom) data.archivedFrom = null; }
    ref = doc(pmCol(), editingId);
    write = () => updateDoc(ref, data);
  } else {
    ref = doc(pmCol());
    write = () => setDoc(ref, { ...data, createdAt: serverTimestamp(), ...(data.folder ? { folderMovedAt: serverTimestamp() } : {}) });
  }
  const w = writeOnDevice(ref, write);
  w.server.catch((err) => {
    console.error(err);
    if (!(QUICK && quickFinished)) toast(`“${label}” couldn't be saved. Please try again.`);   // the save window says so itself
  });
  const local = await w.local;
  saveBtn.disabled = false; saveBtn.textContent = "Save";
  if (!local) { toast("Could not save. Please try again."); return; }

  if (QUICK) {
    // The small save window closes itself once the database has the Pagemark. If it hasn't heard
    // back within a few seconds, it stays open and says the Pagemark is saved on this device.
    const heard = await Promise.race([w.server.then(() => "ok", () => "failed"), wait(3000).then(() => "waiting")]);
    if (heard === "failed") return;              // the message above says so; the form stays open
    quickWaiting = heard === "waiting" ? w.server : null;
  }
  quickSaved = true;
  dlgEdit.close();
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Starts a write and reports two moments: local = it's stored on this device (true), or it failed
// at once (false); server = the database has it. Firestore keeps the write on the device either way
// and sends it whenever the connection allows.
function writeOnDevice(ref, write) {
  let server;
  try { server = write(); } catch (e) { server = Promise.reject(e); }
  const local = new Promise((resolve) => {
    let unsub = null, done = false;
    const finish = (ok) => { if (done) return; done = true; if (unsub) unsub(); resolve(ok); };
    server.then(() => finish(true), () => finish(false));
    // A listener started after the write sees the device's copy, which already includes it
    unsub = onSnapshot(ref, { includeMetadataChanges: true }, (s) => { if (s.exists()) finish(true); }, () => {});
    if (done && unsub) unsub();
  });
  return { local, server };
}

// Deleting one Pagemark doesn't ask first: it goes to Recently deleted, with Undo right there.
const goneMsg = (b) => `“${plainTitle(b.title) || hostOf(b.url)}” moved to Recently deleted.`;
async function deleteOne(b) { await trashPagemarks([b], goneMsg(b)); }

$("#btn-delete").addEventListener("click", async () => {
  if (!editingId) return;
  const doomed = pagemarks.find((x) => x.id === editingId);
  dlgEdit.close();
  if (doomed) await trashPagemarks([doomed], goneMsg(doomed));
});

// ---------- Recently deleted ----------
// Deleting marks a Pagemark deletedAt instead of erasing it. It leaves every list, count, search,
// link check and Librarian review, and waits in Recently deleted (Organize, bottom of the sidebar)
// for 30 days. Restore puts it back exactly as it was, folder included (the folder comes back too).
const HEALTH_VIEWS = ["ok", "broken", "moved", "unknown", "unsafe", "changed", "http"];
const msOf = (t) => (t && t.toMillis ? t.toMillis() : 0);
const eraseDate = (b) => new Date(msOf(b.deletedAt) + TRASH_DAYS * 864e5);

// v196: all the batches are handed over at once, so they're all stored on this device straight away
// (before, offline, only the first 400 were, because each waited for the database to confirm).
// The promise is the database's confirmation.
function writeAll(list, fn) {
  const commits = [];
  for (let i = 0; i < list.length; i += 400) {
    const batch = writeBatch(db);
    for (const b of list.slice(i, i + 400)) fn(batch, doc(pmCol(), b.id), b);
    commits.push(batch.commit());
  }
  return Promise.all(commits);
}
async function trashPagemarks(list, msg) {
  if (!list.length) return;
  // v196: Undo shows straight away; it doesn't wait for the database (which can take a while offline)
  const ids = new Set(list.map((b) => b.id));
  const sent = writeAll(list, (batch, ref) => batch.update(ref, { deletedAt: serverTimestamp() }));
  sent.catch((e) => { console.error(e); hideUndo(); toast("Couldn't delete. Please try again."); });
  if (msg) showUndo(msg, () => restorePagemarks(list.filter((b) => ids.has(b.id)), null), list.length === 1 ? "Moved to Recently deleted." : msg);
  try { await dropEmptiedFolders(list); } catch (e) { console.error(e); }
}
async function restorePagemarks(list, msg, shortMsg) {
  if (!list.length) return;
  // v196: like deleting, this doesn't wait for the database before saying it's done
  writeAll(list, (batch, ref) => batch.update(ref, { deletedAt: null }))
    .catch((e) => { console.error(e); hideUndo(); toast("Couldn't restore. Please try again."); });
  if (msg) showUndo(msg, null, shortMsg);
}
async function eraseForGood(list) {
  try { await writeAll(list, (batch, ref) => batch.delete(ref)); }
  catch (e) { console.error(e); toast("Couldn't delete. Are you online?"); }
}
// Once each visit: anything deleted more than 30 days ago is erased
function purgeTrash() {
  const cutoff = Date.now() - TRASH_DAYS * 864e5;
  const old = trashed.filter((b) => msOf(b.deletedAt) && msOf(b.deletedAt) < cutoff);
  if (old.length) eraseForGood(old);
}

function renderTrash() {
  const list = [...trashed].sort((a, b) => msOf(b.deletedAt) - msOf(a.deletedAt));
  $("#trash-empty").hidden = !list.length;
  const today = new Date().setHours(0, 0, 0, 0);
  const rows = list.map((b) => {
    const when = msOf(b.deletedAt) >= today ? "deleted today" : "deleted " + fmtDate(new Date(msOf(b.deletedAt)));
    const meta = el("div", { class: "bm-meta" }, hostOf(b.url) + " · from " + (b.folder ? nameOf(b.folder) : "Unfiled") + " · " + when + " · erased " + fmtDate(eraseDate(b)));
    const title = el("div", { class: "title-line" }, el("div", { class: "title-text" },
      el("a", { class: "bm-title", href: parseUrl(b.url) ? parseUrl(b.url).href : "#", target: "_blank", rel: "noopener noreferrer", text: plainTitle(b.title) || hostOf(b.url) })));
    const actions = el("div", { class: "bm-actions" },
      el("button", { class: "btn small", text: "Restore", onclick: () => restorePagemarks([b], `“${plainTitle(b.title) || hostOf(b.url)}” is back in ${b.folder ? "“" + nameOf(b.folder) + "”" : "Unfiled"}.`, `Back in ${b.folder ? "“" + nameOf(b.folder) + "”" : "Unfiled"}.`) }),
      el("button", { class: "btn small danger", text: "Delete now", onclick: async () => {
        if (await ask({ title: "Delete it for good?", text: `“${plainTitle(b.title) || hostOf(b.url)}” will be erased. This can't be undone.`, ok: "Delete now", danger: true })) eraseForGood([b]);
      } }));
    const host = hostOf(b.url);
    const fav = el("div", { class: "fav", "aria-hidden": "true" });
    if (host) fav.append(favImg(b, host, fav)); else fav.textContent = "?";
    return el("li", { class: "bm trash-row" }, el("span", { class: "pick-space" }), fav, el("div", { class: "bm-body" }, title, meta), el("div", { class: "bm-side" }, actions));
  });
  $("#list").hidden = !rows.length;
  $("#list").replaceChildren(...(rows.length ? [el("section", { class: "home-group list-group" }, el("ul", { class: "bm-list" }, ...rows))] : []));
  $("#empty").hidden = rows.length > 0;
  if (!rows.length) { $("#empty-title").textContent = "Nothing here."; $("#empty-hint").textContent = `Pagemarks you delete wait here for ${TRASH_DAYS} days.`; }
}
$("#trash-empty").addEventListener("click", async () => {
  const n = trashed.length;
  if (!n) return;
  if (!(await ask({ title: `Erase ${plural(n, "Pagemark")} for good?`, text: "Everything in Recently deleted will be erased. This can't be undone.", ok: "Empty now", danger: true }))) return;
  await eraseForGood([...trashed]);
});

// The quiet message at the bottom after a delete (or Use https for all). It doesn't block the page.
// v218: it closes by itself after 10 seconds on a computer and 6 on a phone (nothing is lost:
// deleted Pagemarks wait in Recently deleted). The countdown pauses while the pointer is over it
// or Undo has keyboard focus. It also closes when you close it, go somewhere else, or another
// message replaces it. On a phone it's one slim line, with the shorter wording if one is given.
let undoFn = null, undoTimer = null, undoEnds = 0, undoLeft = 0;
// A phone-width screen: the same test as the layout (a narrow window, or a narrow one once Text size zooms it)
const narrowScreen = () => window.matchMedia("(max-width: 760px)").matches || document.documentElement.classList.contains("mw760");
function startUndoTimer(ms) {
  clearTimeout(undoTimer);
  undoEnds = Date.now() + ms;
  undoTimer = setTimeout(hideUndo, ms);
}
function pauseUndoTimer() {
  if (!undoTimer) return;
  clearTimeout(undoTimer); undoTimer = null;
  undoLeft = Math.max(0, undoEnds - Date.now());
}
function resumeUndoTimer() {
  if ($("#undo-bar").hidden || undoTimer) return;
  if ($("#undo-bar").matches(":hover, :focus-within")) return;
  startUndoTimer(Math.max(undoLeft, 3000));   // always a moment to read it again
}
function showUndo(msg, fn, shortMsg) {
  $("#undo-text").textContent = narrowScreen() && shortMsg ? shortMsg : msg;
  undoFn = fn;
  $("#undo-btn").hidden = !fn;
  $("#undo-bar").hidden = false;
  startUndoTimer(narrowScreen() ? 6000 : 10000);
}
function hideUndo() { clearTimeout(undoTimer); undoTimer = null; $("#undo-bar").hidden = true; undoFn = null; }
$("#undo-btn").addEventListener("click", async () => { const f = undoFn; hideUndo(); if (f) await f(); });
$("#undo-close").addEventListener("click", hideUndo);
$("#undo-bar").addEventListener("mouseenter", pauseUndoTimer);
$("#undo-bar").addEventListener("mouseleave", resumeUndoTimer);
$("#undo-bar").addEventListener("focusin", pauseUndoTimer);
$("#undo-bar").addEventListener("focusout", () => setTimeout(resumeUndoTimer, 0));

// ---------- Use https for all that offer it (Not secure view) ----------
// Only addresses whose secure version the checker found working. One that's also saved with https
// already is skipped, so this never makes a duplicate. Undo puts the old addresses back.
function httpsReady(items) {
  const ready = [], dupes = [];
  for (const b of items) {
    if (!isHttp(b) || !b.link || b.link.https !== "yes") continue;
    const n = normalizeUrl(b.url);
    if (pagemarks.some((o) => o.id !== b.id && !isHttp(o) && normalizeUrl(o.url) === n)) dupes.push(b); else ready.push(b);
  }
  return { ready, dupes };
}
function renderHttpsAll(items) {
  const box = $("#https-all");
  if (view.type !== "http" || $("#search").value.trim()) { box.hidden = true; return; }
  const { ready } = httpsReady(items);
  box.hidden = ready.length < 2;   // one is easier with its own Use https button
  $("#https-all-text").textContent = `${ready.length} of these have a working secure version.`;
  $("#https-all-btn").textContent = `Use https for all ${ready.length}`;
}
$("#https-all-btn").addEventListener("click", async () => {
  const { ready, dupes } = httpsReady(pagemarks.filter(isHttp));
  if (!ready.length) return;
  const before = ready.map((b) => ({ id: b.id, url: b.url, normUrl: b.normUrl || normalizeUrl(b.url), link: b.link }));
  try {
    await writeAll(ready, (batch, ref, b) => {
      const u = parseUrl(httpsOf(b.url));
      if (u) batch.update(ref, { url: u.href, normUrl: normalizeUrl(u.href), link: { ...b.link, https: null }, updatedAt: serverTimestamp() });
    });
  } catch (e) { console.error(e); toast("Couldn't change them. Are you online?"); return; }
  const skipped = dupes.length ? ` Skipped ${dupes.length} already saved with https.` : "";
  showUndo(`Changed ${ready.length} ${ready.length === 1 ? "address" : "addresses"} to https.` + skipped, async () => {
    try { await writeAll(before, (batch, ref, b) => batch.update(ref, { url: b.url, normUrl: b.normUrl, link: b.link, updatedAt: serverTimestamp() })); }
    catch (e) { console.error(e); toast("Couldn't undo. Are you online?"); }
  });
});

// ---------- Settings ----------
const dlgSettings = $("#dlg-settings");
$("#btn-settings").addEventListener("click", () => { $("#import-status").textContent = ""; updateAdminPriceTag(); renderExtSettings(); renderAllowedSites(); dlgSettings.showModal(); });
$("#btn-close-settings").addEventListener("click", () => dlgSettings.close());

// ---------- Admin: the owner's page (invite list, allowed sites, backups, shortcuts, notes) ----------
function openAdmin() {
  if (!isAdmin) return;
  dlgSettings.close();
  document.body.classList.add("admin-open");
  $("#admin-page").hidden = false;
  renderHolidayList();
  renderAiCard();
  renderJobsCard();
  window.scrollTo(0, 0);
  $("#admin-page h1").focus?.();
}
function closeAdmin() {
  if (!document.body.classList.contains("admin-open")) return;
  document.body.classList.remove("admin-open");
  $("#admin-page").hidden = true;
}
// Admin → AI for the Librarian. The weekly price check (checker/ai-prices.mjs) saves the AI
// provider's price list in the owner's own settings; model names come only from there.
// Each visit's size is the most it can send and receive, so the costs are the most a visit costs.
const AI_VISITS = [
  { key: "file", label: "File Unfiled Pagemarks", tin: 73000, tout: 30000 },     // 2,000 Pagemarks
  { key: "review", label: "Review the whole library", tin: 90000, tout: 6000 },  // trimmed to stay under 100,000
];
const aiName = (p) => p.name.replace(/^Claude\s+/, "");   // every model on the list is the same family
const aiCost = (p, v) => (v.tin * p.input + v.tout * p.output) / 1e6;
const fmtCost = (x) => x < 0.005 ? "under 1¢" : x < 1 ? `${Math.round(x * 100)}¢` : `$${x.toFixed(2)}`;
const fmtRate = (n) => "$" + (Number.isInteger(n) ? n : Number.isInteger(n * 100) ? n.toFixed(2) : n);
// ---------- v219: Admin → Automatic jobs ----------
// One line per job: what it does, when it runs (from the workflow's schedule, shown in your own time,
// so summer time is handled), where it runs, and its last run. Each job saves that last line itself
// (checker/job-status.mjs) in users/{uid}/meta/jobs, which this card asks for with watch: true.
// "on" is where the job lives today; the last run says where it actually ran. When a job moves to
// Firebase, change its "on" here too.
const JOBS = [
  { id: "checkLinks", name: "Link check", what: "Checks every Pagemark: working, moved, broken or may be unsafe.", cron: "17 7 * * *", on: "GitHub" },
  { id: "browserCheck", name: "Browser check", what: "Opens every Pagemark in a real browser, to see where it really ends up.", cron: "11 5 * * 0", on: "GitHub" },
  { id: "backup", name: "Daily backup", what: "Copies everyone's Pagemarks to a private backup, kept 14 days.", cron: "47 6 * * *", on: "GitHub" },
  { id: "offsiteBackup", name: "Outside backup", what: "A locked copy of everything, kept 12 weeks in a private storage area.", cron: "23 4 * * 1", on: "GitHub" },
  { id: "aiPrices", name: "AI prices", what: "Reads the AI price list for the card below.", cron: "23 8 * * 1", on: "GitHub" },
  { id: "suggestions", name: "Suggestions", what: "Answers Ask for suggestions. Notes only runs that answered someone.", when: "Looks every 15 minutes", on: "GitHub" },
  { id: "restore", name: "Restore Pagemarks", what: "Brings back a library from a daily backup.", when: "When you run it", on: "GitHub" },
  { id: "moveLibrary", name: "Move a library", what: "Moves someone's Pagemarks to a new email.", when: "When you run it", on: "GitHub" },
  { id: "erasePerson", name: "Erase a person", what: "Erases someone and everything of theirs.", when: "When you run it", on: "GitHub" },
];
// "17 7 * * 1" (minute, hour in UTC, any day or one weekday) → "Mondays, 3:17 AM" in your own time
function cronWhen(cron) {
  const [m, h, , , dow] = cron.split(" ");
  const now = new Date();
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), +h, +m));
  if (dow !== "*") at.setUTCDate(at.getUTCDate() + ((+dow - at.getUTCDay() + 7) % 7));   // that weekday, in UTC
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (dow === "*") return "Every night, " + time;
  return at.toLocaleDateString(undefined, { weekday: "long" }) + "s, " + time;
}
const cronDays = (cron) => (cron.split(" ")[4] === "*" ? 1 : 7);
async function renderJobsCard() {
  if (!isAdmin || !user) return;
  const ref = doc(db, "users", user.uid, "meta", "jobs");
  let d = {};
  try { const s = await getDoc(ref); if (s.exists()) d = s.data(); } catch (err) { console.error(err); }
  if (d.watch !== true) { try { await setDoc(ref, { watch: true }, { merge: true }); } catch (err) { console.error(err); } }
  const runs = d.runs || {};
  let late = 0;
  const rows = JOBS.map((j) => {
    const r = runs[j.id];
    const at = r && r.at && r.at.toDate ? r.at.toDate() : null;
    let last = "Not noted yet";
    if (at) {
      const isLate = j.cron && Date.now() - at.getTime() > (cronDays(j.cron) * 24 + 6) * 3600e3;
      if (isLate) late++;
      last = [el("span", { class: isLate ? "job-late" : "", text: (isLate ? "Late: " : "") + at.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) }),
        r.summary ? el("span", { class: "job-summary", text: " · " + r.summary }) : "",
        r.ok === false ? el("span", { class: "job-late", text: " · didn't finish" }) : ""];
    }
    return [el("strong", { text: j.name }), j.what, j.cron ? cronWhen(j.cron) : j.when, (r && r.where) || j.on, last];
  });
  $("#jobs-table").replaceChildren(aiTable(["Job", "What it does", "When", "Runs on", "Last run"], rows, 99));
  $("#jobs-note").textContent = late
    ? "“Late” means a job hasn't finished on time. On GitHub, open Actions to see what happened."
    : "If a job fails, GitHub also emails you.";
}

function aiTable(head, rows, numFrom) {   // columns from numFrom on hold numbers, set to the right
  return el("table", { class: "ai-table" },
    el("thead", {}, el("tr", {}, ...head.map((h, i) => el("th", { class: i >= numFrom ? "num" : "", text: h })))),
    el("tbody", {}, ...rows.map((r) => el("tr", {}, ...r.map((c, i) => el("td", { class: i >= numFrom ? "num" : "" }, ...(Array.isArray(c) ? c : [c])))))));
}
// v198: price-change dates are saved as "2027-03-08" (a day, not a moment)
const dayOf = (iso) => new Date(iso + "T12:00:00");
const daysSince = (iso) => (Date.now() - dayOf(iso).getTime()) / 864e5;
const shortDay = (iso) => dayOf(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
// v198: Settings → Admin shows "Price change" for 30 days after a model in use changes price
async function updateAdminPriceTag() {
  const tagEl = $("#admin-price-tag");
  if (!tagEl || !isAdmin || !user || DEMO) return;
  try {
    const s = await getDoc(doc(db, "users", user.uid, "meta", "aiModels"));
    const d = s.exists() ? s.data() : {};
    const cur = d.current || {};
    const inUse = new Set([cur.file, cur.review].filter(Boolean));
    tagEl.hidden = !(d.priceChanges || []).some((c) => inUse.has(c.id) && daysSince(c.date) < 30);
  } catch (err) { console.error(err); }
}
async function renderAiCard() {
  if (!isAdmin || !user) return;
  const ref = doc(db, "users", user.uid, "meta", "aiModels");
  let d = {};
  try { const s = await getDoc(ref); if (s.exists()) d = s.data(); } catch (err) { console.error(err); }
  // Ask the weekly check to save prices here (Admin is the only place that sets this)
  if (d.watch !== true) { try { await setDoc(ref, { watch: true }, { merge: true }); } catch (err) { console.error(err); } }
  const status = $("#ai-status");
  const prices = Array.isArray(d.prices) ? d.prices : [];
  if (!prices.length) {
    $("#ai-current").replaceChildren();
    $("#ai-others").replaceChildren();
    status.textContent = "No prices yet. On GitHub, open Actions → Check AI prices → Run workflow, then reopen Admin in a minute.";
    return;
  }
  // The lower price where a model has two (it depends on how long a request is)
  const rowFor = (id) => prices.find((p) => p.id === id && !/over/i.test(p.tier)) || prices.find((p) => p.id === id);
  const cur = d.current || {};
  const inUse = new Set([cur.file, cur.review]);
  // v198: a price that changed in the last 90 days says what it was, and when it changed
  const changes = Array.isArray(d.priceChanges) ? d.priceChanges : [];
  const changeNote = (p) => {
    const c = changes.find((x) => x.name === p.name && (x.tier || "") === (p.tier || "") && daysSince(x.date) < 90);
    return c ? [el("span", { class: "ai-change", text: `was ${fmtRate(c.fromIn)} / ${fmtRate(c.fromOut)}, changed ${shortDay(c.date)}` })] : [];
  };
  $("#ai-current").replaceChildren(aiTable(["Kind", "Model", "In / out", "Max"],
    AI_VISITS.map((v) => {
      const p = rowFor(cur[v.key]);
      return p ? [v.label, aiName(p), [`${fmtRate(p.input)} / ${fmtRate(p.output)}`, ...changeNote(p)], fmtCost(aiCost(p, v))]
               : [v.label, cur[v.key] || "—", "not on the price list", "—"];
    }), 2));

  // Other options: every model on sale now, cheapest first. New means it appeared after the first check.
  const seen = d.firstSeen || {};
  const isNew = (p) => d.baseline && seen[p.name] > d.baseline && Date.now() - Date.parse(seen[p.name]) < 120 * 864e5;
  const names = new Set();
  const others = prices
    .filter((p) => !p.retired && !p.limited && !/over/i.test(p.tier) && !names.has(p.name) && names.add(p.name))
    .sort((a, b) => a.input - b.input || a.output - b.output);
  const tag = (t) => el("span", { class: "ai-tag", text: t });
  $("#ai-others").replaceChildren(aiTable(["Model", "In", "Out", "File Unfiled", "Review library"],
    others.map((p) => [
      [aiName(p), ...(inUse.has(p.id) ? [" ", tag("In use")] : []), ...(isNew(p) ? [" ", tag("New")] : []), ...changeNote(p)],
      fmtRate(p.input), fmtRate(p.output), fmtCost(aiCost(p, AI_VISITS[0])), fmtCost(aiCost(p, AI_VISITS[1])),
    ]), 1),
    el("p", { class: "muted ai-foot", text: "In and out are dollars per million tokens. Costs are the most one request can cost; most cost far less. Filing costs more than a review because the AI writes an answer for every Unfiled Pagemark (up to 2,000), while a review mostly reads, and writing costs five times as much." }));
  const newCount = others.filter(isNew).length;
  $("#ai-others-summary").textContent = `Other options (${others.length}${newCount ? `, ${newCount} new` : ""})`;

  // v198: every price change noted, newest first
  const rate = (i, o) => `${fmtRate(i)} / ${fmtRate(o)}`;
  $("#ai-changes").replaceChildren(changes.length
    ? el("div", {}, el("h4", { class: "mini-head ai-changes-head", text: "Price changes" }),
        el("ul", { class: "ai-changes-list" }, ...changes.map((c) => el("li", {
          text: `${fmtDate(dayOf(c.date))}: ${aiName(c)}${c.tier ? ` (${c.tier})` : ""} went from ${rate(c.fromIn, c.fromOut)} to ${rate(c.toIn, c.toOut)}.` }))))
    : el("p", { class: "muted ai-foot", text: d.changesSince
        ? `No price changes since ${fmtDate(dayOf(d.changesSince))}.`
        : "No price changes noted yet. The weekly check notes them from its next run." }));

  const when = (t) => t && t.toMillis ? fmtDate(new Date(t.toMillis())) : "";
  const parts = [`Prices as of ${when(d.pricesAt) || when(d.checkedAt)}, from `, el("a", { href: d.source || "#", target: "_blank", rel: "noopener", text: "the provider's price list" }), "."];
  if (d.pricesOk === false) parts.push(` The last check (${when(d.checkedAt)}) couldn't read the list, so these are the last good prices.`);
  parts.push(" Checked every Monday. To check now: GitHub → Actions → Check AI prices → Run workflow.");
  status.replaceChildren(...parts);
}
$("#btn-admin").addEventListener("click", openAdmin);
$("#btn-admin-back").addEventListener("click", closeAdmin);
// Settings → Holidays: the four faiths sit behind "Choose faiths"
$("#btn-faiths").addEventListener("click", () => {
  const row = $("#faith-row");
  row.hidden = !row.hidden;
  $("#btn-faiths").setAttribute("aria-expanded", String(!row.hidden));
  $("#btn-faiths").textContent = row.hidden ? "Choose faiths ▸" : "Choose faiths ▾";
});

// Import (Chrome / Edge / Firefox favorites HTML export)
const GENERIC_ROOTS = new Set([
  "bookmarks bar", "bookmarks toolbar", "favorites bar", "other bookmarks",
  "other favorites", "mobile bookmarks", "bookmarks menu", "bookmarks", "favorites"
]);

function parseFavoritesHtml(html) {
  const docu = new DOMParser().parseFromString(html, "text/html");
  const out = [];
  function walk(dl, path) {
    for (const dt of dl.children) {
      if (dt.tagName !== "DT") continue;
      const h3 = dt.querySelector(":scope > h3");
      const a = dt.querySelector(":scope > a");
      if (h3) {
        const sub = dt.querySelector(":scope > dl") || (dt.nextElementSibling && dt.nextElementSibling.tagName === "DL" ? dt.nextElementSibling : null);
        const name = h3.textContent.trim();
        const nextPath = path.length === 0 && GENERIC_ROOTS.has(name.toLowerCase()) ? path : [...path, name];
        if (sub) walk(sub, nextPath);
      } else if (a) {
        const dd = dt.nextElementSibling && dt.nextElementSibling.tagName === "DD" ? dt.nextElementSibling : dt.querySelector(":scope > dd");
        const tags = (a.getAttribute("tags") || "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
        const inHome = path[0] === HOME_EXPORT_FOLDER;
        out.push({
          url: a.getAttribute("href") || "",
          title: a.textContent.trim(),
          addDate: parseInt(a.getAttribute("add_date") || "0", 10),
          folder: inHome ? "" : nextFolder(path),
          tags: tags.filter((t) => t !== "read-later"),
          readLater: tags.includes("read-later"),
          notes: dd ? dd.textContent.trim() : "",
          homeOnly: inHome
        });
      }
    }
  }
  const nextFolder = (p) => p.join(" / ");
  const root = docu.querySelector("dl");
  if (root) walk(root, []);
  return out;
}

$("#file-import").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const status = $("#import-status");
  status.textContent = "Reading file…";
  $("#import-details").hidden = true;
  try {
    const text = await file.text();
    if (/^\s*[\[{]/.test(text) || /\.(json|jsonlz4)$/i.test(file.name)) {
      status.textContent = "That looks like a Firefox backup file, which only Firefox can read. In Firefox, use Export Bookmarks to HTML instead, then choose that file here.";
      return;
    }
    const items = parseFavoritesHtml(text);
    // What didn't come in, and why: shown on screen once, never saved
    const notes = { already: [], repeated: [], notWeb: [], refused: [] };
    const label = (it) => (it.title || it.url || "(untitled)").slice(0, 200);
    const seen = new Set(pagemarks.map((b) => b.normUrl || normalizeUrl(b.url)));
    const toAdd = [];
    const starUrls = new Set();              // from a "★ Home" folder in a Pagemarks export
    let skipped = 0;
    const addedFromFile = new Set();
    for (const it of items) {
      const u = parseUrl(it.url);
      if (!u) { skipped++; notes.notWeb.push({ title: label(it), where: (it.url || "").slice(0, 60) }); continue; }
      const n = normalizeUrl(u.href);
      if (it.homeOnly) starUrls.add(n);
      if (seen.has(n)) {
        if (!it.homeOnly) {
          skipped++;
          (addedFromFile.has(n) ? notes.repeated : notes.already).push({ title: label(it), where: hostOf(u.href) });
        }
        continue;
      }
      seen.add(n);
      addedFromFile.add(n);
      toAdd.push({
        url: u.href,
        normUrl: n,
        title: it.title || hostOf(u.href),
        description: "",
        folder: cleanFolder(it.folder),
        tags: it.tags || [],
        notes: it.notes || "",
        readLater: !!it.readLater,
        createdAt: it.addDate > 0 ? Timestamp.fromMillis(it.addDate * 1000) : serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    }
    for (const d of toAdd) if (starUrls.has(d.normUrl)) d.starred = true;
    // Content rules: quick checks first, then the family-safe lookup once per site
    let refused = 0;
    let checked = toAdd.filter((d) => {
      const r = quickCheck(d);
      if (!r.ok) notes.refused.push({ title: d.title, where: hostOf(d.url),
        why: r.why === "words" ? "a blocked word in its title or address" : "its site is on the blocked list" });
      return r.ok;
    });
    refused += toAdd.length - checked.length;
    const hosts = [...new Set(checked.map((d) => hostOf(d.url)))];
    const allowedHost = new Map();
    let done = 0;
    const work = async () => {
      while (hosts.length) {
        const h = hosts.pop();
        allowedHost.set(h, await familyDnsAllows(h));
        status.textContent = `Checking sites against the content rules… ${++done}`;
      }
    };
    await Promise.all(Array.from({ length: 8 }, work));
    const passed = checked.filter((d) => {
      if (allowedHost.get(hostOf(d.url)) !== false) return true;
      notes.refused.push({ title: d.title, where: hostOf(d.url), why: "the family-safe check flags its site as adult or harmful" });
      return false;
    });
    refused += checked.length - passed.length;
    toAdd.length = 0; toAdd.push(...passed);
    if (refused) countRefusals(refused);
    // Fair use: keep within 10,000 Pagemarks
    const room = Math.max(0, PAGEMARK_LIMIT - pagemarks.length);
    const overLimit = Math.max(0, toAdd.length - room);
    if (overLimit) toAdd.length = room;
    const toStar = pagemarks.filter((b) => !b.starred && starUrls.has(b.normUrl || normalizeUrl(b.url)));
    if (!toAdd.length && !toStar.length) {
      status.textContent = `Nothing new to import (${skipped} duplicates or unsupported links skipped` + (refused ? `, ${refused} not allowed under the content rules).` : ").");
      showImportDetails(notes);
      return;
    }
    for (let i = 0; i < toAdd.length; i += 400) {
      const batch = writeBatch(db);
      for (const d of toAdd.slice(i, i + 400)) batch.set(doc(pmCol()), d);
      await batch.commit();
      status.textContent = `Imported ${Math.min(i + 400, toAdd.length)} of ${toAdd.length}…`;
    }
    for (let i = 0; i < toStar.length; i += 400) {
      const batch = writeBatch(db);
      for (const b of toStar.slice(i, i + 400)) batch.update(doc(pmCol(), b.id), { starred: true });
      await batch.commit();
    }
    status.textContent = `Done: ${toAdd.length} imported, ${skipped} skipped` + (refused ? `, ${refused} not allowed under the content rules.` : ".")
      + (overLimit ? ` ${overLimit} more weren't added, because each person can keep up to 10,000 Pagemarks.` : "");
    showImportDetails(notes);
  } catch (err) {
    console.error(err);
    status.textContent = "Import failed: " + (err.message || err);
  } finally {
    e.target.value = "";
  }
});

const TEST_HOST_NAME = "blocked-test.pagemarks.com";
// After an import: a "Show details" list of what didn't come in and why.
// Built from the file you chose, shown on this screen only, and never saved.
function showImportDetails(notes) {
  const box = $("#import-details");
  const groups = [
    ["Already in Pagemarks", notes.already, false],
    ["Duplicates in your file (one copy of each was kept)", notes.repeated, false],
    ["Not a web page (such as a browser's own list or a bookmarklet)", notes.notWeb, false],
    ["Not allowed under the content rules", notes.refused, true]
  ].filter(([, list]) => list.length);
  box.hidden = !groups.length;
  if (!groups.length) return;
  $("#import-details-list").replaceChildren(...groups.map(([title, list, why]) => el("div", { class: "imp-group" },
    el("p", { class: "imp-head", text: `${title} (${list.length})` }),
    el("ul", {}, ...list.map((x) => el("li", {},
      el("span", { class: "imp-title", text: x.title }),
      x.where ? el("span", { class: "muted", text: " · " + x.where }) : null,
      why && x.why ? el("span", { class: "imp-why", text: " — " + x.why }) : null,
      why && x.where && x.where !== TEST_HOST_NAME ? el("span", {}, " ", el("button", { type: "button", class: "link-btn", text: "Ask for a review",
        onclick: (ev) => { ev.target.replaceWith(el("span", { class: "muted", text: "Review asked" })); requestReview(x.where); } })) : null))))));
  box.open = false;
}

// ---------- Owner: allowed sites and review requests ----------
async function renderAllowedSites() {
  if (!isAdmin) return;
  const sites = await loadAllowedSites();
  const list = $("#allowed-list");
  const all = [...ALLOWED_SITES.map((s) => ({ s, builtIn: true })), ...sites.filter((s) => !ALLOWED_SITES.includes(s)).map((s) => ({ s }))];
  list.replaceChildren(...all.map(({ s, builtIn }) => el("li", {}, el("span", { text: s }), " ",
    builtIn ? el("span", { class: "muted", text: "(built in)" })
      : el("button", { type: "button", class: "link-btn", text: "Remove", onclick: () => saveAllowed(sites.filter((x) => x !== s)) }))));
  // Review requests, grouped by site
  let reqs = [];
  try { reqs = (await getDocsFromServer(collection(db, "reviewRequests"))).docs.map((d) => ({ id: d.id, ...d.data() })); }
  catch (e) { console.warn(e); }
  const byHost = new Map();
  for (const r of reqs) { if (!byHost.has(r.host)) byHost.set(r.host, []); byHost.get(r.host).push(r); }
  const box = $("#review-requests");
  box.replaceChildren(...(byHost.size ? [...byHost].map(([host, rs]) => el("li", {},
    el("a", { href: "https://" + host, target: "_blank", rel: "noopener noreferrer", text: host }),
    el("span", { class: "muted", text: rs.length > 1 ? ` (asked ${rs.length} times)` : "" }), " ",
    el("button", { type: "button", class: "btn small primary", text: "Allow", onclick: async () => { await saveAllowed([...sites, host]); await clearRequests(rs); } }), " ",
    el("button", { type: "button", class: "btn small", text: "Dismiss", onclick: () => clearRequests(rs) })))
    : [el("li", { class: "muted", text: "No requests waiting." })]));
}
async function saveAllowed(list) {
  const clean = [...new Set(list.map((s) => String(s).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "")).filter(Boolean))].sort();
  try { await setDoc(doc(db, "config", "allowedSites"), { sites: clean, updatedAt: serverTimestamp() }); }
  catch (e) { console.error(e); toast("Couldn't save the allowed sites. Please try again."); return; }
  await renderAllowedSites();
}
async function clearRequests(rs) {
  try { for (const r of rs) await deleteDoc(doc(db, "reviewRequests", r.id)); } catch (e) { console.error(e); }
  await renderAllowedSites();
}
$("#allowed-add").addEventListener("submit", async (e) => {
  e.preventDefault();
  const v = $("#allowed-input").value.trim();
  if (!v) return;
  $("#allowed-input").value = "";
  const sites = await loadAllowedSites();
  await saveAllowed([...sites, v]);
});

// Export
function download(name, text, type) {
  const blob = new Blob([text], { type });
  const a = el("a", { href: URL.createObjectURL(blob), download: name });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const stamp = () => new Date().toISOString().slice(0, 10);

// HTML export: the standard bookmark-file format every browser can import.
// Folders (including empty ones) and order come along everywhere; Firefox also keeps tags and notes.
const HOME_EXPORT_FOLDER = "★ Home";
$("#btn-export-html").addEventListener("click", () => {
  const tree = { folders: new Map(), items: [] };
  const nodeFor = (path) => {
    let node = tree;
    for (const part of (path ? path.split(" / ") : [])) {
      if (!node.folders.has(part)) node.folders.set(part, { folders: new Map(), items: [] });
      node = node.folders.get(part);
    }
    return node;
  };
  for (const f of allFolderPaths()) nodeFor(f);           // keeps empty folders too
  for (const b of pagemarks) nodeFor(b.folder).items.push(b);

  const byName = (a, b) => (a.title || a.url).localeCompare(b.title || b.url, undefined, { sensitivity: "base", numeric: true });
  const lines = [];
  const pad = (n) => "    ".repeat(n);
  const secs = (d) => Math.floor(d.getTime() / 1000);
  const link = (b, depth) => {
    const tags = [...(b.tags || [])];
    if (b.readLater) tags.push("read-later");
    const tagAttr = tags.length ? ` TAGS="${esc(tags.join(","))}"` : "";
    const mod = b.updatedAt && b.updatedAt.toDate ? ` LAST_MODIFIED="${secs(b.updatedAt.toDate())}"` : "";
    lines.push(`${pad(depth)}<DT><A HREF="${esc(b.url)}" ADD_DATE="${secs(dateOf(b))}"${mod}${tagAttr}>${esc(b.title || b.url)}</A>`);
    const note = [b.description, b.notes].filter(Boolean).join("\n\n");
    if (note) lines.push(`${pad(depth)}<DD>${esc(note)}`);
  };
  const folderOpen = (name, depth) => { lines.push(`${pad(depth)}<DT><H3>${esc(name)}</H3>`); lines.push(`${pad(depth)}<DL><p>`); };
  const folderClose = (depth) => lines.push(`${pad(depth)}</DL><p>`);
  function emit(node, depth) {
    for (const [name, child] of [...node.folders].sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: "base" }))) {
      folderOpen(name, depth); emit(child, depth + 1); folderClose(depth);
    }
    // Pinned first, then A–Z, so the browser shows them in the same order
    for (const b of [...node.items].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || byName(a, b))) link(b, depth);
  }
  emit(tree, 1);
  // Starred Pagemarks also go in a "★ Home" folder at the end, so daily sites land together in the browser
  const starred = pagemarks.filter((b) => b.starred).sort(byName);
  if (starred.length) { folderOpen(HOME_EXPORT_FOLDER, 1); for (const b of starred) link(b, 2); folderClose(1); }

  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<!-- Exported from Pagemarks. Import this file into any web browser's bookmarks or favorites. -->
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
${lines.join("\n")}
</DL><p>
`;
  download(`pagemarks-${stamp()}.html`, html, "text/html");
});

$("#btn-export-json").addEventListener("click", () => {
  const data = pagemarks.map((b) => ({
    url: b.url, title: b.title, description: b.description || "", folder: b.folder || "",
    tags: b.tags || [], notes: b.notes || "", readLater: !!b.readLater,
    starred: !!b.starred, pinned: !!b.pinned,
    created: dateOf(b).toISOString()
  }));
  download(`pagemarks-${stamp()}.json`, JSON.stringify(data, null, 2), "application/json");
});

// ---------- The Librarian's whole-library review ----------
// The Librarian (librarian.mjs, "library" mode) writes users/{uid}/meta/review:
//   folders: [{ k, type: "merge" | "rename", from, to, why, n }], moves: [{ k, id, title, from, to, why, isNew }],
//   filed (how many Unfiled Pagemarks got a suggestion, shown in Review suggestions), decided: { k: "accepted" | "skipped" },
//   undo: { pm: { id: folderBefore }, paths, pins } — everything needed to put the library back as it was.
// Nothing changes until you accept a suggestion; "Undo this review" reverses everything accepted.
var libReview = null;     // var: read by render(), which can run before this part of the file
var unsubReview = null;
let libReviewReturn = { type: "home", value: null };
const reviewRef = () => doc(db, "users", user.uid, "meta", "review");

function startReview() {
  if (unsubReview) unsubReview();
  unsubReview = onSnapshot(reviewRef(), (s) => { libReview = s.exists() ? s.data() : null; render(); renderLibrarian(); },
    () => { libReview = null; });
}
function reviewOpen() { return !!libReview && libReview.status === "ready"; }
// Unfiled Pagemarks with a suggested folder join the review as its last section ("u" + id)
function lrUnfiled() {
  return pagemarks.filter((b) => !b.folder && b.suggestedFolder)
    .map((b) => ({ k: "u" + b.id, id: b.id, title: b.title || hostOf(b.url), from: "", to: b.suggestedFolder, unfiled: true }));
}
// v199: Unfiled suggestions show whether or not a whole-library review is waiting. They need no
// record of what was decided: accepting files the Pagemark, skipping clears its suggestion.
function lrAll() { return [...(reviewOpen() ? [...(libReview.folders || []), ...(libReview.moves || [])] : []), ...lrUnfiled()]; }
function lrDecided(k) { return (libReview && libReview.decided && libReview.decided[k]) || ""; }
function lrLeft() { return lrAll().filter((x) => x.unfiled || !lrDecided(x.k)); }
function lrAccepted() { return reviewOpen() ? Object.values(libReview.decided || {}).filter((v) => v === "accepted").length : 0; }

function openLibReview() {
  if (view.type !== "libreview") libReviewReturn = view;
  setView({ type: "libreview", value: null });
}
$("#btn-review").addEventListener("click", openLibReview);
$("#btn-open-libreview").addEventListener("click", () => { $("#dlg-settings")?.close?.(); openLibReview(); });
$("#libreview-back").addEventListener("click", () => setView(libReviewReturn));

// Before changing anything, remember how it was (only the first time each Pagemark is touched)
async function lrRemember(ids, k, verdict) {
  const undo = (libReview && libReview.undo) || {};
  const pm = {};
  for (const id of ids) {
    if (undo.pm && id in undo.pm) continue;
    const b = pagemarks.find((x) => x.id === id);
    if (b) pm[id] = b.folder || "";
  }
  const data = { decided: { [k]: verdict } };
  const u = {};
  if (Object.keys(pm).length) u.pm = pm;
  if (!undo.paths) { u.paths = [...extraFolders]; u.pins = [...homePins]; }
  if (Object.keys(u).length) data.undo = u;
  await setDoc(reviewRef(), data, { merge: true });
}

async function lrAccept(item) {
  if (item.type) {
    const affected = pagemarks.filter((b) => b.folder && isInside(b.folder, item.from)).map((b) => b.id);
    const exists = affected.length || extraFolders.some((p) => isInside(p, item.from));
    if (!exists) { await setDoc(reviewRef(), { decided: { [item.k]: "skipped" } }, { merge: true }); return false; }
    await lrRemember(affected, item.k, "accepted");
    await relocateFolder(item.from, item.to);
  } else {
    const b = pagemarks.find((x) => x.id === item.id);
    if (!b) { if (!item.unfiled) await setDoc(reviewRef(), { decided: { [item.k]: "skipped" } }, { merge: true }); return false; }
    if (!item.unfiled || reviewOpen()) await lrRemember([b.id], item.k, "accepted");   // so a review's Undo can put it back
    await updateDoc(doc(pmCol(), b.id), { folder: item.to, suggestedFolder: null, suggestedBy: null, folderMovedAt: serverTimestamp(), updatedAt: serverTimestamp() });
  }
  return true;
}
async function lrSkip(items) {
  const noted = items.filter((x) => !x.unfiled);
  if (noted.length && reviewOpen()) await setDoc(reviewRef(), { decided: Object.fromEntries(noted.map((x) => [x.k, "skipped"])) }, { merge: true });
  // A skipped Unfiled suggestion is cleared, so the Pagemark simply stays Unfiled
  const unf = items.filter((x) => x.unfiled && pagemarks.some((b) => b.id === x.id));
  for (let i = 0; i < unf.length; i += 400) {
    const batch = writeBatch(db);
    for (const x of unf.slice(i, i + 400)) batch.update(doc(pmCol(), x.id), { suggestedFolder: null, suggestedBy: null });
    await batch.commit();
  }
}

async function lrAcceptMany(items) {
  // Folder changes first, so moves land in the folders as they'll be
  const sorted = [...items].sort((a, b) => (b.type ? 1 : 0) - (a.type ? 1 : 0));
  try { for (const it of sorted) await lrAccept(it); }
  catch (e) { console.error(e); toast("Couldn't finish that. Please try again."); }
}

async function lrUndo() {
  const ok = await ask({
    title: "Undo these changes?",
    text: `This puts back the ${plural(lrAccepted(), "change")} you accepted from these suggestions, so your folders are exactly as they were before you asked. Changes you made yourself since then are kept.`,
    ok: "Undo them"
  });
  if (!ok) return;
  const undo = libReview.undo || {};
  relocating++;
  try {
    const entries = Object.entries(undo.pm || {}).filter(([id]) => pagemarks.some((b) => b.id === id));
    for (let i = 0; i < entries.length; i += 400) {
      const batch = writeBatch(db);
      for (const [id, folder] of entries.slice(i, i + 400)) batch.update(doc(pmCol(), id), { folder, updatedAt: serverTimestamp() });
      await batch.commit();
    }
    if (undo.paths) await saveExtraFolders(undo.paths);
    if (undo.pins) await saveHomePins(undo.pins);
    await setDoc(reviewRef(), { status: "undone", undoneAt: serverTimestamp() }, { merge: true });
    setView(libReviewReturn.type === "libreview" ? { type: "home", value: null } : libReviewReturn);
    toast("Done. Your library is back the way it was before you asked.");
  } catch (e) {
    console.error(e); toast("Couldn't undo everything. Please try again.");
  } finally { relocating--; syncFolders(); }
}
$("#libreview-undo").addEventListener("click", lrUndo);
$("#libreview-skip-rest").addEventListener("click", () => lrSkip(lrLeft()));
$("#libreview-accept-rest").addEventListener("click", async () => {
  const left = lrLeft();
  const ok = await ask({ title: `Accept all ${left.length}?`, text: "You can still undo the whole review afterwards.", ok: "Accept all" });
  if (ok) lrAcceptMany(left);
});
$("#libreview-finish").addEventListener("click", async () => {
  if (reviewOpen()) await setDoc(reviewRef(), { status: "closed" }, { merge: true });
  setView(libReviewReturn.type === "libreview" ? { type: "home", value: null } : libReviewReturn);
});

function lrButtons(items, label, desc) {
  return el("span", { class: "lr-actions" },
    el("button", { type: "button", class: "btn small primary", text: label || "Accept", "aria-label": `${label || "Accept"}: ${desc}`, onclick: () => lrAcceptMany(items) }),
    el("button", { type: "button", class: "btn small", text: "Skip", "aria-label": `Skip: ${desc}`, onclick: () => lrSkip(items) }));
}
const quoteName = (p) => `“${p}”`;
// The review was made from a snapshot; point out anything you've changed yourself since then
function lrMoveNote(m) {
  const b = pagemarks.find((x) => x.id === m.id);
  if (!b) return el("span", { class: "lr-stale", text: "You've deleted this Pagemark since you asked. Click Skip." });
  const now = b.folder || "";
  if (now === m.to) return el("span", { class: "lr-stale", text: `You've already put this in “${m.to}” yourself. Click Skip.` });
  if (now !== m.from) return el("span", { class: "lr-stale", text: `You've moved this since you asked: it's now in “${now || "Unfiled"}”. Click Skip to keep it there, or Accept to move it.` });
  return el("span", { class: "lr-from", text: "Now in " + m.from });
}
const lrFolderGone = (x) => !pagemarks.some((b) => b.folder && isInside(b.folder, x.from)) && !extraFolders.some((p) => isInside(p, x.from));
const lrFolderText = (x) => x.type === "merge"
  ? `Merge ${quoteName(x.from)} into ${quoteName(x.to)}` + (x.n ? ` (${plural(x.n, "Pagemark")})` : "")
  : `Rename ${quoteName(x.from)} to ${quoteName(x.to)}`;

function renderLibReview() {
  // v199: one Suggestions page for everything waiting: a whole-library review (when one is open)
  // and folders suggested for Unfiled Pagemarks (by Pagemarks or by a suggestions file)
  $("#view-title").textContent = "Suggestions";
  const open = reviewOpen();
  const all = lrAll();
  const left = lrLeft();
  const accepted = lrAccepted();
  if (!open && !all.length) {
    // Nothing waiting (everything has been accepted or skipped): back to where you were
    setView(libReviewReturn.type === "libreview" ? { type: "home", value: null } : libReviewReturn);
    return;
  }
  const byAI = open || all.some((x) => x.unfiled && pagemarks.find((b) => b.id === x.id)?.suggestedBy === "librarian");
  $("#libreview-intro").textContent = !all.length
    ? "Pagemarks looked over your whole library and found nothing that clearly needs changing."
    : (byAI ? "Made automatically with the help of AI, from your library as it was when you asked. "
            : "Folders suggested by the suggestions file you chose. ")
      + "Accept what helps and skip the rest. Nothing changes until you accept it.";
  $("#libreview-undo-row").hidden = !accepted;
  $("#libreview-undo-text").textContent = `You've accepted ${plural(accepted, "change")}. Changed your mind?`;

  const groups = [];
  const fl = left.filter((x) => x.type);
  const mv = left.filter((x) => !x.type && !x.unfiled);
  const unf = left.filter((x) => x.unfiled);
  if (fl.length || mv.length) groups.push(el("h3", { class: "lr-section", text: `For your whole library (${fl.length + mv.length})` }));
  if (fl.length) {
    groups.push(el("section", { class: "rv-group" },
      el("div", { class: "rv-head" }, folderIcon(), el("span", { class: "rv-name", text: "Folders" }), el("span", { class: "rv-count", text: String(fl.length) })),
      el("ul", { class: "rv-list" }, ...fl.map((x) => el("li", { class: "lr-row" },
        el("div", { class: "lr-main" },
          el("span", { class: "lr-what", text: lrFolderText(x) }),
          lrFolderGone(x) ? el("span", { class: "lr-stale", text: `You've changed or removed “${x.from}” since you asked, so this no longer applies. Click Skip.` }) : null,
          x.why ? el("span", { class: "lr-why", text: x.why }) : null),
        lrButtons([x], "Accept", lrFolderText(x)))))));
  }
  const byDest = new Map();
  for (const m of mv) {
    if (!byDest.has(m.to)) byDest.set(m.to, []);
    byDest.get(m.to).push(m);
  }
  const known = new Set(allFolderPaths());
  for (const [dest, list] of [...byDest.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const parts = dest.split(" / "); const name = parts.pop();
    groups.push(el("section", { class: "rv-group" },
      el("div", { class: "rv-head" }, folderIcon(),
        el("span", { class: "rv-name" }, el("span", { class: "hg-parent", text: "Move to " }),
          parts.length ? el("span", { class: "hg-parent", text: parts.join(" / ") + " / " }) : null, name),
        el("span", { class: "rv-count", text: String(list.length) }),
        known.has(dest) ? null : el("span", { class: "rv-new", text: "new folder" }),
        list.length > 1 ? el("span", { class: "lr-group-actions" }, lrButtons(list, `Accept all ${list.length}`, "all moves to " + dest)) : null),
      el("ul", { class: "rv-list" }, ...list.map((m) => el("li", { class: "lr-row" },
        el("div", { class: "lr-main" },
          el("span", { class: "lr-what", text: m.title }),
          lrMoveNote(m),
          m.why ? el("span", { class: "lr-why", text: m.why }) : null),
        lrButtons([m], "Accept", `move ${m.title} to ${m.to}`))))));
  }
  // v219: folders with look-alike names that the review looked at and left as they are, with why.
  // Just for reading: there's nothing to accept.
  const kept = open && Array.isArray(libReview.kept) ? libReview.kept.filter((x) => Array.isArray(x.folders) && x.folders.length > 1) : [];
  if (kept.length) {
    groups.push(el("h3", { class: "lr-section", text: "Also checked" }));
    groups.push(el("section", { class: "rv-group lr-kept" },
      el("p", { class: "muted lr-kept-intro", text: "Folders with look-alike names that were left as they are:" }),
      el("ul", { class: "rv-list" }, ...kept.map((x) => el("li", { class: "lr-row" },
        el("div", { class: "lr-main" },
          el("span", { class: "lr-what", text: x.folders.map((f) => "“" + f + "”").join(", ").replace(/, (?=[^,]*$)/, " and ") }),
          x.why ? el("span", { class: "lr-why", text: x.why }) : null))))));
  }
  // Folders for Unfiled Pagemarks, grouped by folder. "Change folder…" picks a different one first.
  if (unf.length) {
    groups.push(el("h3", { class: "lr-section", text: `For your Unfiled Pagemarks (${unf.length})` }));
    const byFolder = new Map();
    for (const m of unf) { if (!byFolder.has(m.to)) byFolder.set(m.to, []); byFolder.get(m.to).push(m); }
    for (const [dest, list] of [...byFolder.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
      const parts = dest.split(" / "); const name = parts.pop();
      list.sort((a, b) => (a.title || "").localeCompare(b.title || "", undefined, { sensitivity: "base", numeric: true }));
      groups.push(el("section", { class: "rv-group" },
        el("div", { class: "rv-head" }, folderIcon(),
          el("span", { class: "rv-name" }, parts.length ? el("span", { class: "hg-parent", text: parts.join(" / ") + " / " }) : null, name),
          el("span", { class: "rv-count", text: String(list.length) }),
          known.has(dest) ? null : el("span", { class: "rv-new", text: "new folder" }),
          el("span", { class: "lr-group-actions" },
            el("button", {
              type: "button", class: "btn small rv-change", text: "Change folder…",
              onclick: async () => {
                const f = await pickFolder({ title: list.length > 1 ? `Suggest a different folder for all ${list.length}` : "Suggest a different folder", ok: "Choose", allowNone: false, current: known.has(dest) ? dest : null });
                if (f) setSuggestion(list.map((m) => m.id), f);
              }
            }),
            list.length > 1 ? lrButtons(list, `Accept all ${list.length}`, "file all in " + dest) : null)),
        el("ul", { class: "rv-list" }, ...list.map((m) => el("li", { class: "lr-row" },
          el("div", { class: "lr-main" }, el("span", { class: "lr-what", text: m.title })),
          el("button", {
            type: "button", class: "rv-row-change", text: "Change…", "aria-label": `Suggest a different folder for ${m.title}`,
            onclick: async () => {
              const f = await pickFolder({ title: "Suggest a different folder", ok: "Choose", allowNone: false, current: m.to });
              if (f) setSuggestion([m.id], f);
            }
          }),
          lrButtons([m], "Accept", `file ${m.title} in ${m.to}`))))));
    }
  }
  $("#libreview-groups").replaceChildren(...groups);
  $("#libreview-bar").hidden = !left.length;
  $("#libreview-left").textContent = `${plural(left.length, "suggestion")} left`;
  $("#libreview-done").hidden = !!left.length;
  $("#libreview-done-text").textContent = accepted
    ? `You've been through every suggestion and accepted ${plural(accepted, "change")}. You can still undo ${accepted === 1 ? "it" : "them"} until you click Finish.`
    : "You've been through every suggestion.";
}

// ---------- The Librarian ----------
// Suggests a folder for each Pagemark that has none. The work happens on GitHub (librarian.yml);
// here a person asks, and sees how it's going. The owner gives each person a number of visits.
const LIBRARIAN_MAX = 2000;
let librarian = null;          // this person's librarian/{email} document
let unsubLibrarian = null;
let libraryAll = new Map();    // owner only: email -> librarian document
let unsubLibraryAll = null;

function startLibrarian() {
  if (unsubLibrarian) unsubLibrarian();
  const email = (user.email || "").toLowerCase();
  let before = null;
  unsubLibrarian = onSnapshot(doc(db, "librarian", email),
    (s) => {
      librarian = s.exists() ? s.data() : null;
      const now = librarian ? librarian.status : null;
      if ((before === "waiting" || before === "working") && now === "done")
        toast(librarian.lastMode === "library"
          ? "Your suggestions are ready. Open Organize, then Review suggestions."
          : "Your suggestions are ready. Open Organize, then Review suggestions.");
      if (dlgTidy.open && before !== now) nextTidy();
      before = now;
      renderLibrarian();
    },
    () => { librarian = null; renderLibrarian(); });
}

const unsuggestedCount = () => pagemarks.filter((b) => !b.folder && !b.suggestedFolder).length;

// v199: how many more times you can ask, in plain words
const askLeftText = (n) => n > 0 ? `You can ask ${n === 1 ? "1 more time" : n + " more times"}.` : "You've asked as many times as you can for now.";
function librarianState() {
  if (!librarian) return null;
  const left = librarian.left || 0;
  const status = librarian.status || "idle";
  const busy = status === "waiting" || status === "working";
  const used = librarian.made !== undefined || status !== "idle";
  const lines = [];
  if (busy) {
    lines.push("Pagemarks is preparing your suggestions. They're usually ready within an hour, often sooner. You can keep using Pagemarks or close it.");
  } else if (status === "done") {
    const made = librarian.made || 0;
    // When it last visited, so you can tell whether it's time to ask again
    const who = librarian.finishedAt && librarian.finishedAt.toDate ? "On " + fmtDate(librarian.finishedAt.toDate()) + ", Pagemarks" : "Pagemarks";
    if (librarian.lastMode === "library") lines.push(made
      ? `${who} looked over your whole library and made ${plural(made, "suggestion")}.` + (reviewOpen() ? " They're waiting in Review suggestions." : "")
      : `${who} looked over your whole library and found nothing that clearly needs changing.`);
    else lines.push(made
      ? `${who} suggested folders for ${plural(made, "Pagemark")}.` + (librarianReady() ? " They're waiting in Review suggestions." : "")
      : `${who} didn't find any Pagemarks that needed a folder.`);
    const more = unsuggestedCount();
    if (more) lines.push(`${plural(more, "Unfiled Pagemark")} ${more === 1 ? "has" : "have"} no suggestion yet.`);
  } else if (status === "error") {
    lines.push("Pagemarks couldn't finish your suggestions this time, so that one didn't count. Please try again later.");
  }
  if (!busy) {
    lines.push(askLeftText(left));
  }
  const canAsk = !busy && left > 0 && (unsuggestedCount() > 0 || pagemarks.some((b) => b.folder));
  return { lines, canAsk, label: "Ask for suggestions" };
}

const librarianReady = () => pagemarks.filter((b) => !b.folder && b.suggestedFolder && b.suggestedBy === "librarian").length;

// Organize mode only: its own button under Tidy up (the sidebar is otherwise just places)
function renderSideLibrarian(st) {
  const btn = $("#btn-side-librarian");
  const busy = librarian && (librarian.status === "waiting" || librarian.status === "working");
  // While busy the button stays clickable: it shows how the Librarian is getting on
  btn.classList.toggle("working", !!busy);
  btn.title = busy ? "View progress" : "";
  const note = $("#side-lib-left");
  note.hidden = true;
  if (busy) { btn.textContent = "Preparing suggestions…"; btn.disabled = false; btn.hidden = false; return; }
  btn.disabled = false;
  // Always here in Organize while you have visits, with how many are left beneath it
  const left = librarian ? librarian.left || 0 : 0;
  if (left > 0) {
    btn.textContent = "Ask for suggestions";
    btn.hidden = false;
    note.textContent = askLeftText(left).replace(/\.$/, "");
    note.hidden = false;
    return;
  }
  btn.hidden = true;
}

// A one-time welcome on Home after the owner gives someone Librarian visits
const libWelcomeKey = () => "pm-lib-welcome-" + (user?.uid || "");

// "Welcome to Pagemarks": shown once, the first time someone signs in on this browser, on the page
// they land on: Home, or All Pagemarks for someone new who hasn't starred anything yet.
const landingView = () => view.type === "home" || view.type === "all";
// It points to the Getting started guide (/guide/), which is also linked at the top of Settings.
const guideKey = () => "pm-guide-welcome-" + (user?.uid || "");
const guideDismissed = () => { try { return !!localStorage.getItem(guideKey()); } catch { return true; } };
function renderGuideWelcome() {
  $("#guide-welcome").hidden = !(landingView() && !$("#search").value.trim() && user && !guideDismissed());
}
function dismissGuideWelcome() {
  try { localStorage.setItem(guideKey(), "done"); } catch { /* ignore */ }
  $("#guide-welcome").hidden = true;
}
$("#guide-welcome-read").addEventListener("click", dismissGuideWelcome);
$("#guide-welcome-no").addEventListener("click", () => {
  dismissGuideWelcome();
  toast("You'll always find the guide at the top of Settings.");
});
function libWelcomeDismissed() { try { return localStorage.getItem(libWelcomeKey()) === "done"; } catch { return false; } }
function renderLibWelcome(st) {
  const onHome = landingView();
  const fresh = librarian && (librarian.left || 0) > 0 && librarian.made === undefined && !(librarian.status && librarian.status !== "idle");
  const show = !!(onHome && fresh && !libWelcomeDismissed());
  $("#lib-welcome").hidden = !show;
  if (!show) return;
  const left = librarian.left || 0;
  $("#lib-welcome-text").textContent =
    `You can ask for suggestions ${left === 1 ? "once" : left + " times"}: where your Unfiled Pagemarks belong, and which folders to merge, split or rename. They're made automatically with the help of AI, and you decide what to keep.`;
  $("#lib-welcome-ask").hidden = !(st && st.canAsk);
  $("#lib-welcome-later").textContent = st && st.canAsk ? "Not now" : "Got it";
}
function dismissLibWelcome() {
  try { localStorage.setItem(libWelcomeKey(), "done"); } catch { /* ignore */ }
  $("#lib-welcome").hidden = true;
}
$("#lib-welcome-ask").addEventListener("click", () => { dismissLibWelcome(); askLibrarian(); });
$("#lib-welcome-later").addEventListener("click", () => { dismissLibWelcome(); toast("You'll find Ask for suggestions in Organize and in Settings."); });

function renderLibrarian() {
  const st = librarianState();
  renderSideLibrarian(st);
  renderLibWelcome(st);
  $("#librarian-section").hidden = !st;
  if (!st) return;
  // How many visits are left is set in bold, so it stands out from the news above it
  $("#lib-status").replaceChildren(...st.lines.map((t) => el("span", { class: "lib-line" + (/^You can ask|^You've asked/.test(t) ? " lib-left" : ""), text: t })));
  $("#btn-ask-librarian").hidden = !st.canAsk;
  $("#btn-ask-librarian").textContent = st.label;
  $("#btn-open-libreview").hidden = !reviewOpen();
}

// While the Librarian works: when you asked, what stage it's at, and what to expect
function showLibrarianProgress() {
  const library = librarian.mode === "library";
  const asked = librarian.requestedAt && librarian.requestedAt.toDate ? librarian.requestedAt.toDate() : null;
  const at = asked ? asked.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "";
  const today = asked && asked.toDateString() === new Date().toDateString();
  const when = asked ? (today ? `today at ${at}` : `${fmtDate(asked)} at ${at}`) : "";
  const stage = librarian.status === "working"
    ? "Work on them has started."
    : "Your request is in line and usually starts within the hour.";
  ask({
    title: "Preparing your suggestions",
    text: `You asked for suggestions for ${library ? "your whole library" : "your Unfiled Pagemarks"}${when ? " " + when : ""}. ${stage}\n\n` +
      "They're usually ready within an hour, often sooner. When they're done, you'll see a message, and they'll be waiting in Review suggestions, in Organize.\n\n" +
      "You can keep using Pagemarks or close it in the meantime; nothing you do will interrupt it." +
      (library ? " If you move a Pagemark yourself, the suggestions will point that out." : ""),
    ok: "OK",
    cancel: null
  });
}

// Asking: first choose the job, then confirm (each uses one visit)
async function askLibrarian() {
  if (!librarian) return;
  if (librarian.status === "waiting" || librarian.status === "working") { showLibrarianProgress(); return; }
  if (!(librarian.left > 0)) return;
  const n = unsuggestedCount();
  const dlg = $("#dlg-libchoice");
  $("#libc-unfiled").disabled = !n;
  $("#libc-unfiled-text").textContent = n
    ? (n === 1 ? "A suggested folder for the one Pagemark that isn't in a folder yet."
      : n > 2000 ? `A suggested folder for 2,000 of your ${n.toLocaleString()} Unfiled Pagemarks (the rest next time).`
      : `A suggested folder for each of your ${n.toLocaleString()} Unfiled Pagemarks.`) + " Your folders are left as they are."
    : "Nothing to do: every Unfiled Pagemark already has a suggestion, or there are none.";
  $("#libc-library").disabled = !pagemarks.some((b) => b.folder);
  $("#libc-note").textContent = librarian.left === 1 ? "You can ask one more time." : `Either one counts as one of your ${librarian.left}.`;
  const choice = await new Promise((resolve) => {
    dlg.returnValue = "cancel";
    dlg.addEventListener("close", () => resolve(dlg.returnValue), { once: true });
    dlg.showModal();
    (n ? $("#libc-unfiled") : $("#libc-library")).focus();
  });
  if (choice === "unfiled") return askUnfiled(n);
  if (choice === "library") return askLibraryReview();
}

// v199: "This uses 1 of your 3." / the last one
const askUsesText = () => librarian.left === 1 ? "This is the last time you can ask for now.\n\n" : `This uses 1 of your ${librarian.left}.\n\n`;
async function askLibraryReview() {
  const total = pagemarks.length;
  const folderCount = allFolderPaths().length;
  const replacing = reviewOpen() && lrLeft().length;
  const ok = await ask({
    title: "Ask for suggestions for your whole library?",
    text: `Pagemarks will look over your whole library (${plural(total, "Pagemark")} in ${plural(folderCount, "folder")}) and suggest folders to merge, split or rename, Pagemarks that seem to be in the wrong folder, and folders for your Unfiled ones (up to 300). Pagemarks you've moved, and folders you've created, renamed or moved, in the last 7 days are left alone. ` +
      askUsesText() +
      "Titles, web addresses and folder names are sent to an AI service, which doesn't use them to train its AI. The suggestions are usually ready within an hour, often sooner. Nothing changes until you accept it, and you can undo what you've accepted." +
      (replacing ? "\n\nThis replaces the whole-library suggestions you haven't finished." : ""),
    ok: "Ask for suggestions"
  });
  if (!ok) return;
  try {
    await updateDoc(doc(db, "librarian", (user.email || "").toLowerCase()), {
      left: librarian.left - 1, status: "waiting", uid: user.uid, requestedAt: serverTimestamp(), mode: "library"
    });
    await ask({
      title: "Suggestions are on the way",
      text: "Pagemarks is looking over your whole library. Usually within an hour, often sooner, the suggestions will be waiting in Review suggestions, in Organize.\n\n" +
        "You can keep using Pagemarks or close it in the meantime; nothing you do will interrupt it.\n\n" +
        "One thing to know: Pagemarks looks at your library as it is right now, at the moment you asked. It won't see changes you make in the meantime. " +
        "So if you move a Pagemark yourself, it might still suggest moving it somewhere else.\n\n" +
        "Don't worry about keeping track: the suggestions will point out anything you've changed since, with a note such as \u201cYou've moved this since you asked.\u201d Keep your own choice by clicking Skip.",
      ok: "OK",
      cancel: null
    });
  } catch (err) {
    console.error(err);
    toast("Couldn't send your request. Please try again.");
  }
}

async function askUnfiled(n) {
  if (!n) return;
  const take = Math.min(n, LIBRARIAN_MAX);
  const ok = await ask({
    title: "Ask for suggestions for your Unfiled Pagemarks?",
    text: (n > LIBRARIAN_MAX
        ? `Pagemarks will look at the first ${LIBRARIAN_MAX.toLocaleString()} of your ${n.toLocaleString()} Unfiled Pagemarks and suggest a folder for each. The rest can be done next time. `
        : n === 1
          ? "Pagemarks will look at your Unfiled Pagemark and suggest a folder for it. "
          : `Pagemarks will look at your ${n} Unfiled Pagemarks and suggest a folder for each. `) +
      askUsesText() +
      (n === 1 ? "Its title and web address are" : "Their titles and web addresses are") +
      " sent to an AI service, which doesn't use them to train its AI. Suggestions are usually ready within an hour, often sooner, and nothing is filed until you accept it.",
    ok: "Ask for suggestions"
  });
  if (!ok) return;
  try {
    await updateDoc(doc(db, "librarian", (user.email || "").toLowerCase()), {
      left: librarian.left - 1, status: "waiting", uid: user.uid, requestedAt: serverTimestamp()
    });
    await ask({
      title: "Suggestions are on the way",
      text: (take === 1 ? "Pagemarks is looking at your Unfiled Pagemark." : `Pagemarks is looking through your ${take} Unfiled Pagemarks.`) +
        " Usually within an hour, often sooner, the suggestions will be waiting in Review suggestions, in Organize.\n\n" +
        "You can keep using Pagemarks or close it in the meantime. Nothing is filed until you accept it.",
      ok: "OK",
      cancel: null
    });
  } catch (err) {
    console.error(err);
    toast("Couldn't send your request. Please try again.");
  }
}
$("#btn-ask-librarian").addEventListener("click", askLibrarian);
$("#btn-side-librarian").addEventListener("click", askLibrarian);

// Owner: everyone's visits, shown in the Invite list
function startLibraryAll() {
  if (unsubLibraryAll) unsubLibraryAll();
  unsubLibraryAll = onSnapshot(collection(db, "librarian"), (snap) => {
    libraryAll = new Map(snap.docs.map((d) => [d.id, d.data()]));
    renderInvites();
  }, () => { libraryAll = new Map(); });
}
function librarianNote(email) {
  const d = libraryAll.get((email || "").toLowerCase());
  if (!d) return null;
  const busy = d.status === "waiting" || d.status === "working";
  return el("span", { class: "refusal-note", text: busy ? " · Suggestions: being prepared" : ` · Suggestions: can ask ${(d.left || 0) === 1 ? "1 more time" : (d.left || 0) + " more times"}` });
}
function giveAsksButton(email) {
  return el("button", {
    class: "btn small", text: "Give 3 more", title: "Lets them ask for suggestions 3 more times",
    onclick: async () => {
      try {
        await setDoc(doc(db, "librarian", email.toLowerCase()), { left: increment(3) }, { merge: true });
        toast(`${email} can now ask for suggestions 3 more times`);
      } catch (err) { console.error(err); toast("Couldn't give more. Check the Firestore rules."); }
    }
  });
}

// Invite list (admin only)
let inviteEmails = [];
let refusalCounts = new Map();
let unsubRefusals = null;
function startInvites() {
  startLibraryAll();
  unsubInvites = onSnapshot(collection(db, "allowlist"), (snap) => {
    inviteEmails = snap.docs.map((d) => d.id).sort();
    renderInvites();
  });
  // Owner only: how many saves each account has had refused (counts only, never the content)
  if (unsubRefusals) unsubRefusals();
  unsubRefusals = onSnapshot(collection(db, "refusals"), (snap) => {
    refusalCounts = new Map(snap.docs.map((d) => [(d.data().email || "").toLowerCase(), d.data().count || 0]));
    renderInvites();
  }, () => { refusalCounts = new Map(); });
}
function refusalNote(email) {
  const n = refusalCounts.get((email || "").toLowerCase()) || 0;
  return n ? el("span", { class: "refusal-note", text: ` · ${plural(n, "refused save")}` }) : null;
}
function renderInvites() {
  const ul = $("#invite-list");
  ul.replaceChildren(
    el("li", {}, el("span", {}, user.email + " (you, owner)", refusalNote(user.email), librarianNote(user.email)),
      el("span", { class: "invite-actions" }, giveAsksButton(user.email))),
    ...inviteEmails.map((email) => el("li", {},
      el("span", {}, email, refusalNote(email), librarianNote(email)),
      el("span", { class: "invite-actions" },
        giveAsksButton(email),
        el("button", {
          class: "btn small danger", text: "Remove",
          onclick: async () => {
            if (!(await ask({ title: `Remove ${email}?`, text: "Their saved Pagemarks stay, but they can no longer sign in.", ok: "Remove", danger: true }))) return;
            await deleteDoc(doc(db, "allowlist", email));
            deleteDoc(doc(db, "librarian", email)).catch(() => {});
          }
        }))
    ))
  );
}

$("#form-invite").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("#invite-email").value.trim().toLowerCase();
  if (!email) return;
  try {
    await setDoc(doc(db, "allowlist", email), { addedAt: serverTimestamp(), addedBy: user.email });
    $("#invite-email").value = "";
    toast(`${email} invited`);
  } catch (err) {
    console.error(err);
    toast("Could not add. Check the Firestore rules.");
  }
});

// Organize mode wiring
$("#btn-editmode").addEventListener("click", () => setEditing(!editing));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && editing && !document.querySelector("dialog[open]")) setEditing(false);
});
document.body.classList.toggle("editing", editing);
$("#btn-editmode").textContent = editing ? "✓ Done" : "Organize";
$("#btn-editmode").classList.toggle("primary", editing);

// ---------- Click outside to close ----------
// Only for windows you read (Settings, Tidy up), never ones you type into or that ask a question.
// Both the press and the release must land outside the box, so selecting text and letting go outside doesn't close it.
function closeOnOutsideClick(dlg) {
  const outside = (e) => {
    const r = dlg.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  dlg.addEventListener("pointerdown", (e) => { pressedOutside = e.target === dlg && outside(e); });
  dlg.addEventListener("click", (e) => {
    if (pressedOutside && e.target === dlg && outside(e)) dlg.close();
    pressedOutside = false;
  });
}
closeOnOutsideClick($("#dlg-settings"));
closeOnOutsideClick($("#dlg-tidy"));

// ---------- Version check ----------
// Each release bumps APP_VERSION here, version.json, and the ?v= numbers in index.html.
const APP_VERSION = "228";
$("#app-version").textContent = APP_VERSION;
async function checkForUpdate() {
  try {
    const r = await fetch("version.json?t=" + Date.now(), { cache: "no-store" });
    if (!r.ok) return;
    const { version } = await r.json();
    if (version && String(version) !== APP_VERSION) $("#update-bar").hidden = false;
  } catch { /* offline: ignore */ }
}
$("#btn-reload").addEventListener("click", () => location.reload());
checkForUpdate();
setInterval(checkForUpdate, 15 * 60 * 1000);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkForUpdate(); });

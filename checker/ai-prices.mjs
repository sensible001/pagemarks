// © 2026 The Sensible Studio. All rights reserved. Not licensed for copying, reuse or redistribution.
// Once a week: reads the AI provider's public price list and its list of models, and saves both for
// the owner's Admin page, so new models and price changes show up there without looking them up.
//
// It writes only where Admin has asked for it: users/{uid}/meta/aiModels with watch: true. Admin
// sets that the first time the owner opens it, so no Firestore rule changes are needed.
// Privacy: this repository is public, so the log only prints counts.
import { pathToFileURL } from "node:url";
import { FILE_MODEL, REVIEW_MODEL } from "./ai-config.mjs";
import { recordRun } from "./job-status.mjs";   // v219: a line in Admin's "Automatic jobs" card

export const PRICES_URL = "https://platform.claude.com/docs/en/about-claude/pricing.md";
export const PRICES_PAGE = "https://platform.claude.com/docs/en/about-claude/pricing";

// "Claude Haiku 5.5" → "claude-haiku-5-5", used when the model list can't be read
export const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// Reads the first table under "## Model pricing": one row per model, dollars per million tokens.
export function parsePrices(md) {
  const at = md.search(/^##\s+Model pricing/m);
  if (at < 0) return [];
  let header = null;
  const rows = [];
  for (const line of md.slice(at).split("\n").slice(1)) {
    if (/^##\s/.test(line)) break;
    const t = line.trim();
    if (!t.startsWith("|")) { if (rows.length) break; continue; }
    const cells = t.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
    if (!header) { header = cells.map((c) => c.toLowerCase()); continue; }
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    rows.push(cells);
  }
  if (!header) return [];
  const iIn = header.findIndex((h) => h.includes("input"));
  const iOut = header.findIndex((h) => h.includes("output"));
  if (iIn < 0 || iOut < 0) return [];
  const money = (c) => { const m = String(c || "").match(/\$\s*([\d.,]+)/); return m ? Number(m[1].replace(/,/g, "")) : null; };
  return rows.map((cells) => {
    let raw = cells[0];
    const notes = [...raw.matchAll(/\(\[([^\]]+)\]\([^)]*\)\)/g)].map((m) => m[1].toLowerCase());
    raw = raw.replace(/\(\[[^\]]*\]\([^)]*\)\)/g, "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    const tier = (raw.match(/\(([^)]*)\)\s*$/) || [])[1] || "";
    const name = raw.replace(/\([^)]*\)\s*$/, "").trim();
    return {
      name, tier, input: money(cells[iIn]), output: money(cells[iOut]),
      limited: notes.some((n) => n.includes("limited")),
      retired: notes.some((n) => n.includes("retired")),
    };
  }).filter((r) => r.name && r.input != null && r.output != null);
}

// v198: compares this week's prices with last week's. Returns the price changes found, newest
// first, added to the earlier ones (the last 50 are kept). A model that's new or gone isn't a
// price change; Admin shows those separately.
export function priceChanges(before, after, today, earlier = []) {
  const key = (r) => `${r.name}|${r.tier || ""}`;
  const old = new Map((before || []).map((r) => [key(r), r]));
  const found = [];
  for (const r of after) {
    const o = old.get(key(r));
    if (!o || (o.input === r.input && o.output === r.output)) continue;
    found.push({ name: r.name, tier: r.tier || "", id: r.id || "", date: today,
                 fromIn: o.input, fromOut: o.output, toIn: r.input, toOut: r.output });
  }
  return [...found, ...earlier].slice(0, 50);
}

async function listModels(key) {
  const out = [];
  let after = "";
  for (let page = 0; page < 10; page++) {
    const res = await fetch(`https://api.anthropic.com/v1/models?limit=1000${after ? "&after_id=" + encodeURIComponent(after) : ""}`,
      { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } });
    if (!res.ok) throw new Error("model list HTTP " + res.status);
    const j = await res.json();
    out.push(...(j.data || []));
    if (!j.has_more || !j.last_id) break;
    after = j.last_id;
  }
  return out;
}

async function main() {
  const { initializeApp, cert } = await import("firebase-admin/app");
  const { getFirestore, FieldValue } = await import("firebase-admin/firestore");
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  const key = process.env.ANTHROPIC_API_KEY;
  if (!raw) { console.error("Missing FIREBASE_SERVICE_ACCOUNT secret."); process.exit(1); }
  initializeApp({ credential: cert(JSON.parse(raw)) });
  const db = getFirestore();

  // Who wants it: only Admin sets watch, so normally just the owner
  const refs = (await db.collection("users").listDocuments()).map((u) => db.doc(`users/${u.id}/meta/aiModels`));
  const docs = refs.length ? (await db.getAll(...refs)).filter((d) => d.exists && d.data().watch === true) : [];
  if (!docs.length) { console.log("No one has asked for AI prices yet (open Admin once)."); return; }

  let prices = [];
  try {
    const res = await fetch(PRICES_URL, { headers: { accept: "text/markdown, text/plain" } });
    if (res.ok) prices = parsePrices(await res.text());
  } catch { /* noted below */ }

  let models = [];
  if (key) { try { models = await listModels(key); } catch { /* noted below */ } }
  const byName = new Map(models.map((m) => [String(m.display_name || "").toLowerCase(), m]));

  const today = new Date().toISOString().slice(0, 10);
  for (const d of docs) {
    const prev = d.data();
    const firstSeen = { ...(prev.firstSeen || {}) };
    const rows = prices.map((p) => {
      const m = byName.get(p.name.toLowerCase());
      if (!firstSeen[p.name]) firstSeen[p.name] = today;
      return { ...p, id: m ? m.id : slug(p.name), released: m && m.created_at ? String(m.created_at).slice(0, 10) : "" };
    });
    const update = {
      checkedAt: FieldValue.serverTimestamp(),
      current: { file: FILE_MODEL, review: REVIEW_MODEL },
      pricesOk: rows.length > 0,
      modelsOk: models.length > 0,
      source: PRICES_PAGE,
      firstSeen,
      baseline: prev.baseline || today,   // models already listed on the first check aren't "new"
      changesSince: prev.changesSince || today,   // v198: when price changes started being noted
    };
    if (rows.length) {
      update.prices = rows; update.pricesAt = FieldValue.serverTimestamp();   // keep the last good list otherwise
      if (Array.isArray(prev.prices) && prev.prices.length)
        update.priceChanges = priceChanges(prev.prices, rows, today, prev.priceChanges || []);
    }
    await d.ref.set(update, { merge: true });
  }
  console.log(`AI prices: ${prices.length} price rows, ${models.length} models, saved for ${docs.length} ${docs.length === 1 ? "person" : "people"}.`);
  await recordRun(db, "aiPrices", `Read ${prices.length} prices and ${models.length} models.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error("AI price check failed:", err.message); process.exit(1); });
}

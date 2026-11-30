// Signed, hash-chained acquisition history for a character.
//
// A region records the quest, skill and XP grants it made while the character
// lived there. The chain is carried with a federation claim, so the receiving
// region can check that the claimed quests and skills appear in the history
// rather than trusting a bare progression snapshot. A character that predates
// this ledger gets one `base` entry at its first transfer; that entry records
// the pre-ledger XP and is explicitly a migration, not acquisition proof.

import { createHash } from "node:crypto";

const MAX_HISTORY = 4096;
const KINDS = new Set(["base", "xp", "quest", "skill"]);
const hash = (entry) => createHash("sha256").update(JSON.stringify({
  seq: entry.seq,
  prev: entry.prev,
  kind: entry.kind,
  id: entry.id,
  amount: entry.amount,
  at: entry.at,
})).digest("hex");

export function appendHistory(identity, { kind, id = null, amount = 0 }, tick = 0) {
  if (!identity || !KINDS.has(kind)) return null;
  identity.history ??= [];
  if (identity.history.length >= MAX_HISTORY) return null;
  const entry = {
    seq: identity.history.length,
    prev: identity.history.at(-1)?.hash ?? "genesis",
    kind,
    id,
    amount,
    at: tick,
  };
  entry.hash = hash(entry);
  identity.history.push(entry);
  return entry;
}

export function ensureHistory(identity, tick = 0, character = identity) {
  if (!identity) return [];
  identity.history ??= [];
  if (!identity.history.length || !historyCovers(identity.history, character)) {
    appendHistory(identity, { kind: "base", id: "migration", amount: identity.xp ?? 0 }, tick);
  }
  return identity.history;
}

export function verifyHistory(history) {
  if (!Array.isArray(history) || history.length > MAX_HISTORY) return false;
  let previous = "genesis";
  for (let index = 0; index < history.length; index += 1) {
    const entry = history[index];
    if (!entry || entry.seq !== index || entry.prev !== previous || !KINDS.has(entry.kind)) return false;
    if (!Number.isSafeInteger(entry.amount) || entry.amount < 0) return false;
    if ((entry.kind === "quest" || entry.kind === "skill") && (typeof entry.id !== "string" || !entry.id)) return false;
    if (hash(entry) !== entry.hash) return false;
    previous = entry.hash;
  }
  return true;
}

/** Does the ledger cover every completed quest and known skill? A base entry
 * is a migration and deliberately skips the pre-ledger check. */
export function historyCovers(history, character) {
  if (!verifyHistory(history)) return false;
  if (history.some((entry) => entry.kind === "base")) return true;
  const quests = new Set(history.filter((entry) => entry.kind === "quest").map((entry) => entry.id));
  const skills = new Set(history.filter((entry) => entry.kind === "skill").map((entry) => entry.id));
  const items = new Set(history.filter((entry) => entry.kind === "item").map((entry) => entry.id));
  const completed = character?.quests?.completed ?? [];
  const spellbook = character?.spellbook ?? [];
  const carried = (character?.items ?? []).map((item) => item.originId ?? item.id);
  return completed.every((id) => quests.has(id)) && spellbook.every((id) => skills.has(id)) && carried.every((id) => items.has(id));
}

export function historyHead(history) {
  return Array.isArray(history) && history.length ? history.at(-1).hash : null;
}

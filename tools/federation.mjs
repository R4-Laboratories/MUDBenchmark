#!/usr/bin/env node
// Operator view for federated regions and unresolved transfers.
//
//   node tools/federation.mjs --status
//   node tools/federation.mjs --receipts
//   node tools/federation.mjs --clear <prism> --confirm
//
// --clear is deliberately offline: it removes an outgoing marker that can no
// longer complete (expired grant or an unrecoverable peer) and returns the
// federation-held items to the start room so the player can play locally again.
// The state file is written atomically with the normal rotating backup.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { saveStateFile } from "../runtime/state.mjs";

const args = new Map(process.argv.slice(2).map((arg) => {
  const [key, value = "1"] = arg.replace(/^--/, "").split("=");
  return [key, value];
}));
const stateFile = args.get("state") ?? join(homedir(), ".mudbench", "state", "world.json");
const receiptsFile = args.get("receipts") ?? `${stateFile}.receipts.jsonl`;

export function readFederationState(file) {
  const state = JSON.parse(readFileSync(file, "utf8"));
  if (state?.schema !== "mudbenchmark/world/1" || !state.accounts || !Array.isArray(state.objects)) {
    throw new Error("not a MUDBench world state");
  }
  return state;
}

export function pendingTransfers(state) {
  return Object.entries(state.accounts ?? {})
    .filter(([, account]) => account?.federation)
    .map(([prism, account]) => ({
      prism,
      status: account.federation.status,
      to: account.federation.to ?? null,
      transferId: account.federation.transferId ?? null,
      character: account.federation.character?.name ?? null,
      items: (account.federation.character?.items ?? []).map((item) => item.name),
    }))
    .sort((a, b) => a.prism.localeCompare(b.prism));
}

export function readReceipts(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => {
    const entry = JSON.parse(line);
    if (typeof entry?.transferId !== "string" || typeof entry.hash !== "string") {
      throw new Error("invalid federation receipt");
    }
    return entry;
  });
}

export function clearPendingTransfer(state, prism) {
  const account = state.accounts?.[prism];
  if (!account?.federation || account.federation.status !== "outgoing") {
    throw new Error("that account has no outgoing transfer");
  }
  const marker = account.federation;
  const restored = [];
  for (const item of marker.character?.items ?? []) {
    const origin = item.originId ?? item.id;
    const object = state.objects.find((entry) => entry.id === origin)
      ?? state.objects.find((entry) => entry.federationOriginId === origin && entry.federationHeld);
    if (!object) continue;
    object.holder = null;
    object.room = state.start ?? 1;
    object.inside = null;
    object.heldRoom = null;
    object.worn = false;
    object.federationHeld = false;
    delete object.federationOriginId;
    restored.push(object.name);
  }
  delete account.federation;
  return { restored, transferId: marker.transferId ?? null, to: marker.to ?? null };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (!isMain) {
  // imported by a test or another tool
} else if (args.has("status")) {
  const state = readFederationState(stateFile);
  const pending = pendingTransfers(state);
  console.log(JSON.stringify({
    region: process.env.MUD_REGION_ID ?? null,
    accounts: Object.keys(state.accounts ?? {}).length,
    pending,
    receipts: existsSync(receiptsFile) ? readReceipts(receiptsFile).length : 0,
    receiptsFile,
  }, null, 2));
} else if (args.has("receipts")) {
  const receipts = readReceipts(receiptsFile);
  console.log(JSON.stringify({ file: receiptsFile, count: receipts.length, last: receipts.slice(-10) }, null, 2));
} else if (args.has("clear")) {
  const prism = args.get("clear");
  if (!args.has("confirm")) {
    console.error("refusing to clear a pending transfer without --confirm");
    process.exitCode = 1;
  } else {
    const state = readFederationState(stateFile);
    const result = clearPendingTransfer(state, prism);
    saveStateFile(stateFile, state);
    console.log(JSON.stringify({ cleared: prism, ...result, stateFile }, null, 2));
  }
} else {
  console.error("usage: node tools/federation.mjs --status | --receipts | --clear <prism> --confirm [--state FILE]");
  process.exitCode = 1;
}

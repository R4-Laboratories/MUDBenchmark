import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendFederationReceipt, loadFederationReceipts } from "./federation.mjs";

test("federation receipts are append-only, reloadable and fail loud when corrupt", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mud-receipts-"));
  const file = join(directory, "receipts.jsonl");
  t.after(() => rm(directory, { recursive: true, force: true }));

  assert.equal(loadFederationReceipts(file).size, 0);
  appendFederationReceipt(file, { transferId: "11111111-1111-1111-1111-111111111111", hash: "a".repeat(64), from: "west", at: 1 });
  appendFederationReceipt(file, { transferId: "22222222-2222-2222-2222-222222222222", hash: "b".repeat(64), from: "east", at: 2 });
  const receipts = loadFederationReceipts(file);
  assert.equal(receipts.size, 2);
  assert.equal(receipts.get("11111111-1111-1111-1111-111111111111").from, "west");
  assert.equal(receipts.get("22222222-2222-2222-2222-222222222222").hash, "b".repeat(64));
  assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 2);

  await writeFile(file, "{\"transferId\":\"not-a-uuid\"}\n");
  assert.throws(() => loadFederationReceipts(file), /invalid entry/);
  await writeFile(file, "{");
  assert.throws(() => loadFederationReceipts(file), /unreadable/);
});

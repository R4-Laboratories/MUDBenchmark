import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { clearPendingTransfer, pendingTransfers, readReceipts } from "../tools/federation.mjs";

const fixture = () => ({
  schema: "mudbenchmark/world/1",
  start: 1,
  accounts: {
    "prism:alice": {
      kind: "prism",
      federation: {
        status: "outgoing",
        to: "east",
        transferId: "11111111-1111-1111-1111-111111111111",
        character: { name: "alice", items: [{ id: "cloak", originId: "cloak", name: "a grey cloak" }] },
      },
    },
  },
  objects: [{ id: "cloak", name: "a grey cloak", room: null, holder: null, federationHeld: true }],
});

test("the federation operator lists and clears an unresolved outgoing transfer", () => {
  const state = fixture();
  const pending = pendingTransfers(state);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, "outgoing");
  assert.deepEqual(pending[0].items, ["a grey cloak"]);

  const result = clearPendingTransfer(state, "prism:alice");
  assert.deepEqual(result.restored, ["a grey cloak"]);
  assert.equal(state.accounts["prism:alice"].federation, undefined);
  assert.equal(state.objects[0].room, 1);
  assert.equal(state.objects[0].federationHeld, false);
  assert.throws(() => clearPendingTransfer(state, "prism:alice"), /no outgoing/);
});

test("receipt files are parsed and invalid lines refuse", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mud-federation-operator-"));
  const file = join(directory, "receipts.jsonl");
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(file, `${JSON.stringify({ transferId: "11111111-1111-1111-1111-111111111111", hash: "a".repeat(64), from: "west" })}\n`);
  assert.equal(readReceipts(file).length, 1);
  await writeFile(file, "{\"transferId\":\"bad\"}\n");
  assert.throws(() => readReceipts(file), /invalid/);
});

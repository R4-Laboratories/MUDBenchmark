import assert from "node:assert/strict";
import test from "node:test";
import { appendHistory, ensureHistory, historyCovers, historyHead, verifyHistory } from "./history.mjs";

const identity = (overrides = {}) => ({
  xp: 0,
  quests: { active: [], completed: [] },
  spellbook: [],
  ...overrides,
});

test("acquisition history is a hash chain that covers quests and skills", () => {
  const character = identity();
  appendHistory(character, { kind: "xp", amount: 50 }, 10);
  appendHistory(character, { kind: "quest", id: "first-steps" }, 11);
  appendHistory(character, { kind: "skill", id: "spark" }, 12);
  character.quests.completed = ["first-steps"];
  character.spellbook = ["spark"];
  character.xp = 50;

  assert.equal(verifyHistory(character.history), true);
  assert.equal(historyCovers(character.history, character), true);
  assert.equal(historyHead(character.history), character.history[2].hash);

  character.history[1].amount = 999;
  assert.equal(verifyHistory(character.history), false);

  const missing = identity({ quests: { active: [], completed: ["first-steps"] } });
  appendHistory(missing, { kind: "xp", amount: 50 }, 10);
  assert.equal(verifyHistory(missing.history), true);
  assert.equal(historyCovers(missing.history, missing), false);
});

test("a pre-ledger character gets one explicit base migration", () => {
  const character = identity({ xp: 123, spellbook: ["spark"], quests: { active: [], completed: ["word"] } });
  const history = ensureHistory(character, 5);
  assert.equal(history.length, 1);
  assert.equal(history[0].kind, "base");
  assert.equal(history[0].amount, 123);
  assert.equal(verifyHistory(history), true);
  assert.equal(historyCovers(history, character), true);
  assert.equal(ensureHistory(character, 6).length, 1);
});

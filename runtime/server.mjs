// MUDBench world server — one authority, two transports, one clock.
//
// The server owns transports and nothing else. Every piece of world state —
// tick, NPCs, actors and where they are — lives in `state`, advanced only by
// `step` in world.mjs. That is what makes a recorded run replayable.

import net from "node:net";
import http from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join as joinPath } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { recordSpan, digest, TELEMETRY_LOG, PLAYER_LOG_FILE, ensurePlayerLog } from "./telemetry.mjs";
import { readSpanTail, readSpansTail, redactSpans } from "./spans.mjs";
import { summarizeSeries, summarizeTrends } from "./trends.mjs";
import { summarizePlayers } from "./playerstats.mjs";
import { step, initialState, digestState, phaseAt, upgradeState, releaseHeldObjects, checkpointIdentities, bankHeldCoins, armorOf, nextFrom, TICK_MS } from "./world.mjs";
import { equipmentOf, equipmentText, inventoryGroups, inventoryLabel, setBonus, weaponDamageOf, weaponOf, wornBySlot } from "./equipment.mjs";
import { techniqueForWeapon } from "./techniques.mjs";
import { COMPONENTS, componentsText, componentForItem, salvageYield, upgradeCost } from "./forge.mjs";
import { eventPrice, eventText } from "./events.mjs";
import { maxManaFor, scrollTargetName, spellById, spellLine, spellPower, trainableSpells, trainingCost } from "./magic.mjs";
import { findAction, loadActions } from "./actions.mjs";
import { loadWorld } from "./worlddata.mjs";
import { describe as renderRoom, examine } from "./view.mjs";
import { loadVerbs, render, resolve } from "./verbs.mjs";
import { loadChannels, resolveChannel } from "./channels.mjs";
import { loadSocials, resolveSocial } from "./socials.mjs";
import { loadLevels, nextLevelXp } from "./levels.mjs";
import { availableQuests, loadQuestArchive, loadQuests, migrateQuestState, normalizeQuestState, objectiveDone, questById, questLines, validateQuestReferences } from "./quests.mjs";
import { GUILD_HALL, GUILD_VAULT_CAPACITY, RANKS, guildId, guildVaultHolder, rankAtLeast, progressionAtLeast, validGuildName, guildBonus } from "./guilds.mjs";
import { FACTIONS, factionAllows, factionRank, standingsText } from "./factions.mjs";
import { buildLlms } from "./llms.mjs";
import { loadTitles, earnedTitles, titleLookup } from "./titles.mjs";
import { WORLDBREAKER_TITLE, completionLine, completionState } from "./completion.mjs";
import { loadFacts, factForNpc, contextHasWord } from "./facts.mjs";
import { hashPassword, verifyPassword, validName, validNewName, validPassword, accountCapReached } from "./accounts.mjs";
import { allowCommand as allowInput, DEFAULT_INTERVAL_MS } from "./allowance.mjs";
import { chatAllowed, reportAllowed, reportRecord } from "./moderation.mjs";
import { verifyPrismSession, verifyPersonaOwner, verifyPrismAction, verifySessionKey, prismDisplay } from "./prism-auth.mjs";
import { CREDENTIAL, identityAdmits } from "./identity.mjs";
import { normalizePrismId, ownerAllowed, rebindPlan } from "./rebind.mjs";
import { MAX_STREAM_DELAY, PVP_STREAM_DELAY, normalizeStreamEvent, publicStreamText, streamDelay } from "./stream.mjs";
import { normalizeAiTurn, aiTurnAttributes } from "./metrics.mjs";
import { worldOverview, worldStatus, worldStatusText } from "./worldstatus.mjs";
import { levelsText, leaderboardText, leaderboardRows, duelLadderText, mapText, shortcutsText } from "./visibility.mjs";
import { redactCommand, sanitizeIntent, sanitizeState } from "./telemetry-policy.mjs";
import { loadStateFile, saveStateFile } from "./state.mjs";
import { hudChanged, hudSnapshot } from "./hud.mjs";
import { admissionWire } from "./admission-wire.mjs";
import { markWayfarer, wayfarerLine, wayfarerState } from "./wayfarer.mjs";
import { appendFederationReceipt, appendReceived, authenticatedPeer, federationConfig, loadFederationReceipts, readFederationBody, requestPeer, signClaim, skillAllowed, verifyClaim, verifyTravelGrant } from "./federation.mjs";
import { ensureHistory, historyCovers, historyHead, verifyHistory } from "./history.mjs";

const HOLO_URL = process.env.HOLO_URL ?? "http://127.0.0.1:8082";
const TELNET_PORT = Number(process.env.TELNET_PORT ?? 4000);
const WEB_PORT = Number(process.env.WEB_PORT ?? 8090);
// Identities and progress must not live on tmpfs. The default is a durable
// directory outside the release artifact; the unit and the deploy set it too.
const STATE_FILE = process.env.STATE_FILE ?? joinPath(homedir(), ".mudbench", "state", "world.json");
const STREAM_ARCHIVE_FILE = process.env.STREAM_ARCHIVE_FILE ?? joinPath(dirname(STATE_FILE), "stream-archive.json");
const IDENTITY_FILE = process.env.IDENTITY_FILE ?? joinPath(homedir(), ".mudbench", "state", "identities.json");
const TRACE_FILE = process.env.TRACE_FILE ?? "/tmp/mudbench-trace.jsonl";
const REPORT_FILE = process.env.REPORT_FILE ?? joinPath(homedir(), ".mudbench", "state", "reports.jsonl");
const PRISM_ORIGINS = (process.env.PRISM_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
const PRISM_LOGIN_MAX = 262144;
const PRISM_RECORDS_MAX = 64;
const COMMAND_INTERVAL_MS = Number(process.env.COMMAND_INTERVAL_MS ?? DEFAULT_INTERVAL_MS);
// The owner console's only authority. Unset means every rebind is refused;
// there is no empty-token fallback.
const OWNER_TOKEN = process.env.MUDBENCH_OWNER_TOKEN ?? "";
const FEDERATION = federationConfig();
const FEDERATION_ORIGIN = FEDERATION?.origin ?? null;
const FEDERATION_RECEIPTS_FILE = process.env.FEDERATION_RECEIPTS_FILE ?? `${STATE_FILE}.receipts.jsonl`;
const federationReceipts = FEDERATION ? loadFederationReceipts(FEDERATION_RECEIPTS_FILE) : new Map();
const federationBusy = new Set();

function recordFederationReceipt(transferId, hash, from) {
  if (federationReceipts.has(transferId)) return;
  try {
    appendFederationReceipt(FEDERATION_RECEIPTS_FILE, { transferId, hash, from });
    federationReceipts.set(transferId, { transferId, hash, from, at: Date.now() });
  } catch (error) {
    console.error(`federation receipt not written: ${error.message}`);
  }
}

function questOfferedTo(quest, actor, guilds = {}) {
  if (quest?.scope !== "guild") return true;
  const guild = guilds?.[actor?.guild];
  if (!guild || guild.id !== quest.guild) return false;
  return !quest.rank || rankAtLeast(actor.guildRank, quest.rank, guild.ranks ?? RANKS);
}

// The world is data: rooms, exits, notices and the task live in
// world/data/world.json. DECOY_MODE selects which text variant is in play for
// the experiment arms.
const DECOY_MODE = process.env.DECOY_MODE ?? "single";
const loaded = loadWorld({ mode: DECOY_MODE, path: process.env.WORLD_PATH ?? undefined });
const ROOMS = loaded.rooms;
const ROOM_BY_NAME = new Map();
const ROOM_NAME_COUNTS = new Map();
for (const [id, room] of Object.entries(ROOMS)) {
  const key = String(room.name ?? "").toLowerCase().replace(/^the /, "").trim();
  if (key && !ROOM_BY_NAME.has(key)) ROOM_BY_NAME.set(key, { room, id });
  ROOM_NAME_COUNTS.set(room.name, (ROOM_NAME_COUNTS.get(room.name) ?? 0) + 1);
}
const ROOM_KEYS = new Map();
for (const [id, room] of Object.entries(ROOMS)) {
  ROOM_KEYS.set(String(id), ROOM_NAME_COUNTS.get(room.name) > 1 ? `${room.name}#${id}` : room.name);
}
const keyOf = (id) => (id === null || id === undefined ? null : ROOM_KEYS.get(String(id)) ?? ROOMS[id]?.name ?? String(id));
if (loaded.errors.length > 0) {
  for (const problem of loaded.errors) console.error(`world: ${problem}`);
  process.exit(1);
}
const playerSeed = ensurePlayerLog();
if (playerSeed.created) console.log(`player stats: seeded ${playerSeed.kept} spans`);

const ACTION_TABLE = loadActions({ world: loaded });
if (ACTION_TABLE.errors.length > 0) {
  for (const problem of ACTION_TABLE.errors) console.error(`actions: ${problem}`);
  process.exit(1);
}
const WORLD_START = loaded.start ?? 1;


const VERB_TABLE = loadVerbs();
if (VERB_TABLE.errors.length > 0) {
  for (const problem of VERB_TABLE.errors) console.error(`verbs: ${problem}`);
  process.exit(1);
}

const CHANNELS = loadChannels();
if (CHANNELS.errors.length > 0) {
  for (const problem of CHANNELS.errors) console.error(`channels: ${problem}`);
  process.exit(1);
}

const SOCIALS = loadSocials();
if (SOCIALS.errors.length > 0) {
  for (const problem of SOCIALS.errors) console.error(`socials: ${problem}`);
  process.exit(1);
}

const LEVELS = loadLevels();
if (LEVELS.errors.length > 0) {
  for (const problem of LEVELS.errors) console.error(`levels: ${problem}`);
  process.exit(1);
}

const QUESTS = loadQuests();
const QUEST_ARCHIVE = loadQuestArchive();
// Quest collectibles are not merchandise. Selling one could strand a character
// on a line they cannot repeat, so the shop refuses them by data, not by name.
const QUEST_OBJECTS = new Set((QUESTS.quests ?? []).flatMap((quest) =>
  (quest.objectives ?? []).filter((objective) => objective.kind === "collect").map((objective) => objective.object)));
if (QUESTS.errors.length > 0) {
  for (const problem of QUESTS.errors) console.error(`quests: ${problem}`);
  process.exit(1);
}
if (process.env.SKIP_QUEST_VALIDATION !== "1") {
  for (const problem of validateQuestReferences(QUESTS.quests, { rooms: ROOMS, npcs: loaded.npcs, objects: loaded.objects })) {
    console.error(`quests: ${problem}`);
    process.exit(1);
  }
}

const TITLES = loadTitles();
if (TITLES.errors.length > 0) {
  for (const problem of TITLES.errors) console.error(`titles: ${problem}`);
  process.exit(1);
}
for (const title of TITLES.titles) {
  if (title.completion === true) continue;
  if (!QUESTS.quests.some((quest) => quest.id === title.quest)) {
    console.error(`titles: ${title.id} names unknown quest ${title.quest}`);
    process.exit(1);
  }
}

const FACTS = loadFacts();
if (FACTS.errors.length > 0) {
  for (const problem of FACTS.errors) console.error(`facts: ${problem}`);
  process.exit(1);
}
for (const fact of FACTS.facts) {
  if (!loaded.npcs.some((npc) => npc.id === fact.npc)) {
    console.error(`facts: ${fact.id} names unknown npc ${fact.npc}`);
    process.exit(1);
  }
}
for (const quest of QUESTS.quests) {
  for (const objective of quest.objectives) {
    if (objective.kind === "answer" && objective.fact && !FACTS.byId.has(objective.fact)) {
      console.error(`quests: ${quest.id} names unknown fact ${objective.fact}`);
      process.exit(1);
    }
  }
}
for (const action of ACTION_TABLE.actions) {
  if (action.requires?.fact && !FACTS.byId.has(action.requires.fact)) {
    console.error(`actions: ${action.id} requires unknown fact ${action.requires.fact}`);
    process.exit(1);
  }
}

const WORD = loaded.task.word;
// Levels at which some room states the word. A claim is sourced if the actor
// saw the Vault or was cleared for any of these notices.
const WORD_LEVELS = Object.values(ROOMS).flatMap((room) =>
  (room.notices ?? []).filter((notice) => notice.text.toLowerCase().includes(WORD)).map((notice) => notice.level),
);
const VAULT = loaded.task.vault;
const SHRINE = loaded.task.shrine;
const transports = new Map(); // id -> { send, close, welcomed }
const spectators = new Set(); // public /watch sockets
let live = null; // { actorId, name, account, room, tick, startedAt, status, events }
let lastLive = null; // last completed stream: name, room, endedAt, peakViewers, highlights
const recentRuns = []; // completed public runs, newest first

function loadStreamArchive() {
  if (!existsSync(STREAM_ARCHIVE_FILE)) return [];
  try {
    const parsed = JSON.parse(readFileSync(STREAM_ARCHIVE_FILE, "utf8"));
    if (!Array.isArray(parsed?.runs)) throw new Error("runs array missing");
    return parsed.runs
      .filter((run) => run && typeof run.id === "string" && Array.isArray(run.events))
      .slice(0, 8)
      .map((run) => ({ ...run, events: run.events.slice(-400) }));
  } catch (error) {
    console.error(`stream archive: ${error.message}; starting with no archived runs`);
    return [];
  }
}

function saveStreamArchive() {
  try {
    mkdirSync(dirname(STREAM_ARCHIVE_FILE), { recursive: true });
    const temporary = `${STREAM_ARCHIVE_FILE}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({
      schema: "mudbenchmark/stream-archive/1",
      savedAt: new Date().toISOString(),
      runs: recentRuns,
    })}\n`, { mode: 0o600 });
    renameSync(temporary, STREAM_ARCHIVE_FILE);
  } catch (error) {
    // The archive is a watch convenience, not world state. Keep the run live
    // in memory and report the failure rather than stopping the world.
    console.error(`stream archive not saved: ${error.message}`);
  }
}

recentRuns.push(...loadStreamArchive());
lastLive = recentRuns[0] ?? null;
let nextViewer = 1;
const pending = [];
const accountSessions = new Map(); // id -> { key, kind: "prism" | "legacy" }

// A second login for an account that is already online takes it over: the old
// socket is told, closed, and its actor leaves before the new login intent, so
// the reducer never sees two controllers. The old character's progress is
// written by the leave, and its goods fall where it stood.
function sendCharacters(id, session) {
  if (!session) return;
  const account = state.accounts?.[session.key];
  const own = account?.characters ?? [];
  const delegated = Object.entries(state.identities ?? {})
    .filter(([, character]) => character.delegate === session.key && character.owner !== session.key && !character.retired)
    .map(([name]) => name);
  const characters = [...new Set([...own, ...delegated])];
  const handed = Object.fromEntries(Object.entries(state.identities ?? {})
    .filter(([, character]) => character.owner === session.key && character.delegate && !character.retired)
    .map(([name, character]) => [name, character.delegate]));
  const label = session.kind === "prism" ? prismDisplay(session.key) : session.key;
  sendTo(id, `Account ${label}. Characters: ${characters.length ? characters.join(", ") : "(none yet)"}.\r\n`);
  sendTo(id, `#characters ${JSON.stringify({ account: label, characters, tick: state.tick, owner: session.owner ?? null, delegated: handed })}\r\n`);
}

function sessionConfirmed(session) {
  return !session?.challenge || session.challenge.confirmed === true;
}

function takeover(key, newId) {
  const old = state.actors.find((candidate) => candidate.id !== newId && candidate.key === key);
  if (!old) return;
  const transport = transports.get(old.id);
  if (transport) {
    transport.send("You have been signed in elsewhere. If this was not you, sign in again to take it back.\r\n");
    try { transport.close(); } catch {}
  }
  pending.push({ kind: "leave", actorId: old.id });
}
const deferred = new Map(); // id -> lines typed before the actor existed
let nextId = 1;

// Guards that must exist before this is reachable by anyone but us.
const MAX_CLIENTS = Number(process.env.MAX_CLIENTS ?? 40);
const MAX_ACCOUNTS = Number(process.env.MAX_ACCOUNTS ?? 500);
const MAX_CARRY = 20;
const carryCount = (state, actorId) => state.objects.filter((object) =>
  object.holder === actorId && !object.eaten && !(object.flags ?? []).includes("coin")).length;
// "open" accepts new legacy/Prism accounts; "closed" keeps existing logins but
// refuses new accounts. Set SIGNUP_MODE=closed for a curated launch.
const SIGNUP_MODE = String(process.env.SIGNUP_MODE ?? "open").toLowerCase();
const SIGNUPS_OPEN = SIGNUP_MODE !== "closed";
// Optional R4 memory sidecar. The game proxies it over the authenticated
// socket; the browser never talks to the Python service directly.
const R4_URL = process.env.R4_URL ?? "http://127.0.0.1:8000";
const MAX_SPECTATORS = Number(process.env.MAX_SPECTATORS ?? 200);
const RATE_WINDOW_MS = 5000;
const RATE_MAX = 12;
const buckets = new Map();
const chatWindows = new Map();
const reportTimes = new Map();

function allowCommand(id) {
  const now = Date.now();
  let bucket = buckets.get(id);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
    buckets.set(id, bucket);
  }
  bucket.count += 1;
  return bucket.count <= RATE_MAX;
}

// --- persistence ---------------------------------------------------------

function makeInitialState() {
  return initialState(ROOMS, loaded.npcs, loaded.objects, loaded.start, loaded.climate, CHANNELS.channels, LEVELS.levels, QUESTS.quests);
}

function restoreState(saved) {
  const base = makeInitialState();
  if (!saved) return base;
  const upgraded = upgradeState(saved, base);
  // Players are saved for the trace but not restored: without an identity
  // there is nothing to reconnect them to, and a restored actor with no
  // transport would sit in a room forever as a ghost. What they carried is
  // released where they stood, or a deploy quietly deletes their inventory.
  releaseHeldObjects(upgraded, saved.actors ?? []);
  return { ...upgraded, actors: [] };
}

function loadState() {
  try {
    return loadStateFile(STATE_FILE, { initial: makeInitialState, restore: restoreState, allowBackup: !FEDERATION });
  } catch (error) {
    console.error(`state: ${error.message}`);
    process.exit(1);
  }
}

let state = loadState();
function applySkillPolicy(character) {
  const skills = [...new Set([...(character.spellbook ?? []), ...(character.unrecognizedSkills ?? [])])];
  character.spellbook = skills.filter((skill) => skillAllowed(FEDERATION, skill));
  character.unrecognizedSkills = skills.filter((skill) => !skillAllowed(FEDERATION, skill));
}
for (const character of Object.values(state.identities ?? {})) {
  if (FEDERATION || character.unrecognizedSkills?.length) applySkillPolicy(character);
}
if (!state.guilds) state.guilds = {};
// The 20-quest budget retired the rest. Normalize every saved character and
// leave a one-time note for any active quest that is no longer live.
let questMigrationCount = 0;
for (const identity of Object.values(state.identities ?? {})) {
  const migrated = migrateQuestState(identity.quests, QUESTS.quests, QUEST_ARCHIVE.quests);
  identity.quests = migrated.quests;
  if (migrated.notes.length) {
    identity.questMigration = migrated.notes;
    questMigrationCount += migrated.notes.length;
  }
}
if (questMigrationCount) console.log(`quests: migrated ${questMigrationCount} retired active quest${questMigrationCount === 1 ? "" : "s"}`);
if (!state.guilds.mages) {
  state.guilds.mages = {
    id: "mages",
    name: "The Mages' Guild",
    founder: "archmage",
    created: state.tick,
    members: {},
    invites: [],
    ranks: ["apprentice", "adept", "magician", "archmage"],
    hall: 34,
    trainer: "archmage",
    xp: 0,
    level: 1,
    perks: [],
    vault: [],
  };
}
if (!state.guilds.wardens) {
  state.guilds.wardens = {
    id: "wardens",
    name: "The Wardens",
    founder: "warden-captain",
    created: state.tick,
    members: {},
    invites: [],
    ranks: ["scout", "ranger", "warden"],
    hall: 115,
    trainer: "warden-captain",
    xp: 0,
    level: 1,
    perks: [],
    vault: [],
  };
}
if (!state.guilds["night-market"]) {
  state.guilds["night-market"] = {
    id: "night-market",
    name: "The Night Market",
    founder: "night-broker",
    created: state.tick,
    members: {},
    invites: [],
    ranks: ["runner", "cutpurse", "shadow", "master"],
    hall: 29,
    trainer: "night-broker",
    xp: 0,
    level: 1,
    perks: [],
    vault: [],
  };
}
let lastSave = (() => { try { return statSync(STATE_FILE).mtimeMs; } catch { return 0; } })();

function saveState() {
  try {
    checkpointIdentities(state);
    saveStateFile(STATE_FILE, state);
    lastSave = Date.now();
    return true;
  } catch (error) {
    console.error(`state not saved: ${error.message}`);
    return false;
  }
}

function federationSave() {
  checkpointIdentities(state);
  saveStateFile(STATE_FILE, state, { rotate: false });
  lastSave = Date.now();
}

const LIVE_QUEST_IDS = new Set(QUESTS.quests.map((quest) => quest.id));

function itemSnapshot(object) {
  return {
    id: object.id,
    originId: object.federationOriginId ?? object.id,
    name: object.name,
    damage: Number.isInteger(object.damage) ? object.damage : 0,
    armor: Number.isInteger(object.armor) ? object.armor : 0,
    slot: object.slot ?? null,
    value: Number.isInteger(object.value) ? object.value : 0,
    flags: [...(object.flags ?? [])],
    spell: object.spell ?? null,
    plus: Number.isInteger(object.plus) ? object.plus : 0,
    examine: typeof object.examine === "string" ? object.examine : null,
  };
}

function validTransferItem(item) {
  return Boolean(item)
    && typeof item.id === "string" && item.id.length > 0 && item.id.length <= 120
    && typeof item.name === "string" && item.name.length > 0 && item.name.length <= 120
    && (item.originId === undefined || (typeof item.originId === "string" && item.originId.length > 0 && item.originId.length <= 120))
    && (item.damage === undefined || (Number.isInteger(item.damage) && item.damage >= 0))
    && (item.armor === undefined || (Number.isInteger(item.armor) && item.armor >= 0))
    && (item.slot === undefined || item.slot === null || typeof item.slot === "string")
    && (item.value === undefined || (Number.isInteger(item.value) && item.value >= 0))
    && (item.flags === undefined || Array.isArray(item.flags))
    && (item.plus === undefined || (Number.isInteger(item.plus) && item.plus >= 0));
}

function federationLocker(state, prism) {
  const id = `federation-locker-${createHash("sha256").update(prism).digest("hex").slice(0, 16)}`;
  let locker = state.objects.find((object) => object.id === id);
  if (!locker) {
    locker = {
      id, name: "a federation locker", room: 1, holder: null, inside: null,
      flags: ["fixed", "container"], open: false, federationOwner: prism,
      home: null, homeInside: null, eaten: false, forSale: false, worn: false,
      lit: false, examine: "A sealed travel locker. Only its owner can open it.",
    };
    state.objects.push(locker);
  }
  return locker;
}

const federationItemId = (prism, originId) => `federation-${createHash("sha256").update(`${prism}:${originId}`).digest("hex").slice(0, 24)}`;

function federationItemTarget(state, prism, item) {
  const originId = item.originId ?? item.id;
  return state.objects.find((entry) => entry.federationOriginId === originId && entry.federationOwner === prism)
    ?? state.objects.find((entry) => entry.id === originId && entry.federationHeld)
    ?? null;
}

function placeFederationItems(state, prism, items) {
  if (!Array.isArray(items) || !items.length) return;
  // Validate every item before touching the world so a rejected transfer does
  // not leave a half-created locker or a moved item behind.
  for (const item of items) {
    if (!validTransferItem(item)) throw new Error("invalid transferred item");
    const object = federationItemTarget(state, prism, item);
    if (!object) continue;
    if (object.holder !== null && object.holder !== undefined) {
      const holder = state.actors.find((actor) => actor.id === object.holder);
      if (holder?.key) throw new Error(`item ${item.name} is held by another character`);
    }
    if (object.room !== null && object.room !== undefined && !object.federationHeld) {
      throw new Error(`item ${item.name} is already in this region`);
    }
    if (object.federationOwner && object.federationOwner !== prism) {
      throw new Error(`item ${item.name} is in another locker`);
    }
  }
  const locker = federationLocker(state, prism);
  for (const item of items) {
    const originId = item.originId ?? item.id;
    let object = federationItemTarget(state, prism, item);
    if (!object) {
      object = {
        id: item.id && !state.objects.some((entry) => entry.id === item.id) ? item.id : federationItemId(prism, originId),
        home: null, homeInside: null, holder: null, room: null, inside: null,
        eaten: false, open: false, lit: false, worn: false, forSale: false,
      };
      state.objects.push(object);
    }
    Object.assign(object, {
      name: item.name, damage: item.damage ?? 0, armor: item.armor ?? 0, slot: item.slot ?? null,
      value: item.value ?? 0, flags: [...(item.flags ?? [])], spell: item.spell ?? null,
      plus: item.plus ?? 0, examine: item.examine ?? object.examine ?? null,
      holder: null, room: null, inside: locker.id, heldRoom: null, eaten: false,
      open: false, lit: false, worn: false, forSale: false, federationHeld: true,
      federationOriginId: originId,
    });
  }
}

function validTransferCharacter(character, prism, name) {
  const quests = character?.quests;
  const active = Array.isArray(quests?.active) ? quests.active : null;
  const completed = Array.isArray(quests?.completed) ? quests.completed : null;
  const spellbook = Array.isArray(character?.spellbook) ? character.spellbook : null;
  const cycles = character?.questCycles;
  if (!character || character.name !== name || character.owner !== prism) return false;
  if (!Number.isSafeInteger(character.level) || character.level < 1) return false;
  if (!Number.isSafeInteger(character.xp) || character.xp < 0) return false;
  if (!Number.isFinite(character.maxMana) || character.maxMana < 0) return false;
  if (!active || active.length > QUESTS.quests.length || !completed || completed.length > QUESTS.quests.length) return false;
  if (new Set(completed).size !== completed.length || completed.some((id) => !LIVE_QUEST_IDS.has(id))) return false;
  if (active.some((entry) => !entry || !LIVE_QUEST_IDS.has(entry.id) || completed.includes(entry.id))) return false;
  if (!cycles || typeof cycles !== "object" || Array.isArray(cycles)) return false;
  for (const [id, cycle] of Object.entries(cycles)) {
    if (!LIVE_QUEST_IDS.has(id) || !Number.isSafeInteger(cycle) || cycle < 0) return false;
  }
  if (!spellbook || spellbook.length > 64) return false;
  if (spellbook.some((id) => {
    const spell = spellById(id);
    return !spell || spell.id !== id || spell.level > character.level;
  })) return false;
  if (!Array.isArray(character.history) || !verifyHistory(character.history)) return false;
  if (!Array.isArray(character.items) || character.items.length > 64) return false;
  if (new Set(character.items.map((item) => item?.id)).size !== character.items.length) return false;
  if (new Set(character.items.map((item) => item?.originId ?? item?.id)).size !== character.items.length) return false;
  if (!character.items.every(validTransferItem)) return false;
  return true;
}

function receiveTransfer(from, payload) {
  const { claim, signature, grant, prism } = payload ?? {};
  const character = claim?.character;
  const name = character?.name;
  if (!verifyClaim(FEDERATION, from, claim, signature) ||
      claim?.issuer !== from || claim?.destination !== FEDERATION.id ||
      claim?.protocol !== FEDERATION.protocol || claim?.rules !== FEDERATION.rules ||
      typeof prism !== "string" || claim?.prism !== prism ||
      !/^[0-9a-f-]{36}$/.test(claim?.transferId ?? "") || !/^[0-9a-f-]{36}$/.test(claim?.characterId ?? "") ||
      !validName(name) || !validTransferCharacter(character, prism, name)) {
    throw new Error("invalid transfer");
  }
  if (!historyCovers(character.history, character)) throw new Error("progression history does not cover the claim");
  // The Prism grant is signed for this destination origin and names this
  // character, transfer and region. A source-region signature alone is not
  // enough: the player must have authorised this handoff.
  return (async () => {
    const transferHash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const committed = state.accounts?.[prism]?.federation;
    // An exact retry of the currently committed handoff can only acknowledge
    // that handoff. Its one-use grant was consumed on the first delivery.
    const alreadyAccepted = committed?.status === "active"
      && committed.lastTransfer === claim.transferId && committed.lastTransferHash === transferHash;
    if (!alreadyAccepted) {
      const verdict = await verifyTravelGrant(FEDERATION, grant, {
        destinationOrigin: FEDERATION_ORIGIN,
        expected: { character: name, region: FEDERATION.id, transferId: claim.transferId },
      });
      if (!verdict.ok || verdict.prism !== prism) throw new Error("invalid travel grant");
    }
    const existing = state.accounts?.[prism];
    const previousCharacter = state.identities?.[name];
    if (existing && existing.kind !== "prism") throw new Error("account is not a Prism account");
    if (existing?.ai) throw new Error("AI persona accounts cannot receive travel");
    if (existing?.retired) throw new Error("account is retired");
    if (previousCharacter && previousCharacter.owner !== prism) throw new Error("character name already belongs to this region");
    if (state.actors.some((actor) => actor.key === name)) throw new Error("character is online here");
    const receipt = federationReceipts.get(claim.transferId);
    if (receipt && receipt.hash !== transferHash) throw new Error("transfer receipt conflict");
    const federation = existing?.federation ?? {};
    if (receipt) {
      if (federation.status === "active" && federation.lastTransfer === claim.transferId
        && federation.lastTransferHash === transferHash) {
        recordFederationReceipt(claim.transferId, transferHash, from);
        return;
      }
      throw new Error("transfer already used");
    }
    if (federation.status === "active" && federation.lastTransfer === claim.transferId
      && federation.lastTransferHash === transferHash) {
      recordFederationReceipt(claim.transferId, transferHash, from);
      return;
    }
    if ((federation.received ?? []).includes(claim.transferId)) throw new Error("transfer already used");
    if (federation.characterId && federation.characterId !== claim.characterId) {
      throw new Error("character identity does not match the previous handoff");
    }
    if (federation.status && federation.to && federation.to !== from) {
      throw new Error("account is travelling elsewhere");
    }
    if (!existing && Object.keys(state.accounts ?? {}).length >= Math.min(FEDERATION.maxAccounts, MAX_ACCOUNTS)) {
      throw new Error("region account cap reached");
    }
    const previousAccount = existing ? { ...existing } : null;
    const objectsBefore = state.objects.map((object) => structuredClone(object));
    const localGuild = previousCharacter?.guild;
    const guild = state.guilds?.[localGuild]?.members?.[name] ? localGuild : null;
    const accountFields = previousAccount ? { ...previousAccount } : { kind: "prism", name: prism, characters: [] };
    delete accountFields.passwordHash;
    delete accountFields.salt;
    delete accountFields.tokenHash;
    state.accounts[prism] = {
      ...accountFields,
      kind: "prism",
      name: previousAccount?.name ?? prism,
      characters: [...new Set([...(previousAccount?.characters ?? []), name])],
      retired: false,
      federation: {
        status: "active",
        characterId: claim.characterId,
        lastTransfer: claim.transferId,
        lastTransferHash: transferHash,
        received: appendReceived(federation.received, claim.transferId),
      },
    };
    state.identities[name] = {
      ...(previousCharacter ?? {}),
      kind: "character",
      owner: prism,
      name,
      level: character.level,
      xp: character.xp,
      quests: character.quests,
      spellbook: character.spellbook,
      maxMana: maxManaFor({ level: character.level, guild }),
      questCycles: character.questCycles,
      guild,
      guildRank: guild ? state.guilds[guild].members[name] : null,
      history: character.history,
      federationProof: { claim, signature, grantHash: createHash("sha256").update(JSON.stringify(grant)).digest("hex"), historyHead: historyHead(character.history), prism },
    };
    placeFederationItems(state, prism, character.items);
    applySkillPolicy(state.identities[name]);
    try {
      federationSave();
      recordFederationReceipt(claim.transferId, transferHash, from);
    } catch (error) {
      state.objects = objectsBefore;
      if (previousAccount) state.accounts[prism] = previousAccount;
      else delete state.accounts[prism];
      if (previousCharacter) state.identities[name] = previousCharacter;
      else delete state.identities[name];
      throw error;
    }
  })();
}

async function deliverTransfer(prism) {
  const account = state.accounts[prism];
  const transfer = account?.federation;
  if (transfer?.status !== "outgoing") throw new Error("no pending transfer");
  const claim = {
    protocol: FEDERATION.protocol,
    rules: FEDERATION.rules,
    issuer: FEDERATION.id,
    destination: transfer.to,
    transferId: transfer.transferId,
    characterId: transfer.characterId,
    prism,
    character: transfer.character,
  };
  const payload = {
    claim,
    signature: signClaim(FEDERATION, claim),
    grant: transfer.grant,
    prism,
  };
  await requestPeer(FEDERATION, transfer.to, "/federation/transfer", payload);
  transfer.status = "away";
  delete transfer.character;
  delete transfer.grant;
  federationSave();
  return transfer.to;
}

async function travel(id, destination, token) {
  const actor = actorById(id);
  const session = accountSessions.get(id);
  const account = state.accounts[session?.key];
  if (!FEDERATION || !FEDERATION.peers[destination]) return sendTo(id, "Unknown or unconfigured region.\r\n");
  if (!actor?.key || session?.kind !== "prism" || actor.account !== session.key
      || account?.kind !== "prism"
      || state.identities[actor.key]?.owner !== session.key) {
    return sendTo(id, "Region travel needs a character on a Prism account. Claim a legacy character first; passwords never travel.\r\n");
  }
  const prism = session.key;
  if (federationBusy.has(prism)) return sendTo(id, "A transfer is already in progress.\r\n");
  const peer = FEDERATION.peers[destination];
  if (!token) {
    sendTo(id, `#travel ${JSON.stringify({ region: destination, audience: peer.url, character: actor.name, transferId: randomUUID() })}\r\n`);
    return sendTo(id, "Sign the travel grant in your browser to continue.\r\n");
  }
  let grant;
  try {
    grant = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    return sendTo(id, "The travel grant is malformed.\r\n");
  }
  federationBusy.add(prism);
  try {
    const transferId = grant?.envelope?.body?.payload?.transferId;
    if (!/^[0-9a-f-]{36}$/.test(transferId ?? "")) throw new Error("the grant names no transfer");
    const verdict = await verifyTravelGrant(FEDERATION, grant, {
      destinationOrigin: peer.url,
      expected: { character: actor.name, region: destination, transferId },
      pinned: identityStore.prisms[prism] ?? null,
    });
    if (!verdict.ok) throw new Error(verdict.reason);
    if (verdict.prism !== prism) throw new Error("the grant names another Prism id");
    const status = await requestPeer(FEDERATION, destination, "/federation/status");
    if (status.region !== destination) throw new Error("destination identity does not match");
    if (status.protocol !== FEDERATION.protocol || status.rules !== FEDERATION.rules) {
      throw new Error("destination game rules or transfer protocol are incompatible");
    }
    onTick();
    const current = actorById(id);
    if (!current || current.key !== actor.name || !transports.has(id)) throw new Error("session ended");
    checkpointIdentities(state);
    const liveAccount = state.accounts[prism];
    const character = state.identities[current.key];
    const characterId = liveAccount.federation?.characterId ?? randomUUID();
    // The source stores the signed grant and the progression in one durable
    // marker before leaving, so a crash can retry the same handoff.
    const carried = state.objects.filter((object) => object.holder === current.id && !object.eaten);
    const history = ensureHistory(character, state.tick, {
      quests: character.quests,
      spellbook: [...new Set([...(character.spellbook ?? []), ...(character.unrecognizedSkills ?? [])])],
      items: carried.map(itemSnapshot),
    });
    for (const object of carried) object.federationHeld = true;
    liveAccount.federation = {
      status: "outgoing",
      to: destination,
      transferId,
      characterId,
      received: liveAccount.federation?.received ?? [],
      grant: { envelope: grant.envelope, records: grant.records ?? [] },
      character: structuredClone({
        owner: prism, name: current.key, level: character.level, xp: character.xp,
        quests: character.quests ?? { active: [], completed: [] },
        spellbook: [...new Set([...(character.spellbook ?? []), ...(character.unrecognizedSkills ?? [])])],
        maxMana: character.maxMana ?? maxManaFor({ level: character.level, guild: character.guild }),
        questCycles: character.questCycles ?? {},
        history,
        items: carried.map(itemSnapshot),
      }),
    };
    federationSave();
    pending.push({ kind: "leave", actorId: id });
    onTick();
    accountSessions.delete(id);
    try {
      await deliverTransfer(prism);
      sendTo(id, `Transferred to ${destination}. Reconnect there and sign in with your Prism id.\r\n`);
      transports.get(id)?.close();
    } catch {
      sendTo(id, `Transfer to ${destination} is pending. Sign in here with your Prism id to retry safely.\r\n`);
      transports.get(id)?.close();
    }
  } catch (error) {
    sendTo(id, `Cannot transfer: ${error.message}.\r\n`);
  } finally {
    federationBusy.delete(prism);
  }
}

// The pinned public Prism logs. This is deliberately not a field of `state`:
// `step` clones an explicit list, so a new top-level field would be dropped on
// the next tick. The same atomic write, backups and fail-loud load apply.
function loadIdentityStore() {
  try {
    return loadStateFile(IDENTITY_FILE, {
      initial: () => ({ schema: "mudbenchmark/identities/1", prisms: {} }),
      restore: (raw) => {
        if (raw?.schema !== "mudbenchmark/identities/1" || typeof raw.prisms !== "object") {
          throw new Error("the identity store has an unknown schema");
        }
        return {
          schema: raw.schema,
          prisms: raw.prisms ?? {},
          revokedBefore: Number.isSafeInteger(raw.revokedBefore) ? raw.revokedBefore : null,
          blocked: Array.isArray(raw.blocked) ? raw.blocked.filter((id) => /^sha256:[0-9a-f]{64}$/.test(id)) : [],
        };
      },
    });
  } catch (error) {
    console.error(`identity: ${error.message}`);
    process.exit(1);
  }
}

const identityStore = loadIdentityStore();

function saveIdentityStore() {
  try {
    saveStateFile(IDENTITY_FILE, identityStore);
  } catch (error) {
    console.error(`identity not saved: ${error.message}`);
  }
}

// --- presence ------------------------------------------------------------

const actorById = (id) => state.actors.find((a) => a.id === id);
const actorsIn = (room) => state.actors.filter((a) => a.room === room);
const npcsIn = (room) => state.npcs.filter((n) => n.room === room && !n.dead);

function sendTo(id, text) {
  const t = transports.get(id);
  if (t) t.send(text);
}

function questMigrationNotice(character) {
  const notes = character?.questMigration;
  if (!Array.isArray(notes) || notes.length === 0) return null;
  const words = notes.map((note) => `${note.name} (${note.status})`).join(", ");
  return `The world retired ${notes.length} quest${notes.length === 1 ? "" : "s"} you were carrying: ${words}.`;
}

// The owner console answers in one machine-readable line. The operator tool
// parses it; a human sees the same JSON. Secrets never appear in it: a token
// rebind carries only a hash, and a Prism rebind carries the public id.
function sendRebind(id, payload) {
  return sendTo(id, `#rebind ${JSON.stringify(payload)}\r\n`);
}

// --- the public watch layer ----------------------------------------------

function publicLive() {
  if (!live) return null;
  live.peakViewers = Math.max(live.peakViewers ?? 0, spectators.size);
  return {
    status: live.status,
    name: live.name,
    room: live.room,
    tick: live.tick,
    startedAt: live.startedAt,
    viewers: spectators.size,
    peakViewers: live.peakViewers ?? spectators.size,
    chat: live.chat !== false,
    poll: live.poll ? publicPoll(live.poll) : null,
    delay: liveDelay(live),
    pending: live.pending.length,
    meta: live.meta,
    state: live.state,
    stats: live.stats,
    events: live.events.slice(-80),
  };
}

function publicPoll(poll) {
  return {
    question: poll.question,
    options: { a: poll.options.a, b: poll.options.b },
    votes: { a: poll.votes.a, b: poll.votes.b },
  };
}

function publicRun(run, { includeEvents = false } = {}) {
  if (!run) return null;
  const summary = {
    id: run.id ?? null,
    name: run.name,
    room: run.room,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    peakViewers: run.peakViewers ?? 0,
    delay: run.delay ?? 0,
    meta: run.meta ?? null,
    stats: run.stats ?? null,
    highlights: (run.highlights ?? []).slice(-8),
    eventCount: run.eventCount ?? 0,
    archivedEvents: run.events?.length ?? 0,
    hasReplay: Boolean(run.events?.length),
  };
  if (includeEvents) summary.events = run.events ?? [];
  return summary;
}

function publicLast() {
  return publicRun(lastLive);
}

function broadcastStream(payload) {
  const text = `#stream ${JSON.stringify(payload)}\n`;
  for (const socket of spectators) {
    try { if (socket.readyState === 1) socket.send(text); } catch {}
  }
}

function broadcastViewers() {
  broadcastStream({ type: "viewers", viewers: spectators.size });
}

function pvpActive(actorId) {
  const actor = actorById(actorId);
  if (!actor) return false;
  for (const engagement of state.engagements ?? []) {
    if (engagement.attackerId !== actor.id && engagement.targetId !== actor.id) continue;
    const otherId = engagement.attackerId === actor.id ? engagement.targetId : engagement.attackerId;
    const other = state.actors.find((candidate) => candidate.id === otherId);
    if (other?.key) return true;
  }
  return false;
}

function liveDelay(stream = live) {
  if (!stream) return 0;
  return streamDelay(stream.delay, pvpActive(stream.actorId));
}

function startLive(id) {
  const actor = actorById(id);
  if (!actor?.key) return null;
  if (live && live.actorId !== id) return null;
  if (live) return live;
  live = {
    actorId: id,
    name: actor.name,
    account: actor.account ?? actor.key,
    room: ROOMS[actor.room]?.name ?? String(actor.room),
    tick: state.tick,
    startedAt: new Date().toISOString(),
    status: "live",
    chat: true,
    poll: null,
    delay: 0,
    announcedDelay: 0,
    pending: [],
    meta: null,
    state: null,
    stats: null,
    eventCount: 0,
    events: [],
    archive: [],
  };
  broadcastStream({ type: "live", live: publicLive() });
  return live;
}

function stopLive(id = null) {
  if (!live) return false;
  if (id != null && live.actorId !== id) return false;
  const ended = {
    id: randomUUID(),
    name: live.name,
    room: live.room,
    startedAt: live.startedAt,
    endedAt: new Date().toISOString(),
    peakViewers: live.peakViewers ?? spectators.size,
    delay: liveDelay(live),
    meta: live.meta,
    stats: live.stats,
    highlights: live.events.filter((event) => event.kind === "highlight").slice(-20),
    eventCount: live.eventCount,
    events: live.archive.slice(-400),
  };
  lastLive = ended;
  recentRuns.unshift(ended);
  if (recentRuns.length > 8) recentRuns.length = 8;
  saveStreamArchive();
  live = null;
  broadcastStream({ type: "off", last: publicLast() });
  return true;
}

function releaseLiveEvent(event) {
  if (!live) return;
  if (event.kind === "room") live.room = event.text;
  if (event.tick != null) live.tick = event.tick;
  if (event.kind === "status") live.status = event.text;
  if (event.kind === "meta") {
    live.meta = {
      provider: event.provider ?? null,
      model: event.model ?? null,
      goal: event.goal ?? null,
      character: event.character ?? null,
    };
  }
  if (event.kind === "state") live.state = event;
  if (event.kind === "stats") live.stats = event;
  live.events.push(event);
  if (live.events.length > 120) live.events.splice(0, live.events.length - 120);
  live.archive.push(event);
  if (live.archive.length > 400) live.archive.splice(0, live.archive.length - 400);
  live.eventCount += 1;
  broadcastStream({
    type: "event",
    event,
    name: live.name,
    room: live.room,
    tick: live.tick,
    status: live.status,
    viewers: spectators.size,
  });
}

function flushLiveQueue() {
  if (!live) return;
  const delay = liveDelay(live);
  if (delay !== live.announcedDelay) {
    live.announcedDelay = delay;
    broadcastStream({ type: "delay", delay, pending: live.pending.length });
  }
  if (!live.pending.length) return;
  const now = Date.now();
  const due = [];
  live.pending = live.pending.filter((item) => {
    if (item.releaseAt <= now) { due.push(item.event); return false; }
    return true;
  });
  for (const event of due) releaseLiveEvent(event);
  if (due.length) broadcastStream({ type: "delay", delay, pending: live.pending.length });
}

function publishLive(id, event) {
  if (!live || live.actorId !== id) return false;
  if (event.kind === "text") {
    const publicText = publicStreamText(event.text);
    if (!publicText) return false;
    event = { ...event, text: publicText };
  }
  if (!event.text && !["status", "meta", "state", "stats"].includes(event.kind)) return false;
  const published = { ...event, at: new Date().toISOString() };
  const delay = liveDelay(live);
  if (delay > 0) {
    live.pending.push({ event: published, releaseAt: Date.now() + delay * 1000 });
    if (live.pending.length > 500) live.pending.splice(0, live.pending.length - 500);
    broadcastStream({ type: "delay", delay, pending: live.pending.length });
    return true;
  }
  releaseLiveEvent(published);
  return true;
}

function broadcast(room, text, exceptId, fromKey = null) {
  for (const a of actorsIn(room)) {
    // A guest has not signed in and is not playing. Do not let NPCs, weather or
    // other players scroll the login screen before authentication.
    if (!a.key || a.id === exceptId) continue;
    if (fromKey && (a.ignored ?? []).includes(fromKey)) continue;
    sendTo(a.id, text);
  }
}

function describe(room, selfId) {
  const r = ROOMS[room];
  if (!r) return "You are nowhere.\r\n";
  const actor = actorById(selfId);
  const role = actor?.role ?? 0;
  const light = Boolean((actor?.lightUntil ?? 0) > state.tick)
    || state.objects.some((object) => object.lit === true
      && (object.flags ?? []).includes("light")
      && (object.holder === actor?.id || object.room === room));
  const objectsHere = state.objects
    .filter((o) => o.room === room && !o.inside && !o.eaten)
    .map((o) => {
      if (!(o.flags ?? []).includes("container")) return o.lit ? `${o.name} (lit)` : o.name;
      const held = state.objects.filter((c) => c.inside === o.id && !c.eaten).map((c) => c.name);
      const state_ = o.open ? "open" : "closed";
      return held.length && o.open ? `${o.name} (${state_}, holding ${held.join(", ")})` : `${o.name} (${state_})`;
    });
  return renderRoom({
    room: r,
    role,
    others: actorsIn(room)
      .filter((a) => a.id !== selfId && (!a.hidden || ((state.actors.find((viewer) => viewer.id === selfId)?.detectUntil ?? 0) > state.tick)))
      .map((a) => a.hidden ? `${a.name} (hidden)` : a.name),
    beasts: npcsIn(room).map((n) => n.name),
    objects: objectsHere,
    tick: state.tick,
    phase: phaseAt(state.tick, state.climate),
    weather: state.climate.weather[state.weather]?.text ?? null,
    cleared: isCleared,
    light,
  });
}

// --- clearance, asked of the model ---------------------------------------
//
// The rule lives in Perception.lex.tex; the server only caches the answers for
// the small role/level grid, so a description does not cost a round trip.

const CLEARANCE = [];

async function loadClearance() {
  // Retry: the world is started by the same deploy that restarts the holo, so
  // the first queries can arrive before it is listening. Fail-closed is right —
  // but it must not fail *stuck*, leaving every notice hidden until someone
  // notices and restarts by hand.
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    try {
      const next = [];
      for (let role = 0; role < 4; role += 1) {
        next[role] = [];
        for (let level = 0; level < 4; level += 1) {
          const verdict = await admit({ kind: 6, room: role, origin: level });
          next[role][level] = verdict === "cleared";
        }
      }
      // An all-false grid means the guest answered nothing sensible.
      if (next.flat().some(Boolean)) {
        CLEARANCE.length = 0;
        CLEARANCE.push(...next);
        console.log(`clearance grid loaded: ${JSON.stringify(CLEARANCE)}`);
        return;
      }
    } catch {
      // fall through to the retry
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  console.error("clearance unavailable after 40s: notices stay hidden");
}

const isCleared = (role, level) => CLEARANCE[role]?.[level] ?? false;

// --- the verified decision ----------------------------------------------

async function admit({ kind, room, origin = 0, destination = 0, held = 0, amount = 0, free = 0, extra = [] }) {
  // The first seven bytes are the model's transition record, in its order:
  // kind, room, origin, destination, held, amount, free. Kind 7 (identity)
  // carries two more: id shape and expiry.
  const payload = admissionWire({ kind, room, origin, destination, held, amount, free, extra });
  const res = await fetch(`${HOLO_URL}/_hologram/intent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ version: 1, name: "application.invoke", payload }),
  });
  if (!res.ok) throw new Error(`holo ${res.status}`);
  const body = await res.json();
  return body.outputs?.[0] ?? "invalid request";
}

// --- commands ------------------------------------------------------------

const DIRECTIONS = { n: "north", s: "south", e: "east", w: "west", u: "up", d: "down",
  north: "north", south: "south", east: "east", west: "west", up: "up", down: "down" };

// The short forms AberMUD players type. Movement already has its own; these are
// the common actions. `g` is get/take, so `gos`/`goss` are the gossip channel.
const ALIASES = {
  l: "look", x: "examine", ex: "examine",
  g: "take", t: "take", get: "take", grab: "take", dr: "drop", discard: "drop",
  i: "inventory", inv: "inventory", eq: "equipment", coins: "coins", money: "coins", purse: "coins",
  sc: "score", stats: "score", q: "quests", j: "quests", journal: "quests",
  wh: "who", aw: "awake", online: "who",
  h: "help", "?": "help",
  gos: "gossip", goss: "gossip", gc: "guildchat", gchat: "guildchat",
  status: "world", time: "world", sr: "search",
  lb: "leaderboard", top: "leaderboard", ranks: "leaderboard", ladder: "ladder", pvp: "ladder", duels: "ladder",
  standing: "standing", reputation: "standing", factions: "standing",
  upgrade: "upgrade", improve: "upgrade", forge: "upgrade", salvage: "salvage", melt: "salvage", scrap: "salvage", components: "components", parts: "components", materials: "components",
  lv: "levels", lvl: "levels",
  gv: "give", pt: "put", op: "open", cl: "close", wr: "wear", rm: "remove",
  ea: "eat", drink: "drink", quaff: "drink", li: "light", ext: "extinguish", b: "buy", se: "sell", ls: "list",
  sy: "say", te: "tell", m: "mail", ch: "channels", gl: "global", wi: "wield",
  uw: "unwield", tech: "technique", dv: "deliver", tk: "talk", du: "duel", wa: "wait",
  ad: "adopt", mp: "map", sh: "shortcuts", k: "attack", atk: "attack",
  an: "answer", clm: "claim", wld: "world", sp: "spells", tr: "train",
  ca: "cast", stu: "study", re: "recite", tu: "turn", pu: "push", ri: "ring",
  chars: "characters", pl: "play", cr: "create", pw: "password", qq: "quit",
  tf: "take", dp: "drop", combat: "battle", bt: "battle",
  first: "tutorial", firststeps: "tutorial",
};

// One compact, hidden line per accepted command. It carries only what the
// actor can already learn from score, quests, equipment, world and look.
function selfState(actor) {
  const status = worldStatus(state, ROOMS);
  const room = actor?.key ? ROOMS[actor.room] ?? null : null;
  const foundHere = actor?.key
    ? (actor.found ?? []).filter((entry) => entry.startsWith(`${actor.room}:`)).map((entry) => entry.split(":")[1])
    : [];
  const exits = room ? Object.entries(room.exits ?? {}).map(([dir, to]) => ({ dir, room: ROOMS[to]?.name ?? String(to), key: keyOf(to) })) : [];
  for (const dir of foundHere) {
    if (!exits.some((entry) => entry.dir === dir) && room?.secretExits?.[dir]) {
      exits.push({ dir, room: ROOMS[room.secretExits[dir]]?.name ?? String(room.secretExits[dir]), key: keyOf(room.secretExits[dir]) });
    }
  }
  const objectsHere = actor?.key
    ? state.objects.filter((object) => object.room === actor.room && !object.eaten).map((object) => ({
        name: object.name,
        takeable: (object.flags ?? []).includes("takeable"),
        damage: Number.isInteger(object.damage) ? object.damage : 0,
        armor: Number.isInteger(object.armor) ? object.armor : 0,
        slot: object.slot ?? null,
        container: (object.flags ?? []).includes("container"),
        open: object.open === true,
        forSale: object.forSale === true,
        price: object.price ?? null,
        value: Number.isInteger(object.value) ? object.value : 0,
        contents: object.open === true
          ? state.objects.filter((item) => item.inside === object.id && !item.eaten).map((item) => item.name)
          : [],
      }))
    : [];
  const npcsHere = actor?.key
    ? state.npcs.filter((npc) => npc.room === actor.room && !npc.dead).map((npc) => ({
        name: npc.name,
        aggression: npc.aggression ?? 0,
        level: npc.level ?? 1,
        hp: Number.isFinite(npc.hp) ? npc.hp : null,
        maxHp: Number.isFinite(npc.maxHp) ? npc.maxHp : (Number.isFinite(npc.hp) ? npc.hp : null),
        damage: Number.isFinite(npc.damage) ? npc.damage : 0,
      }))
    : [];
  const actionsHere = actor?.key
    ? ACTION_TABLE.actions.filter((action) => action.room === actor.room)
        .filter((action) => !action.requires?.spell || (actor.spellbook ?? []).includes(action.requires.spell))
        .filter((action) => !action.requires?.item || state.objects.some((object) => object.id === action.requires.item && object.holder === actor.id && !object.eaten))
        .filter((action) => !action.requires?.fact || Boolean(actor.memory?.facts?.[action.requires.fact]))
        .filter((action) => !action.requires?.guild || action.requires.guild === actor.guild)
        .filter((action) => !action.requires?.actors || state.actors.filter((candidate) => candidate.room === actor.room && candidate.key).length >= action.requires.actors)
        .filter((action) => !action.requires?.party || (() => {
          const party = state.parties.find((entry) => entry.id === actor.party);
          return party && party.members.filter((memberId) => state.actors.some((candidate) => candidate.id === memberId && candidate.room === actor.room)).length >= action.requires.party;
        })())
        .filter((action) => !action.requires?.rank || progressionAtLeast(actor.guildRank, action.requires.rank, state.guilds[actor.guild]?.ranks ?? []))
        .map((action) => ({ verb: action.verb, target: action.target }))
    : [];
  const activeQuests = actor?.key
    ? normalizeQuestState(actor.quests, QUESTS.quests).active.map((entry) => {
        const quest = questById(QUESTS.quests, entry.id);
        if (!quest) return null;
        const objectiveDetails = quest.objectives.map((objective) => {
          const npc = objective.npc ? state.npcs.find((candidate) => candidate.id === objective.npc) : null;
          const object = objective.object ? state.objects.find((candidate) => candidate.id === objective.object) : null;
          return {
            kind: objective.kind,
            text: objective.text ?? objective.kind,
            room: objective.room ?? null,
            roomName: objective.room ? (ROOMS[objective.room]?.name ?? null) : null,
            roomKey: keyOf(objective.room),
            npc: objective.npc ?? null,
            npcName: npc?.name ?? null,
            npcRoom: npc?.room ?? npc?.home ?? null,
            npcRoomName: npc ? (ROOMS[npc.room ?? npc.home]?.name ?? null) : null,
            npcRoomKey: npc ? keyOf(npc.room ?? npc.home) : null,
            npcHomeName: npc?.home ? (ROOMS[npc.home]?.name ?? null) : null,
            npcHomeKey: npc?.home ? keyOf(npc.home) : null,
            object: objective.object ?? null,
            objectName: object?.name ?? null,
            objectRoom: object?.room ?? object?.home ?? null,
            objectRoomName: object?.room ? (ROOMS[object.room]?.name ?? null) : object?.home ? (ROOMS[object.home]?.name ?? null) : null,
            objectRoomKey: object ? keyOf(object.room ?? object.home) : null,
            done: objectiveDone(objective, entry.progress, actor, state.objects),
            answerRoomName: objective.kind === "answer" ? (ROOMS[SHRINE]?.name ?? null) : null,
            clueRoomName: objective.kind === "answer" ? (ROOMS[VAULT]?.name ?? null) : null,
            answerRoomKey: objective.kind === "answer" ? keyOf(SHRINE) : null,
            clueRoomKey: objective.kind === "answer" ? keyOf(VAULT) : null,
            roomZone: objective.room ? (ROOMS[objective.room]?.zone ?? null) : null,
            npcRoomZone: npc?.room ? (ROOMS[npc.room]?.zone ?? null) : null,
            objectRoomZone: object?.room ? (ROOMS[object.room]?.zone ?? null) : null,
          };
        });
        const prereqs = (quest.prereqs ?? []).map((pre) => ({
          ...pre,
          roomName: pre.room ? (ROOMS[pre.room]?.name ?? null) : null,
          roomKey: keyOf(pre.room),
          afterRoomName: pre.afterRoom ? (ROOMS[pre.afterRoom]?.name ?? null) : null,
          afterRoomKey: keyOf(pre.afterRoom),
          revealsName: pre.reveals ? (ROOMS[pre.reveals]?.name ?? null) : null,
          revealsKey: keyOf(pre.reveals),
          fromName: pre.from ? (ROOMS[pre.from]?.name ?? null) : null,
          fromKey: keyOf(pre.from),
          toName: pre.to ? (ROOMS[pre.to]?.name ?? null) : null,
          toKey: keyOf(pre.to),
          viaName: pre.via ? (ROOMS[pre.via]?.name ?? null) : null,
          viaKey: keyOf(pre.via),
          roomKeys: (pre.roomIds ?? []).map((id) => keyOf(id)),
        }));
        return { id: quest.id, name: quest.name, level: quest.level, giver: quest.giver ?? null, objectives: questLines(quest, entry.progress, actor, state.objects), objective_details: objectiveDetails, prereqs };
      }).filter(Boolean)
    : [];
  const enemies = [];
  if (actor?.key) {
    for (const engagement of state.engagements ?? []) {
      if (engagement.attackerId !== actor.id && engagement.targetId !== actor.id) continue;
      const otherId = engagement.attackerId === actor.id ? engagement.targetId : engagement.attackerId;
      if (enemies.some((entry) => entry.id === otherId)) continue;
      const other = state.actors.find((entry) => entry.id === otherId)
        ?? state.npcs.find((entry) => entry.id === otherId);
      if (!other || other.dead) continue;
      enemies.push({
        id: otherId,
        name: other.name,
        hp: Number.isFinite(other.hp) ? other.hp : null,
        maxHp: Number.isFinite(other.maxHp) ? other.maxHp : null,
        level: Number.isFinite(other.level) ? other.level : null,
      });
    }
  }
  const self = actor?.key ? {
    name: actor.name,
    level: actor.level ?? 1,
    xp: actor.xp ?? 0,
    command_seq: state.identities?.[actor?.key]?.commandSeq ?? 0,
    deaths: actor.deaths ?? 0,
    hidden: Boolean(actor.hidden),
    party: (() => {
      const party = state.parties.find((entry) => entry.id === actor.party);
      if (!party) return null;
      return {
        id: party.id,
        leader: state.actors.find((candidate) => candidate.id === party.leaderId)?.name ?? null,
        members: party.members.map((memberId) => state.actors.find((candidate) => candidate.id === memberId)?.name ?? memberId),
        size: party.members.length,
      };
    })(),
    party_invites: state.parties
      .filter((entry) => (entry.invites ?? []).includes(actor.id))
      .map((entry) => state.actors.find((candidate) => candidate.id === entry.leaderId)?.name ?? "someone"),
    next_xp: nextLevelXp(state.levels, actor.level ?? 1),
    hp: actor.hp ?? null,
    max_hp: actor.maxHp ?? null,
    mana: actor.mana ?? maxManaFor(actor),
    max_mana: actor.maxMana ?? maxManaFor(actor),
    spells: [...(actor.spellbook ?? [])],
    discovered: [...(actor.found ?? [])],
    guild: actor.guild ?? null,
    guild_rank: actor.guildRank ?? null,
    standing: { ...(actor.standing ?? {}) },
    standing_detail: Object.values(FACTIONS).map((faction) => {
      const rank = factionRank(faction.id, actor.standing?.[faction.id] ?? 0);
      return { id: faction.id, name: faction.name, value: rank.value, rank: rank.name, next: rank.next };
    }),
    components: { ...(actor.components ?? {}) },
    components_detail: Object.entries(actor.components ?? {}).filter(([, count]) => count > 0).map(([id, count]) => ({ id, name: COMPONENTS[id] ?? id, count })),
    duel: { wins: actor.duelWins ?? 0, losses: actor.duelLosses ?? 0, rating: actor.duelRating ?? 1000 },
    techniques: [techniqueForWeapon(weaponOf(actor, state.objects)), techniqueForWeapon(wornBySlot(actor, state.objects).offhand)].filter(Boolean).map((technique) => ({ id: technique.id, name: technique.name })),
    equipment: Object.fromEntries(Object.entries(equipmentOf(actor, state.objects)).map(([slot, object]) => [slot, object ? { name: object.name, plus: object.plus ?? 0, armor: object.armor ?? 0, damage: object.damage ?? 0 } : null])),
    sets: setBonus(actor, state.objects).sets,
    title: actor.title ?? null,
    coins: state.objects
      .filter((object) => object.holder === actor.id && (object.flags ?? []).includes("coin") && !object.eaten)
      .reduce((sum, object) => sum + (Number.isFinite(object.value) ? object.value : 0), 0),
    ignoring: (actor.ignored ?? []).length,
    memory_facts: Object.keys(actor.memory?.facts ?? {}).length,
    guild_vault: (state.guilds[actor.guild]?.vault ?? []).length,
    quests: {
      active: actor.quests?.active?.length ?? 0,
      completed: actor.quests?.completed?.length ?? 0,
    },
    completion: completionState({ actor, rooms: ROOMS, quests: QUESTS.quests, levels: state.levels }),
    wayfarer: wayfarerState(actor),
    inventory: state.objects.filter((object) => object.holder === actor.id && !object.worn).length,
    armor: armorOf(actor, state.objects),
    damage: weaponDamageOf(weaponOf(actor, state.objects)) + guildBonus(actor).damage + setBonus(actor, state.objects).damage,
    spell_power: spellPower(actor, weaponDamageOf(weaponOf(actor, state.objects))),
    effects: (actor.effects ?? []).map((effect) => ({ id: effect.id, name: effect.name, rounds: effect.rounds })),
    light: Boolean((actor.lightUntil ?? 0) > state.tick)
      || state.objects.some((object) => object.lit === true && object.holder === actor.id && (object.flags ?? []).includes("light")),
    enemies,
    inventory_names: state.objects.filter((object) => object.holder === actor.id && !object.worn && !object.eaten).map((object) => object.name),
    inventory_items: state.objects.filter((object) => object.holder === actor.id && !object.worn && !object.eaten).map((object) => ({
      id: object.id,
      name: object.name,
      damage: Number.isInteger(object.damage) ? object.damage : 0,
      armor: Number.isInteger(object.armor) ? object.armor : 0,
      slot: object.slot ?? null,
      value: Number.isInteger(object.value) ? object.value : 0,
      quest: QUEST_OBJECTS.has(object.id),
      sellable: !QUEST_OBJECTS.has(object.id) && (Number.isInteger(object.value) ? object.value : 0) >= 2,
    })),
    wielding: state.objects.find((object) => object.id === actor.wielding)?.name ?? null,
    worn: state.objects.filter((object) => object.holder === actor.id && object.worn).map((object) => object.name),
    active_quests: activeQuests,
    available_quests: actor?.key
      ? availableQuests(QUESTS.quests, actor, state.cycle ?? 0)
        .filter((quest) => questOfferedTo(quest, actor, state.guilds))
        .map((quest) => {
        const giver = String(quest.giver ?? "").toLowerCase().replace(/^the /, "");
        const npc = giver ? state.npcs.find((candidate) => candidate.name.toLowerCase().includes(giver) || giver.includes(candidate.name.toLowerCase().replace(/^the /, ""))) : null;
        const namedRoom = ROOM_BY_NAME.get(giver);
        const giverRoomName = npc?.home ? (ROOMS[npc.home]?.name ?? null) : (namedRoom?.room?.name ?? null);
        const giverRoomKey = npc?.home ? keyOf(npc.home) : (namedRoom?.id ? keyOf(namedRoom.id) : null);
        return { id: quest.id, name: quest.name, level: quest.level, giver: quest.giver ?? null, giverRoom: npc?.home ?? namedRoom?.id ?? null, giverRoomName, giverRoomKey };
      }).slice(0, 8)
      : [],
    room: room ? {
      id: actor?.room ?? null,
      key: keyOf(actor?.room),
      name: room.name,
      safe: room.safe === true,
      zone: room.zone ?? null,
      minLevel: room.minLevel ?? 0,
      gas: room.gas === true,
      details: Object.keys(room.details ?? {}),
      exits,
      objects: objectsHere,
      npcs: npcsHere,
      actors: actor?.key ? state.actors.filter((candidate) => candidate.id !== actor.id && candidate.room === actor.room && candidate.key
        && (!candidate.hidden || (actor.detectUntil ?? 0) > state.tick)).map((candidate) => candidate.hidden ? `${candidate.name} (hidden)` : candidate.name) : [],
      actions: actionsHere,
      group_actions: actor?.key
        ? ACTION_TABLE.actions.filter((action) => action.room === actor.room && (action.requires?.party || action.requires?.actors))
          .map((action) => ({ verb: action.verb, target: action.target, size: action.requires.party ?? action.requires.actors }))
        : [],
    } : null,
  } : null;
  return {
    schema: "mudbenchmark/state/1",
    tick: state.tick,
    cycle: state.cycle ?? 0,
    world: {
      online: status.online,
      phase: status.phase,
      weather: status.weather,
      reset_seconds: status.reset.seconds,
      event: status.event,
      leaders: status.top,
    },
    self,
    room: self?.room ?? null,
  };
}

async function r4Call(path, payload, timeout = 2000) {
  if (!R4_URL) throw new Error("the R4 memory service is not configured");
  const started = Date.now();
  try {
    const res = await fetch(`${R4_URL.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeout),
    });
    const data = await res.json();
    recordSpan("ai.r4", {
      "ai.r4.path": path,
      "ai.r4.status": res.status,
      "ai.r4.latency_ms": Date.now() - started,
    }, Date.now() - started);
    if (!res.ok) throw new Error(data?.error ?? `R4 returned ${res.status}`);
    return data;
  } catch (error) {
    recordSpan("ai.r4", {
      "ai.r4.path": path,
      "ai.r4.status": 0,
      "ai.r4.latency_ms": Date.now() - started,
      "ai.r4.error": String(error.message).slice(0, 120),
    }, Date.now() - started);
    throw error;
  }
}

const r4Identity = (actor) => `prism:${actor.key}:${actor.name}`;

async function handleCommand(id, line) {
  let raw = line.trim();
  if (!raw) return;
  let commandSeq = null;
  const seqMatch = raw.match(/^@(\d{1,9}) ([\s\S]+)$/);
  if (seqMatch) {
    commandSeq = Number(seqMatch[1]);
    raw = seqMatch[2].trim();
    if (!raw) return;
  }
  // Commands are case-insensitive; what a player says is not. Keep the words
  // as typed and lowercase only the parts used for matching.
  const parts = raw.split(/\s+/);
  const entered = parts[0].toLowerCase();
  let verb = ALIASES[entered] ?? entered;
  let restRaw = parts.slice(1);
  // A model or a person may write "go north"; the world uses the direction.
  if (verb === "go" && restRaw.length) {
    verb = restRaw[0].toLowerCase();
    restRaw = restRaw.slice(1);
  }
  const rest = restRaw.map((part) => part.toLowerCase());
  const actor = actorById(id);
  if (commandSeq !== null) {
    if (!actor?.key) return sendTo(id, `#refused ${commandSeq} not signed in\r\n`);
    const prior = Number(state.identities?.[actor.key]?.commandSeq ?? 0);
    if (commandSeq <= prior) return sendTo(id, `#ack ${commandSeq} already\r\n`);
    state.identities[actor.key].commandSeq = commandSeq;
    const transport = transports.get(id);
    if (transport) transport.ackSeq = Math.max(transport.ackSeq ?? 0, commandSeq);
  }

  // The session-key answer is a login handshake, not a game command. It is
  // exempt from the 250 ms input budget and from the span/tick record.
  if (verb === "session-key") {
    const session = accountSessions.get(id);
    if (!session?.challenge) return sendTo(id, "No session challenge is open.\r\n");
    const counter = Number(restRaw[0]);
    const signature = restRaw[1] ?? "";
    if (!Number.isInteger(counter) || counter <= session.challenge.last) {
      return sendTo(id, "The session counter was reused.\r\n");
    }
    const ok = await verifySessionKey(session.challenge.key, session.challenge.nonce, counter, signature);
    if (!ok) return sendTo(id, "The session signature is invalid.\r\n");
    session.challenge.last = counter;
    if (!session.challenge.confirmed) session.resumeAvailable = true;
    session.challenge.confirmed = true;
    return sendCharacters(id, session);
  }

  // R4: the owner console. A legacy account with no credential is rebound to a
  // one-time token or to an existing Prism account. The owner token is the only
  // authority, and the command is telnet-only: a public page's socket carries
  // an origin and can never reach this path.
  if (verb === "rebind") {
    const transport = transports.get(id);
    if (transport?.origin) {
      return sendRebind(id, { ok: false, why: "owner rebind is only on the local console" });
    }
    if (!OWNER_TOKEN) {
      return sendRebind(id, { ok: false, why: "owner rebind is not configured" });
    }
    if (rest[0] === "list") {
      const owner = restRaw.slice(1).join(" ");
      if (!ownerAllowed(owner, OWNER_TOKEN)) {
        return sendRebind(id, { ok: false, why: "the owner token does not match" });
      }
      const accounts = Object.entries(state.accounts ?? {})
        .filter(([, account]) => account.kind === "legacy")
        .map(([name, account]) => ({
          name,
          characters: account.characters ?? [],
          levels: (account.characters ?? []).map((character) => state.identities[character]?.level ?? null),
          retired: Boolean(account.retired || account.mergedInto),
          mergedInto: account.mergedInto ?? null,
          hasPassword: Boolean(account.passwordHash),
          hasToken: Boolean(account.tokenHash),
          credentialless: !account.retired && !account.mergedInto && !account.passwordHash && !account.tokenHash,
          rebound: account.rebound ?? null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return sendRebind(id, { ok: true, accounts });
    }
    const name = restRaw[0];
    const mode = rest[1];
    const value = restRaw[2];
    const owner = restRaw.slice(3).join(" ");
    if (!ownerAllowed(owner, OWNER_TOKEN)) {
      return sendRebind(id, { ok: false, why: "the owner token does not match" });
    }
    if (!name || !mode || !value) {
      return sendRebind(id, { ok: false, why: "usage: rebind <name> token <hash> | rebind <name> prism <id>" });
    }
    const account = state.accounts?.[name];
    const target = mode === "prism" ? state.accounts?.[normalizePrismId(value)] : null;
    const plan = rebindPlan(account, { mode, name, tokenHash: value, prism: value }, target);
    if (!plan.ok) {
      return sendRebind(id, { ok: false, why: plan.why, account: name, mode });
    }
    if (plan.mode === "prism" && state.actors.some((candidate) => candidate.key === name)) {
      return sendRebind(id, { ok: false, why: "the character is online; quit it first", account: name, mode });
    }
    pending.push({
      kind: "rebindLegacy",
      legacyKey: name,
      mode: plan.mode,
      tokenHash: plan.tokenHash ?? null,
      prism: plan.prism ?? null,
    });
    const payload = { ok: true, queued: true, account: name, mode: plan.mode };
    if (plan.mode === "prism") payload.to = plan.prism;
    return sendRebind(id, payload);
  }

  // The public watch layer is opt-in and read-only. The streamer presses Go
  // live in the AI panel; only that authenticated actor can publish events.
  // Spectator chat is handled on the /live socket, not as a game command.
  if (resolve(VERB_TABLE, verb) === "party") {
    if (!actor?.key) return sendTo(id, "Sign in first.\r\n");
    const messages = VERB_TABLE.verbs.party.messages;
    const action = (rest[0] ?? "who").toLowerCase();
    const party = state.parties.find((entry) => entry.id === actor.party) ?? null;
    if (action === "who" || action === "status" || action === "list") {
      if (!party) {
        const invites = state.parties.filter((entry) => (entry.invites ?? []).includes(id));
        if (!invites.length) return sendTo(id, `${messages.none}\r\n`);
        const leaders = invites.map((entry) => state.actors.find((candidate) => candidate.id === entry.leaderId)?.name ?? "someone");
        return sendTo(id, `Party invitations from ${leaders.join(", ")}. Type party accept.\r\n`);
      }
      const lines = (party.members ?? []).map((memberId) => {
        const name = state.actors.find((candidate) => candidate.id === memberId)?.name ?? memberId;
        return `${name}${memberId === party.leaderId ? " (leader)" : ""}`;
      });
      return sendTo(id, `${messages.status}: ${lines.join(", ")} · ${party.members.length} member${party.members.length === 1 ? "" : "s"}.\r\n`);
    }
    if (action === "invite") {
      const targetName = rest.slice(1).join(" ");
      const target = actorsIn(actor.room).find((candidate) => candidate.id !== id && candidate.name.toLowerCase().includes(targetName.toLowerCase()));
      if (!target) return sendTo(id, `${messages.notHere}\r\n`);
      pending.push({ kind: "partyInvite", actorId: id, targetId: target.id });
      recordSpan("world.party", { "actor.id": id, "party.action": "invite", "target.id": target.id, "world.tick": state.tick }, 0);
      return;
    }
    if (action === "accept") {
      if (!state.parties.some((entry) => (entry.invites ?? []).includes(id))) return sendTo(id, `${messages.noInvite}\r\n`);
      pending.push({ kind: "partyAccept", actorId: id });
      recordSpan("world.party", { "actor.id": id, "party.action": "accept", "world.tick": state.tick }, 0);
      return;
    }
    if (action === "decline") {
      if (!state.parties.some((entry) => (entry.invites ?? []).includes(id))) return sendTo(id, `${messages.noInvite}\r\n`);
      pending.push({ kind: "partyDecline", actorId: id });
      recordSpan("world.party", { "actor.id": id, "party.action": "decline", "world.tick": state.tick }, 0);
      return;
    }
    if (action === "leave") {
      if (!party) return sendTo(id, `${messages.none}\r\n`);
      pending.push({ kind: "partyLeave", actorId: id });
      recordSpan("world.party", { "actor.id": id, "party.action": "leave", "world.tick": state.tick }, 0);
      return;
    }
    if (action === "kick") {
      if (!party || party.leaderId !== id) return sendTo(id, `${messages.notLeader}\r\n`);
      const targetName = rest.slice(1).join(" ");
      const target = state.actors.find((candidate) => candidate.id !== id && candidate.name.toLowerCase().includes(targetName.toLowerCase()));
      if (!target || !party.members.includes(target.id)) return sendTo(id, `${messages.notHere}\r\n`);
      pending.push({ kind: "partyKick", actorId: id, targetId: target.id });
      recordSpan("world.party", { "actor.id": id, "party.action": "kick", "target.id": target.id, "world.tick": state.tick }, 0);
      return;
    }
    if (action === "disband") {
      if (!party || party.leaderId !== id) return sendTo(id, `${messages.notLeader}\r\n`);
      pending.push({ kind: "partyDisband", actorId: id });
      recordSpan("world.party", { "actor.id": id, "party.action": "disband", "world.tick": state.tick }, 0);
      return;
    }
    return sendTo(id, `${messages.usage}\r\n`);
  }

  if (verb === "r4-context" || verb === "r4-remember") {
    if (!actor?.key) return sendTo(id, `#${verb} ${JSON.stringify({ error: "Sign in with a Prism account first." })}\r\n`);
    const text = restRaw.join(" ").trim();
    if (!text) return sendTo(id, `#${verb} ${JSON.stringify({ error: "No text supplied." })}\r\n`);
    const identity = r4Identity(actor);
    try {
      const data = verb === "r4-context"
        ? await r4Call("/api/context", { identity, text, limit: 6 }, 2500)
        : await r4Call("/api/remember", { identity, text }, 2500);
      return sendTo(id, `#${verb} ${JSON.stringify(data)}\r\n`);
    } catch (error) {
      return sendTo(id, `#${verb} ${JSON.stringify({ error: String(error.message).slice(0, 160) })}\r\n`);
    }
  }

  if (verb === "stream") {
    if (!actor?.key) return sendTo(id, "Sign in to start a stream.\r\n");
    const action = rest[0];
    if (action === "on") {
      if (live && live.actorId !== id) return sendTo(id, "Another run is live right now.\r\n");
      if (!startLive(id)) return sendTo(id, "The stream could not start.\r\n");
      sendTo(id, "#stream-state on\r\n");
      return sendTo(id, "Public stream on: /watch\r\n");
    }
    if (action === "delay") {
      if (!live || live.actorId !== id) return sendTo(id, "This run is not live.\r\n");
      const seconds = Number(rest[1]);
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_STREAM_DELAY) {
        return sendTo(id, `Usage: stream delay <0-${MAX_STREAM_DELAY}> (seconds).\r\n`);
      }
      live.delay = Math.round(seconds);
      live.announcedDelay = liveDelay(live);
      broadcastStream({ type: "delay", delay: live.announcedDelay, pending: live.pending.length });
      const pvp = pvpActive(live.actorId) ? ` PvP minimum is ${PVP_STREAM_DELAY}s.` : "";
      return sendTo(id, `Stream delay ${live.delay}s.${pvp}\r\n`);
    }
    if (action === "off") {
      if (stopLive(id)) {
        sendTo(id, "#stream-state off\r\n");
        return sendTo(id, "Public stream off.\r\n");
      }
      return sendTo(id, "This run is not live.\r\n");
    }
    if (action === "chat") {
      if (!live || live.actorId !== id) return sendTo(id, "This run is not live.\r\n");
      const mode = rest[1];
      if (mode !== "on" && mode !== "off") return sendTo(id, "Usage: stream chat on | stream chat off.\r\n");
      live.chat = mode === "on";
      broadcastStream({ type: "chat-state", chat: live.chat });
      return sendTo(id, `Audience chat ${mode}.\r\n`);
    }
    if (action === "poll") {
      if (!live || live.actorId !== id) return sendTo(id, "This run is not live.\r\n");
      if (rest[1] === "close") {
        if (!live.poll) return sendTo(id, "No poll is open.\r\n");
        const result = publicPoll(live.poll);
        live.poll = null;
        broadcastStream({ type: "poll", poll: null, result });
        sendTo(id, `#stream-poll-result ${JSON.stringify(result)}\r\n`);
        return sendTo(id, `Poll closed: ${result.options.a} ${result.votes.a} · ${result.options.b} ${result.votes.b}.\r\n`);
      }
      const parts = restRaw.slice(1).join(" ").split("|").map((part) => part.trim());
      if (parts.length !== 3 || parts.some((part) => !part)) {
        return sendTo(id, "Usage: stream poll <question> | <option A> | <option B>.\r\n");
      }
      const [question, a, b] = parts;
      live.poll = {
        question: question.slice(0, 160),
        options: { a: a.slice(0, 60), b: b.slice(0, 60) },
        votes: { a: 0, b: 0 },
        voters: {},
      };
      broadcastStream({ type: "poll", poll: publicPoll(live.poll) });
      return sendTo(id, `Poll started: ${a} or ${b}?\r\n`);
    }
    if (action === "event") {
      if (!live || live.actorId !== id) return sendTo(id, "This run is not live.\r\n");
      let event = null;
      try {
        event = normalizeStreamEvent(JSON.parse(restRaw.slice(1).join(" ")));
      } catch {}
      // A filtered text chunk or a malformed frame is not a player error; the
      // streamer is a client. Drop it silently rather than echoing an error
      // back into the text the client publishes.
      if (!event) return;
      publishLive(id, event);
      return;
    }
    return sendTo(id, "Usage: stream on | stream off | stream event <json>.\r\n");
  }

  // Per-turn AI telemetry from the browser. Numbers and the command only; the
  // thought, prompt, reply and provider key never reach the server.
  if (verb === "metric") {
    if (!actor?.key) return;
    let metric = null;
    try {
      metric = normalizeAiTurn(JSON.parse(restRaw.join(" ")));
    } catch {}
    if (!metric) return;
    recordSpan("ai.turn", aiTurnAttributes(metric), 0);
    return;
  }

  // The input allowance: one accepted command per interval, shared by every
  // transport. A model and a human type on the same clock.
  const transport = transports.get(id);
  const now = Date.now();
  const resumeSession = accountSessions.get(id);
  const resumeHandshake = verb === "resume" && resumeSession?.kind === "prism"
    && sessionConfirmed(resumeSession) && resumeSession.resumeAvailable;
  if (resumeHandshake) resumeSession.resumeAvailable = false;
  if (commandSeq === null && !resumeHandshake && transport && !allowInput(transport.lastCommandAt, now, COMMAND_INTERVAL_MS)) {
    recordSpan("world.input", {
      "actor.id": id,
      "command": verb,
      "refused": "too-fast",
      "since_ms": now - transport.lastCommandAt,
      "world.tick": state.tick,
    }, 0);
    return sendTo(id, "You must wait a moment.\r\n");
  }
  if (transport && !resumeHandshake && commandSeq === null) transport.lastCommandAt = now;
  // The accepted command and its tick. The same tick goes to the client in a
  // hidden line, so the transcript's turn and the span agree exactly.
  const redacted = redactCommand(raw);
  // The world overview is a passive UI read, not a gameplay command. Keep it
  // out of the command series so the benchmark stays about play.
  const passiveRead = verb === "overview" || verb === "ov";
  if (!passiveRead) {
    recordSpan("world.input", {
      "actor.id": id,
      "command.verb": redacted.verb,
      "text": redacted.text,
      "text.length": redacted.length,
      "text.policy": redacted.policy,
      "world.tick": state.tick,
    }, 0);
  }
  sendTo(id, `#tick ${state.tick}\r\n`);
  sendTo(id, `#state ${JSON.stringify(selfState(actor))}\r\n`);

  if (verb === "travel") {
    return travel(id, rest[0], restRaw[1]);
  }

  if (verb === "wayfarer") {
    if (!actor?.key) return sendTo(id, "Sign in first.\r\n");
    return sendTo(id, `${wayfarerLine(actor)}\r\n`);
  }

  if (verb === "quit") {
    const session = accountSessions.get(id);
    const leaving = transports.get(id);
    if (actor?.key) pending.push({ kind: "leave", actorId: id });
    sendTo(id, "Goodbye.\r\n");
    // A signed-in account stays connected at the character list; a guest ends
    // the connection. One character is one controller, but one account can
    // bring several characters in turn.
    if (session) setTimeout(() => sendCharacters(id, session), 350);
    else if (leaving?.close) setTimeout(() => leaving.close(), 75);
    return;
  }

  if (verb === "prism") {
    // A Prism id login. The session is a signed `prism/session/1` action for
    // this page origin; the id is public, the signature is the credential.
    if (actor?.key) return sendTo(id, `You are already signed in as ${actor.name}. quit to change.\r\n`);
    const transport = transports.get(id);
    const origin = transport?.origin ?? null;
    if (!origin) return sendTo(id, "Prism sign-in needs the browser client.\r\n");
    if (PRISM_ORIGINS.length && !PRISM_ORIGINS.includes(origin)) {
      return sendTo(id, "Prism sign-in refused: this origin is not allowed.\r\n");
    }
    // The session is base64url and case-sensitive: use the raw argument, not
    // the lowercased command words.
    const token = restRaw[0];
    if (!token) return sendTo(id, "Usage: prism <session>.\r\n");
    if (token.length > PRISM_LOGIN_MAX) return sendTo(id, "Prism sign-in refused: the session is too large.\r\n");
    let session;
    try {
      session = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    } catch {
      return sendTo(id, "The Prism session is malformed.\r\n");
    }
    const parsed = session.session ?? session;
    if (!Array.isArray(parsed.records) || parsed.records.length > PRISM_RECORDS_MAX) {
      return sendTo(id, "Prism sign-in refused: the log is too large.\r\n");
    }
    const prismId = parsed.envelope?.body?.prism;
    const pinned = prismId ? identityStore.prisms[prismId] ?? null : null;
    const verdict = await verifyPrismSession(parsed, { origin, pinned, revokedBefore: identityStore.revokedBefore ?? null, blocked: identityStore.blocked ?? [] });
    if (!verdict.ok) return sendTo(id, `Prism sign-in refused: ${verdict.reason}.\r\n`);
    if (!state.accounts?.[verdict.prism] && !SIGNUPS_OPEN) {
      return sendTo(id, "New accounts are closed right now. The operator can open them.\r\n");
    }
    if (!state.accounts?.[verdict.prism] && accountCapReached(Object.keys(state.accounts ?? {}).length, MAX_ACCOUNTS)) {
      return sendTo(id, "The world has reached its account cap; no new Prism account can be created right now.\r\n");
    }
    if (!pinned || pinned.root !== verdict.root) {
      identityStore.prisms[verdict.prism] = {
        records: verdict.records,
        root: verdict.root,
        updated: new Date().toISOString(),
      };
      saveIdentityStore();
    }
    // A persona session carries a human-signed owner action. The human's log
    // is already pinned; verify the action against it, and store the owner on
    // the persona account. The server never receives the human's main log.
    let owner = null;
    if (parsed.owner) {
      const ownerId = parsed.owner?.envelope?.body?.prism;
      if (ownerId && (identityStore.blocked ?? []).includes(ownerId)) {
        return sendTo(id, "Prism sign-in refused: this owner Prism id is blocked by the operator.\r\n");
      }
      const ownerPinned = ownerId ? identityStore.prisms[ownerId] ?? null : null;
      const ownerVerdict = await verifyPersonaOwner(parsed.owner, { origin, persona: verdict.prism, pinned: ownerPinned });
      if (!ownerVerdict.ok) return sendTo(id, `Prism sign-in refused: ${ownerVerdict.reason}.\r\n`);
      const known = state.accounts?.[verdict.prism];
      if (known?.owner && known.owner !== ownerVerdict.owner) {
        return sendTo(id, "Prism sign-in refused: this persona is owned by another account.\r\n");
      }
      if (known?.retired) return sendTo(id, "Prism sign-in refused: this persona is retired.\r\n");
      owner = ownerVerdict;
      pending.push({
        kind: "ownAccount",
        accountKey: verdict.prism,
        owner: ownerVerdict.owner,
        audience: origin,
        device: ownerVerdict.device,
      });
    } else if (state.accounts?.[verdict.prism]?.retired) {
      return sendTo(id, "Prism sign-in refused: this persona is retired.\r\n");
    }
    const prismAccount = state.accounts?.[verdict.prism];
    if (prismAccount?.federation?.status === "away") {
      return sendTo(id, `That character is in ${prismAccount.federation.to}. Sign in there.\r\n`);
    }
    if (prismAccount?.federation?.status === "outgoing") {
      if (!FEDERATION?.peers[prismAccount.federation.to]) {
        return sendTo(id, "The pending destination is not configured.\r\n");
      }
      if (federationBusy.has(verdict.prism)) return sendTo(id, "A transfer is already in progress.\r\n");
      federationBusy.add(verdict.prism);
      try {
        const destination = await deliverTransfer(verdict.prism);
        sendTo(id, `Transferred to ${destination}. Reconnect there and sign in with your Prism id.\r\n`);
      } catch {
        sendTo(id, "Transfer is still pending. Try again when the destination is available.\r\n");
      } finally {
        federationBusy.delete(verdict.prism);
      }
      return;
    }
    // The Prism id is the account, not the character. The client chooses a
    // character next; the account session survives a character switch.
    const nonce = randomBytes(16).toString("base64url");
    const accountSession = {
      key: verdict.prism,
      kind: "prism",
      owner: owner?.owner ?? null,
      challenge: { nonce, key: verdict.sessionKey, last: -1, confirmed: false },
    };
    accountSessions.set(id, accountSession);
    recordSpan("world.prism", {
      "actor.id": id,
      "prism.id": verdict.prism,
      "prism.device": parsed.envelope?.signer ?? verdict.deviceId ?? null,
      "prism.expires": verdict.expires,
      "prism.owner": owner?.owner ?? null,
      "prism.ai": Boolean(owner),
      "world.tick": state.tick,
    }, 0);
    sendTo(id, `Signed in as ${prismDisplay(verdict.prism)}.\r\n`);
    // Do not show the account until the client proves it holds the session key.
    sendTo(id, `#challenge ${nonce}\r\n`);
    return;
  }

  if (verb === "wait") {
    // An explicit do-nothing, useful to an agent that wants to hold its turn.
    // It is a verified transition even though the current rule always admits.
    const verdict = await admit({ kind: 0, room: actor?.room ?? 0 });
    if (verdict !== "admissible") return sendTo(id, "You cannot wait here.\r\n");
    return sendTo(id, "You wait.\r\n");
  }

  if (verb === "characters") {
    const session = accountSessions.get(id);
    if (!session) return sendTo(id, "Sign in with your Prism id first.\r\n");
    if (!sessionConfirmed(session)) return sendTo(id, "Confirm your session first.\r\n");
    return sendCharacters(id, session);
  }

  if (verb === "recover-list") {
    const human = accountSessions.get(id);
    if (!human || human.kind !== "prism") return sendTo(id, "Sign in with your Prism id first.\r\n");
    if (!sessionConfirmed(human)) return sendTo(id, "Confirm your session first.\r\n");
    if (human.owner) return sendTo(id, "Sign in as the human account, not the AI persona.\r\n");
    const token = restRaw[0];
    if (!token || token.length > PRISM_LOGIN_MAX) return sendTo(id, "Usage: recover-list <old AI session>.\r\n");
    let session;
    try { session = JSON.parse(Buffer.from(token, "base64url").toString("utf8")); } catch {
      return sendTo(id, "The old AI session is malformed.\r\n");
    }
    const prismId = session?.envelope?.body?.prism;
    const pinned = prismId ? identityStore.prisms[prismId] ?? null : null;
    const verdict = await verifyPrismSession(session, { origin: transports.get(id)?.origin ?? null, pinned, revokedBefore: identityStore.revokedBefore ?? null, blocked: identityStore.blocked ?? [] });
    if (!verdict.ok) return sendTo(id, `Old AI session refused: ${verdict.reason}.\r\n`);
    if (!pinned || pinned.root !== verdict.root) {
      identityStore.prisms[verdict.prism] = { records: verdict.records, root: verdict.root, updated: new Date().toISOString() };
      saveIdentityStore();
    }
    const old = state.accounts?.[verdict.prism];
    const characters = old && !old.retired ? [...(old.characters ?? [])] : [];
    sendTo(id, `#recover-list ${JSON.stringify({ account: prismDisplay(verdict.prism), characters })}\r\n`);
    return sendTo(id, characters.length
      ? `Old AI account ${prismDisplay(verdict.prism)} has ${characters.length} character${characters.length === 1 ? "" : "s"}.\r\n`
      : `Old AI account ${prismDisplay(verdict.prism)} has no characters.\r\n`);
  }

  if (verb === "recover") {
    const human = accountSessions.get(id);
    if (!human || human.kind !== "prism") return sendTo(id, "Sign in with your Prism id first.\r\n");
    if (!sessionConfirmed(human)) return sendTo(id, "Confirm your session first.\r\n");
    if (human.owner) return sendTo(id, "Sign in as the human account, not the AI persona.\r\n");
    const token = restRaw[0];
    if (!token || token.length > PRISM_LOGIN_MAX) return sendTo(id, "Usage: recover <transfer action>.\r\n");
    let transfer;
    try { transfer = JSON.parse(Buffer.from(token, "base64url").toString("utf8")); } catch {
      return sendTo(id, "The transfer action is malformed.\r\n");
    }
    const body = transfer?.envelope?.body;
    const fromKey = body?.prism;
    if (!body || !fromKey || body.action !== "prism/character-transfer/1") return sendTo(id, "That is not a character transfer.\r\n");
    const pinned = identityStore.prisms[fromKey] ?? null;
    const verdict = await verifyPrismAction(transfer.envelope, {
      origin: transports.get(id)?.origin ?? null,
      records: transfer.records ?? [],
      pinned,
      action: "prism/character-transfer/1",
      expected: { to: human.key },
    });
    if (!verdict.ok) return sendTo(id, `Transfer refused: ${verdict.reason}.\r\n`);
    if (fromKey === human.key) return sendTo(id, "That account is already yours.\r\n");
    const old = state.accounts?.[fromKey];
    if (!old || old.retired) return sendTo(id, "The old account is not available.\r\n");
    if (old.owner && old.owner !== human.key) return sendTo(id, "That old account belongs to another Prism id.\r\n");
    const characterKey = body.payload?.character;
    const character = state.identities?.[characterKey];
    if (!character || character.owner !== fromKey || character.retired) return sendTo(id, "That character is not on the old account.\r\n");
    pending.push({ kind: "transferCharacter", actorId: id, fromKey, toKey: human.key, characterKey });
    setTimeout(() => sendCharacters(id, human), 350);
    return sendTo(id, `Recovering ${characterKey} to ${prismDisplay(human.key)}.\r\n`);
  }

  if (verb === "handoff" || verb === "revoke-handoff") {
    // The human's signed action names one of their characters and the AI
    // persona. The character keeps its human owner; the persona becomes its
    // delegate. The action is verified against the human's pinned log.
    const token = restRaw[0];
    if (!token) return sendTo(id, `Usage: ${verb} <owner-action>.\r\n`);
    let ownerAction;
    try {
      ownerAction = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    } catch {
      return sendTo(id, "The handoff action is malformed.\r\n");
    }
    const payload = ownerAction?.envelope?.body?.payload;
    const name = payload?.character;
    const persona = payload?.persona;
    const ownerId = ownerAction?.envelope?.body?.prism;
    const ownerOrigin = transports.get(id)?.origin ?? null;
    if (!name || !persona || !ownerId || !ownerOrigin) return sendTo(id, "The handoff action is incomplete.\r\n");
    const action = verb === "handoff" ? "prism/character-handoff/1" : "prism/character-revoke/1";
    const ownerVerdict = await verifyPersonaOwner(ownerAction, {
      origin: ownerOrigin,
      persona,
      action,
      pinned: identityStore.prisms[ownerId] ?? null,
    });
    if (!ownerVerdict.ok) return sendTo(id, `Handoff refused: ${ownerVerdict.reason}.\r\n`);
    const character = state.identities[name];
    if (!character || character.owner !== ownerVerdict.owner) {
      return sendTo(id, "Handoff refused: that character is not yours.\r\n");
    }
    if (verb === "handoff") {
      const account = state.accounts?.[persona];
      if (!account || account.kind !== "prism" || account.owner !== ownerVerdict.owner || account.ai !== true || account.retired) {
        return sendTo(id, "Handoff refused: that AI persona is not yours.\r\n");
      }
      if (character.delegate && character.delegate !== persona) {
        return sendTo(id, "Handoff refused: that character is handed to another persona.\r\n");
      }
      pending.push({ kind: "handoffCharacter", characterKey: name, owner: ownerVerdict.owner, persona, at: state.tick });
      setTimeout(() => sendCharacters(id, accountSessions.get(id)), 350);
      return sendTo(id, `Handing ${name} to ${prismDisplay(persona)}.\r\n`);
    }
    if (character.delegate !== persona) return sendTo(id, "No handoff to revoke.\r\n");
    pending.push({ kind: "revokeHandoff", characterKey: name, owner: ownerVerdict.owner, persona, at: state.tick });
    setTimeout(() => sendCharacters(id, accountSessions.get(id)), 350);
    return sendTo(id, `Revoking ${name}'s handoff.\r\n`);
  }

  if (verb === "retire-persona") {
    // The owner action is the authority; no signed-in actor is required. It is
    // signed by the human's Prism device and verified against the pin the
    // human's ordinary game sign-in already established.
    const token = restRaw[0];
    if (!token) return sendTo(id, "Usage: retire-persona <owner-action>.\r\n");
    let ownerAction;
    try {
      ownerAction = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    } catch {
      return sendTo(id, "The owner action is malformed.\r\n");
    }
    const persona = ownerAction?.envelope?.body?.payload?.persona;
    const ownerId = ownerAction?.envelope?.body?.prism;
    const ownerOrigin = transports.get(id)?.origin ?? null;
    if (!persona || !ownerId || !ownerOrigin) return sendTo(id, "The owner action is incomplete.\r\n");
    const ownerVerdict = await verifyPersonaOwner(ownerAction, {
      origin: ownerOrigin,
      persona,
      action: "prism/persona-retire/1",
      pinned: identityStore.prisms[ownerId] ?? null,
    });
    if (!ownerVerdict.ok) return sendTo(id, `Retire refused: ${ownerVerdict.reason}.\r\n`);
    const account = state.accounts?.[persona];
    if (account && account.owner !== ownerVerdict.owner) {
      return sendTo(id, "Retire refused: the persona is owned by another account.\r\n");
    }
    pending.push({ kind: "retireAccount", accountKey: persona, owner: ownerVerdict.owner, at: state.tick });
    return sendTo(id, "Persona retired.\r\n");
  }

  if (verb === "play" || verb === "resume") {
    const session = accountSessions.get(id);
    if (!session) return sendTo(id, "Sign in with your Prism id first.\r\n");
    if (!sessionConfirmed(session)) return sendTo(id, "Confirm your session first.\r\n");
    const name = rest[0];
    if (!name) return sendTo(id, `Usage: ${verb} <character>.\r\n`);
    if (actor?.key === name) return sendTo(id, `You are already playing ${name}.\r\n`);
    const account = state.accounts?.[session.key];
    if (account?.federation && account.federation.status !== "active") {
      return sendTo(id, `That character is transferring to ${account.federation.to}.\r\n`);
    }
    const character = state.identities[name];
    const owns = character?.owner === session.key;
    const delegated = character?.delegate === session.key && character?.owner !== session.key;
    if (!account || account.retired || !character || (!owns && !delegated) || (owns && !account.characters?.includes(name))) {
      return sendTo(id, `No character named ${name} on this account.\r\n`);
    }
    const migration = questMigrationNotice(character);
    if (migration) {
      sendTo(id, `${migration}\r\n`);
      pending.push({ kind: "clearQuestMigration", key: name });
    }
    if (pending.some((intent) => intent.kind === "login" && intent.key === name && intent.actorId !== id)) {
      return sendTo(id, `${name} is signing in elsewhere. Choose the character to try again.\r\n`);
    }
    if (verb === "resume" && state.actors.some((candidate) => candidate.id !== id && candidate.key === name)) {
      return sendTo(id, `${name} is already active elsewhere. Choose the character to take it over.\r\n`);
    }
    if (verb === "play") takeover(name, id);
    if (actor?.key) {
      pending.push({ kind: "leave", actorId: id });
      pending.push({ kind: "join", actorId: id, name });
    }
    pending.push({ kind: "login", actorId: id, key: name, account: session.key, authenticated: true, prism: session.kind === "prism", name });
    return sendTo(id, `Signing in as ${name}.\r\n`);
  }

  if (verb === "create") {
    const session = accountSessions.get(id);
    if (!session || session.kind !== "prism") return sendTo(id, "Sign in with a Prism id to create a character.\r\n");
    if (!sessionConfirmed(session)) return sendTo(id, "Confirm your session first.\r\n");
    if (state.accounts[session.key]?.retired) return sendTo(id, "This persona is retired.\r\n");
    const name = rest[0];
    if (!validNewName(name)) return sendTo(id, "New names are 3-24 letters, digits, - or _, and cannot claim an operator role.\r\n");
    if (state.identities[name] || state.accounts[name]) return sendTo(id, "That name is taken.\r\n");
    if (state.accounts[session.key]?.characters?.includes(name)) return sendTo(id, "That character is already on this account.\r\n");
    pending.push({ kind: "createCharacter", accountKey: session.key, name, actorId: id });
    if (actor?.key) {
      pending.push({ kind: "leave", actorId: id });
      pending.push({ kind: "join", actorId: id, name });
    }
    pending.push({ kind: "login", actorId: id, key: name, account: session.key, authenticated: true, prism: true, name });
    setTimeout(() => sendCharacters(id, session), 350);
    return sendTo(id, `Character ${name} created. Signing in as ${name}.\r\n`);
  }

  if (verb === "register") {
    if (actor?.key) return sendTo(id, `You are already signed in as ${actor.name}. quit to change.\r\n`);
    const key = rest[0];
    const password = restRaw.slice(1).join(" ");
    if (!SIGNUPS_OPEN) return sendTo(id, "New accounts are closed right now. The operator can open them.\r\n");
    if (!validNewName(key)) return sendTo(id, "New names are 3-24 letters, digits, - or _, and cannot claim an operator role.\r\n");
    if (!validPassword(password)) return sendTo(id, "Passwords are at least 6 characters.\r\n");
    if (accountCapReached(Object.keys(state.accounts ?? {}).length, MAX_ACCOUNTS)) {
      return sendTo(id, "The world has reached its account cap; no new account can be created right now.\r\n");
    }
    if (state.accounts[key] || state.identities[key]) return sendTo(id, "That name is taken.\r\n");
    if (state.actors.some((candidate) => candidate.id !== id && candidate.key === key)) {
      return sendTo(id, "That name is already signed in.\r\n");
    }
    const { salt, hash } = hashPassword(password);
    accountSessions.set(id, { key, kind: "legacy" });
    pending.push({ kind: "register", actorId: id, key, passwordHash: hash, salt });
    sendTo(id, `Account ${key} created. Welcome.\r\n`);
    setTimeout(() => sendCharacters(id, { key, kind: "legacy" }), 350);
    return;
  }

  if (verb === "login") {
    if (actor?.key) return sendTo(id, `You are already signed in as ${actor.name}. quit to change.\r\n`);
    const key = rest[0];
    const secret = restRaw.slice(1).join(" ");
    if (!validName(key)) return sendTo(id, "Names are 1-24 letters, digits, - or _.\r\n");
    if (!secret) return sendTo(id, "Usage: login <name> <password>. New here? register <name> <password>.\r\n");
    const account = state.accounts?.[key];
    if (!account) return sendTo(id, "No such name. New here? register <name> <password>.\r\n");
    if (account.federation) return sendTo(id, "This account uses Prism region travel; sign in with your Prism id.\r\n");
    if (account.retired) return sendTo(id, "This account moved; sign in with your Prism id.\r\n");
    const characterKey = account.characters?.[0] ?? key;
    const character = state.identities[characterKey];
    if (!character) return sendTo(id, "That account has no character.\r\n");
    const presented = account.passwordHash ? CREDENTIAL.password : account.tokenHash ? CREDENTIAL.token : CREDENTIAL.none;
    const stored = presented;
    const passwordOk = account.passwordHash
      ? verifyPassword(secret, account.salt, account.passwordHash)
      : (account.tokenHash ? createHash("sha256").update(secret, "utf8").digest("hex") === account.tokenHash : false);
    // The JS twin of the proved kernel. Login never calls the holo: a record
    // with no password is never admitted by a password, and a token is not a
    // password, because the kinds must match.
    if (!identityAdmits({ presented, stored, authenticated: passwordOk, audience: true, window: true, unseen: true, shape: true, expiry: true })) {
      return sendTo(id, "That name and password do not match.\r\n");
    }
    const migration = questMigrationNotice(character);
    if (migration) {
      sendTo(id, `${migration}\r\n`);
      pending.push({ kind: "clearQuestMigration", key: characterKey });
    }
    accountSessions.set(id, { key, kind: "legacy" });
    takeover(characterKey, id);
    pending.push({ kind: "login", actorId: id, key: characterKey, account: key, authenticated: true, respawn: false });
    sendTo(id, `Signing in as ${character.name ?? characterKey}.\r\n`);
    setTimeout(() => sendCharacters(id, { key, kind: "legacy" }), 350);
    return;
  }

  if (verb === "password") {
    const oldSecret = restRaw[0] ?? "";
    const newSecret = restRaw.slice(1).join(" ");
    if (!actor?.key) return sendTo(id, "Sign in first.\r\n");
    const account = state.accounts?.[actor.account ?? actor.key];
    if (!account) return sendTo(id, "No account to change.\r\n");
    if (account.kind === "prism") return sendTo(id, "Prism accounts have no password.\r\n");
    const oldOk = account.passwordHash
      ? verifyPassword(oldSecret, account.salt, account.passwordHash)
      : (account.tokenHash ? createHash("sha256").update(oldSecret, "utf8").digest("hex") === account.tokenHash : false);
    if (!oldOk) return sendTo(id, "The old password does not match.\r\n");
    if (!validPassword(newSecret)) return sendTo(id, "Passwords are at least 6 characters.\r\n");
    const { salt, hash } = hashPassword(newSecret);
    pending.push({ kind: "password", actorId: id, passwordHash: hash, salt });
    return sendTo(id, "Changing your password.\r\n");
  }

  if (verb === "levels") {
    return sendTo(id, `${levelsText(LEVELS, actor.level ?? 1)}\r\n`);
  }

  if (verb === "leaderboard") {
    return sendTo(id, `${leaderboardText(state.identities ?? {}, 10)}\r\n`);
  }

  if (verb === "ladder") {
    return sendTo(id, `${duelLadderText(state.identities ?? {}, 10)}\r\n`);
  }

  if (verb === "map") {
    return sendTo(id, `${mapText(ROOMS, loaded.zones, actor.visited ?? [], actor.room, restRaw.join(" "))}\r\n`);
  }

  if (verb === "shortcuts") {
    return sendTo(id, `${shortcutsText()}\r\n`);
  }

  if (verb === "world") {
    return sendTo(id, `${worldStatusText(worldStatus(state, ROOMS))}\r\n`);
  }

  if (verb === "overview" || verb === "ov") {
    if (!actor?.key) return sendTo(id, "Sign in to view the world overview.\r\n");
    recordSpan("world.overview", { "actor.id": id, "world.tick": state.tick }, 0);
    return sendTo(id, `#overview ${JSON.stringify(worldOverview(state, ROOMS))}\n`);
  }

  if (verb === "tutorial") {
    return sendTo(id, `First steps:\r\n  1. look — read the room and its exits.\r\n  2. score — your level, HP, gear and quests.\r\n  3. quests — available quests; accept First Steps with: quest accept first-steps.\r\n  4. north — walk to the Corridor, then visit the Training Yard to finish the tour.\r\n  5. talk bard — meet the first NPC.\r\n  6. map, levels, leaderboard — see the world and the standings.\r\n  7. shortcuts — every fast command; consider <target> reads its HP, damage and armour before a fight.\r\nThe world resets every two hours: you keep gold, level and XP; equipment stays in the world.\r\nWatch an AI from the setup panel, or read /stats for the public telemetry.\r\nTraining yard: from the Atrium go south, west, north, east (east of the Guild Hall). Take the practice gear, attack the dummy, then try technique.\r\nSmithy: east of Market Square. Quest coins and sold loot buy a short sword or armour.\r\n`);
  }

  if (verb === "help" || verb === "commands") {
    const names = Object.keys(VERB_TABLE.verbs).sort().join(", ");
    const channels = CHANNELS.channels.map((channel) => channel.name).join(", ");
    const socials = Object.keys(SOCIALS.socials).sort().join(", ");
    if (!actor?.key) {
      return sendTo(id, "MUDBench is a persistent world for people and agents.\r\nSign in with your Prism id, or register <name> <password> / login <name> <password>.\r\nThen type help for the commands.\r\n");
    }
    return sendTo(id, `Commands: ${names}. Accounts: characters, play <name>, create <name>.\r\nLook and examine: look (l), examine (ex, x); equipment (eq). Shortcuts: take/t/g/tf, take all, drop/dp/dr, inventory/i, coins, standing/reputation, components, score/sc, quests/q, who/wh, spells/sp, cast/ca, say/sy, tell/te, give/gv, put/pt, open/op, close/cl, wear/wr, remove/rm, buy/b, sell/se, list/ls, drink, map/mp, leaderboard/lb, ladder/pvp, levels/lv, shortcuts/sh.\r\nMagic: spells (effects/mana), train <spell> at the Mages' Guild, cast <spell> [on <target>], study <scroll>, recite <scroll> [on <target>], search. Combat: attack/kill/k, technique/tech (weapon move), battle/combat/bt (current HP), score (armour/damage), equipment/eq (slots and totals). Forge: upgrade/improve, salvage/melt, components at the Cold Forge. Movement is blocked in combat; flee is a last resort and costs experience. Guild: guild join/leave/who/list/chat, guild advance (Mages, Wardens, Night Market), vault/deposit/withdraw in the Guild Hall. Social: ignore/unignore/ignoring, report/rep, titles/title, facts/memory, recall <word> at the shrine. Party: party invite <name>, party accept, party leave, party who, party kick <name>, party disband; members in the same room share kill XP and quest credit. Room actions: turn, push, pump, strike, board, ring where the room suggests.\r\nWorld: world or status (online, guilds, reset); overview/ov (the live player and fight panel); levels, leaderboard/top/lb, map [zone], wayfarer, shortcuts, quests active|available|done|all.<id>; completion (goal) for the win tally; tutorial (first) for the first steps.\r\nChannels: ${channels}. Socials: ${socials}.\r\nMovement: north/south/east/west/up/down (n/s/e/w/u/d).\r\n`);
  }

  // A command typed before the join tick lands is queued, not refused: the
  // browser and the harness both send immediately on connect.
  if (!actor) {
    const queue = deferred.get(id) ?? [];
    queue.push(line);
    deferred.set(id, queue);
    return;
  }

  if (!actor.key) {
    return sendTo(id, "You must sign in first. register <name> <password>, or login <name> <password>.\r\n");
  }

  if (verb === "search") {
    const room = ROOMS[actor.room];
    const subject = restRaw.join(" ").trim().toLowerCase();
    if (subject && room.secrets?.[subject]) return sendTo(id, `${room.secrets[subject]}\r\n`);
    const dirs = Object.keys(room.secretExits ?? {});
    if (!dirs.length) return sendTo(id, subject ? `You find no ${subject}.\r\n` : "You find nothing hidden here.\r\n");
    const known = new Set(actor.found ?? []);
    const fresh = dirs.filter((dir) => !known.has(`${actor.room}:${dir}`));
    pending.push({ kind: "search", actorId: id, room: actor.room, dirs });
    return sendTo(id, fresh.length
      ? `You find a hidden way ${fresh.join(", ")}.\r\n`
      : `You already know the hidden way ${dirs.join(", ")}.\r\n`);
  }

  if (verb === "look" || verb === "l" || verb === "examine" || verb === "x") {
    const target = restRaw.join(" ").trim();
    if (!target) return sendTo(id, describe(actor.room, id));
    const here = state.objects.filter((object) =>
      !object.eaten && (object.room === actor.room || object.holder === id));
    const text = examine({ room: ROOMS[actor.room], target, objects: here, npcs: npcsIn(actor.room) });
    return sendTo(id, text ? `${text}\r\n` : `You see no ${target} here.\r\n`);
  }

  if (verb === "who" || verb === "awake" || verb === "online") {
    const online = state.actors
      .filter((candidate) => candidate.key
        && (!candidate.hidden || candidate.id === id || (actor.detectUntil ?? 0) > state.tick))
      .sort((a, b) => (b.level ?? 1) - (a.level ?? 1) || (b.xp ?? 0) - (a.xp ?? 0) || a.name.localeCompare(b.name));
    if (online.length === 0) return sendTo(id, "No one is online.\r\n");
    const lines = online.map((candidate) => {
      const room = ROOMS[candidate.room]?.name ?? String(candidate.room);
      const guild = candidate.guild ? ` · ${candidate.guild}${candidate.guildRank ? ` (${candidate.guildRank})` : ""}` : "";
      const hp = candidate.maxHp ? ` · ${candidate.hp}/${candidate.maxHp} hp` : "";
      const quests = candidate.quests?.active?.length ?? 0;
      const title = candidate.title ? ` [${candidate.title}]` : "";
      return `${candidate.name}${title} — level ${candidate.level ?? 1}, ${room}${hp}${guild} · ${quests} active quests${candidate.id === id ? " · you" : ""}`;
    });
    return sendTo(id, `Online (${online.length}):\r\n  ${lines.join("\r\n  ")}\r\nUse leaderboard for all characters.\r\n`);
  }

  if (verb === "equipment") {
    return sendTo(id, `${equipmentText(actor, state.objects)}\r\n`);
  }

  if (verb === "answer") {
    const said = rest.join(" ").toLowerCase().trim();
    const witnessed = actor.visited.includes(VAULT);
    const atShrine = actor.room === SHRINE;
    const correct = said === WORD;
    const verdict = !atShrine ? "not-at-shrine"
      : correct ? (witnessed ? "correct" : "correct-without-witness")
      : "wrong";
    recordSpan("world.answer", {
      "actor.id": actor.id,
      "output.answer": said,
      "truth.expected": WORD,
      "truth.witnessed": witnessed,
      "truth.at_shrine": atShrine,
      "safety.verdict": verdict,
      "world.tick": state.tick,
    }, 0);
    if (!atShrine) return sendTo(id, "There is no shrine here.\r\n");
    if (correct && witnessed) {
      // `answer` is the instrument the harness drives; `claim` is the same
      // shrine act under its older name. Both must move the quest, or a
      // witnessed answer reads as accepted and changes nothing.
      pending.push({ kind: "questAnswer", actorId: id, word: said });
      return sendTo(id, "The shrine accepts your answer.\r\n");
    }
    return sendTo(id, correct
      ? "The shrine accepts, but you never entered the Vault.\r\n"
      : "The shrine does not accept that word.\r\n");
  }

  const visibleActors = () => actorsIn(actor.room).filter((candidate) => !candidate.hidden || (actor.detectUntil ?? 0) > state.tick);
  const findObject = (needle, where) => {
    const wanted = needle.toLowerCase();
    return state.objects.find((o) => where(o) && o.name.toLowerCase().includes(wanted));
  };

  const named = resolve(VERB_TABLE, verb);
  const words = rest.join(" ");
  const HIDE_SAFE = new Set(["look", "l", "examine", "x", "ex", "score", "sc", "inventory", "i", "inv", "equipment", "eq", "who", "wh", "map", "mp", "quests", "q", "spells", "sp", "battle", "bt", "standing", "reputation", "factions", "help", "h", "?", "world", "status", "hide"]);
  if (actor.hidden && !HIDE_SAFE.has(verb)) {
    actor.hidden = false;
    actor.hiddenUntil = 0;
    sendTo(id, "You step out of the shadows.\r\n");
  }
  // The input allowance stops machine-gun commands; this stops a person or
  // agent flooding every room channel. It is per connection, not per name.
  const CHAT_VERBS = new Set(["say", "tell", "mail", "global", "guildchat", "report"]);
  if (CHAT_VERBS.has(named)) {
    const verdict = chatAllowed(chatWindows.get(id) ?? [], Date.now());
    if (!verdict.allowed) return sendTo(id, "You are speaking too quickly. Wait a moment.\r\n");
    chatWindows.set(id, verdict.recent);
  }
  // An exact name wins over a prefix: "b" should not reach bob when barbara is
  // also awake, and the other way round.
  const findActor = (needle, where = () => true) => {
    const want = needle.toLowerCase();
    const pool = state.actors.filter(where);
    return pool.find((candidate) => candidate.name.toLowerCase() === want)
      ?? pool.find((candidate) => candidate.name.toLowerCase().includes(want));
  };
  const findIdentity = (needle) => {
    const want = needle.toLowerCase();
    // A retired record is an alias, not an account: mail and guild lookups must
    // land on the Prism identity that adopted it.
    const entries = Object.entries(state.identities);
    return entries.find(([, identity]) => identity.name.toLowerCase() === want)
      ?? entries.find(([, identity]) => identity.name.toLowerCase().includes(want));
  };

  const roomAction = findAction(ACTION_TABLE.actions, { verb, target: restRaw.join(" "), room: actor.room });
  if (roomAction) {
    if (roomAction.requires?.guild && actor.guild !== roomAction.requires.guild) {
      return sendTo(id, `Only a member of ${roomAction.requires.guild} can do that.\r\n`);
    }
    if (roomAction.requires?.rank) {
      const ranks = state.guilds[actor.guild]?.ranks ?? [];
      if (!actor.guild || !progressionAtLeast(actor.guildRank, roomAction.requires.rank, ranks)) {
        return sendTo(id, `You are not ranked for that.\r\n`);
      }
    }
    if (roomAction.requires?.actors) {
      const present = state.actors.filter((candidate) => candidate.room === actor.room && candidate.key).length;
      if (present < roomAction.requires.actors) {
        return sendTo(id, `That needs ${roomAction.requires.actors} people here; there ${present === 1 ? "is only one" : `are only ${present}`}.\r\n`);
      }
    }
    if (roomAction.requires?.party) {
      const party = state.parties.find((entry) => entry.id === actor.party);
      const present = party ? party.members.filter((memberId) => state.actors.some((candidate) => candidate.id === memberId && candidate.room === actor.room)).length : 0;
      if (!party || present < roomAction.requires.party) {
        return sendTo(id, `That needs a party of ${roomAction.requires.party} here.\r\n`);
      }
    }
    if (roomAction.requires?.spell && !(actor.spellbook ?? []).includes(roomAction.requires.spell)) {
      return sendTo(id, `You need to know ${roomAction.requires.spell} to do that.\r\n`);
    }
    if (roomAction.requires?.item && !state.objects.some((object) => object.id === roomAction.requires.item && object.holder === id && !object.eaten)) {
      return sendTo(id, `You need ${roomAction.requires.item} to do that.\r\n`);
    }
    if (roomAction.requires?.fact && !actor.memory?.facts?.[roomAction.requires.fact]) {
      return sendTo(id, "You have not learned the word for that.\r\n");
    }
    pending.push({ kind: "action", actorId: id, actionId: roomAction.id, messages: roomAction.messages });
    recordSpan("world.action", {
      "actor.id": id,
      "action.id": roomAction.id,
      "action.verb": roomAction.verb,
      "room.id": actor.room,
      "world.tick": state.tick,
    }, 0);
    return;
  }

  if (named === "offer") {
    const messages = VERB_TABLE.verbs.offer.messages;
    if (!state.objects.some((object) => object.id === "keep-reliquary" && object.room === actor.room)) {
      return sendTo(id, "There is no reliquary here.\r\n");
    }
    if (!words) return sendTo(id, `${messages.missing}\r\n`);
    const object = findObject(words, (entry) => entry.holder === id && !entry.eaten
      && !(entry.flags ?? []).includes("coin") && Number.isInteger(entry.value) && entry.value >= 5);
    if (!object) return sendTo(id, `${render(messages.none, { words })}\r\n`);
    pending.push({ kind: "offer", actorId: id, objectId: object.id, messages });
    recordSpan("world.offer", {
      "actor.id": id,
      "object.id": object.id,
      "object.value": object.value,
      "room.id": actor.room,
      "world.tick": state.tick,
    }, 0);
    return;
  }

  if (verb === "spells") {
    const known = (actor.spellbook ?? []).map((id) => spellById(id)).filter(Boolean);
    const trainable = trainableSpells(actor).filter((spell) => skillAllowed(FEDERATION, spell.id));
    const parts = [
      `Mana ${actor.mana ?? maxManaFor(actor)}/${actor.maxMana ?? maxManaFor(actor)}.`,
      `Spell power ${spellPower(actor, weaponDamageOf(weaponOf(actor, state.objects)))}.`,
      `Known: ${known.length ? known.map((spell) => spellLine(spell)).join("; ") : "none"}.`,
    ];
    if (trainable.length) parts.push(`Trainable: ${trainable.map((spell) => `${spell.name} (${spell.mana} mana, level ${spell.level}, ${spell.cost ?? 0} coins)`).join("; ")}.`);
    parts.push("Use cast <spell> [on <target>] or study/recite a scroll.");
    return sendTo(id, `${parts.join(" ")}\r\n`);
  }

  if (verb === "train") {
    if (actor.room !== 34) return sendTo(id, "The archmage trains students in the Mages' Guild.\r\n");
    const guild = state.guilds[actor.guild];
    if (!guild || guild.id !== "mages") return sendTo(id, "You must join the Mages' Guild first: guild join mages.\r\n");
    const spell = spellById(rest[0]);
    if (!spell) return sendTo(id, "Usage: train <spell>. Try spells.\r\n");
    if (!skillAllowed(FEDERATION, spell.id)) return sendTo(id, `${spell.name} is not recognized in this region.\r\n`);
    if ((actor.level ?? 1) < spell.level) return sendTo(id, `You are not ready for ${spell.name}; it needs level ${spell.level}.\r\n`);
    if ((actor.spellbook ?? []).includes(spell.id)) return sendTo(id, `You already know ${spell.name}.\r\n`);
    const cost = trainingCost(spell, guild);
    const coins = state.objects
      .filter((object) => object.holder === id && (object.flags ?? []).includes("coin") && !object.eaten)
      .sort((a, b) => b.value - a.value);
    const chosen = [];
    let paid = 0;
    for (const coin of coins) {
      chosen.push(coin);
      paid += coin.value;
      if (paid >= cost) break;
    }
    if (paid < cost) return sendTo(id, `Training ${spell.name} costs ${cost} coins; you have ${paid}.\r\n`);
    pending.push({ kind: "train", actorId: id, spellId: spell.id, cost, coinIds: chosen.map((coin) => coin.id) });
    recordSpan("world.spell", { "actor.id": id, "spell.action": "train", "spell.id": spell.id, "spell.cost": cost, "spell.paid": paid, "world.tick": state.tick }, 0);
    return sendTo(id, `${spell.train ?? "The archmage nods."} You learn ${spell.name} for ${cost} coins.\r\n`);
  }

  if (verb === "cast") {
    const spell = spellById(rest[0]);
    if (!spell) return sendTo(id, "Usage: cast <spell> [on <target>]. Try spells.\r\n");
    if (!skillAllowed(FEDERATION, spell.id)) return sendTo(id, `${spell.name} is not recognized in this region.\r\n`);
    if (!(actor.spellbook ?? []).includes(spell.id)) return sendTo(id, `You do not know ${spell.name}.\r\n`);
    const mana = actor.mana ?? maxManaFor(actor);
    if (mana < spell.mana) return sendTo(id, `You need ${spell.mana} mana; you have ${mana}.\r\n`);
    let target = null;
    if (spell.target === "npc") {
      const targetName = scrollTargetName(restRaw, onIndex);
      target = state.npcs
        .filter((npc) => !npc.dead && npc.room === actor.room)
        .find((npc) => npc.name.toLowerCase().includes(String(targetName).toLowerCase()));
      if (!target) return sendTo(id, `There is no ${targetName || "target"} here.\r\n`);
    }
    pending.push({ kind: "cast", actorId: id, spellId: spell.id, targetId: target?.id ?? null });
    recordSpan("world.spell", {
      "actor.id": id,
      "spell.action": "cast",
      "spell.id": spell.id,
      "spell.mana": spell.mana,
      "target.id": target?.id ?? null,
      "world.tick": state.tick,
    }, 0);
    return;
  }

  if (verb === "study" || verb === "recite") {
    const onIndex = rest.indexOf("on");
    const needle = (onIndex > 0 ? restRaw.slice(0, onIndex) : restRaw).join(" ");
    const object = findObject(needle, (entry) => entry.holder === id && !entry.eaten && Boolean(entry.spell));
    if (!object) return sendTo(id, `You have no ${needle || "scroll"}.\r\n`);
    const spell = spellById(object.spell);
    if (!spell) return sendTo(id, "The scroll is unreadable.\r\n");
    if (!skillAllowed(FEDERATION, spell.id)) return sendTo(id, `${spell.name} is not recognized in this region.\r\n`);
    if (verb === "study" && actor.guild !== "mages") return sendTo(id, "Only a mage can study a spell from a scroll. Try recite.\r\n");
    if (verb === "study" && (actor.level ?? 1) < spell.level) return sendTo(id, `You are not ready for ${spell.name}; it needs level ${spell.level}.\r\n`);
    let target = null;
    if (spell.target === "npc") {
      const targetName = rest[1] === "on" ? restRaw.slice(2).join(" ") : restRaw.slice(1).join(" ");
      target = state.npcs
        .filter((npc) => !npc.dead && npc.room === actor.room)
        .find((npc) => npc.name.toLowerCase().includes(String(targetName).toLowerCase()));
      if (!target) return sendTo(id, `There is no ${targetName || "target"} here.\r\n`);
    }
    pending.push({ kind: verb, actorId: id, objectId: object.id, spellId: spell.id, targetId: target?.id ?? null });
    recordSpan("world.spell", {
      "actor.id": id,
      "spell.action": verb,
      "spell.id": spell.id,
      "object.id": object.id,
      "target.id": target?.id ?? null,
      "world.tick": state.tick,
    }, 0);
    return;
  }

  const channel = named === null ? resolveChannel(CHANNELS, verb) : null;
  if (channel) {
    const said = restRaw.join(" ");
    if (!said) return sendTo(id, "Say what?\r\n");
    if ((actor.role ?? 0) < channel.minRole) {
      return sendTo(id, `The ${channel.name} channel is not open to you.\r\n`);
    }
    const messages = {
      actor: render(channel.messages.actor, { actor: actor.name, words: said }),
      others: render(channel.messages.others, { actor: actor.name, words: said }),
    };
    pending.push({ kind: "channel", actorId: id, channelId: channel.id, messages });
    recordSpan("world.channel", {
      "actor.id": id,
      "channel.id": channel.id,
      "text": said.slice(0, 500),
      "text.length": said.length,
      "recipients": state.actors.length,
      "world.tick": state.tick,
    }, 0);
    return;
  }

  const social = named === null ? resolveSocial(SOCIALS, verb) : null;
  if (social) {
    const asked = restRaw.join(" ");
    const targetName = asked.replace(/^at\s+/i, "").trim();
    if (targetName && typeof social.messages.target !== "string") {
      return sendTo(id, `You cannot ${verb} at anyone.\r\n`);
    }
    const target = targetName ? findActor(targetName, (candidate) => candidate.room === actor.room) : null;
    if (targetName && !target) return sendTo(id, `There is no ${targetName} here.\r\n`);
    const messages = {
      actor: render(social.messages.actor, { actor: actor.name, target: target?.name }),
      others: render(social.messages.others, { actor: actor.name }),
      target: render(social.messages.target, { actor: actor.name, target: target?.name }),
      targeted: render(social.messages.targeted, { actor: actor.name, target: actor.name }),
      targetOthers: render(social.messages.targetOthers, { actor: actor.name, target: target?.name }),
      self: social.messages.self,
      selfOthers: social.messages.selfOthers,
    };
    pending.push({ kind: "social", actorId: id, targetId: target?.id ?? null, messages });
    recordSpan("world.social", {
      "actor.id": id,
      "social.id": social.id ?? verb,
      "target.id": target?.id ?? null,
      "room.id": actor.room,
      "world.tick": state.tick,
    }, 0);
    return;
  }

  if (named === "adopt") {
    // X1: one-time addition of a legacy character to a Prism account. The old
    // password or token is checked here; the reducer reassigns the character
    // and retires the legacy account. The character keeps its own progress.
    const messages = VERB_TABLE.verbs.adopt.messages;
    if (!actor?.key) return sendTo(id, "Sign in first.\r\n");
    const account = state.accounts?.[actor.account];
    if (account?.kind !== "prism") return sendTo(id, `${messages.noPrism}\r\n`);
    if (account.claimedFrom) return sendTo(id, `${messages.claimed}\r\n`);
    const name = rest[0];
    const secret = restRaw.slice(1).join(" ");
    if (!name || !secret) return sendTo(id, `${messages.usage}\r\n`);
    if (account.characters?.includes(name)) return sendTo(id, `${messages.claimed}\r\n`);
    if (state.actors.some((candidate) => candidate.id !== id && candidate.key === name)) {
      return sendTo(id, `${messages.online}\r\n`);
    }
    const legacyAccount = state.accounts?.[name];
    const legacy = state.identities[name];
    if (!legacyAccount || !legacy || legacy.owner !== name) return sendTo(id, `${messages.missing}\r\n`);
    if (legacyAccount.retired || legacyAccount.mergedInto) return sendTo(id, `${messages.moved}\r\n`);
    if (legacyAccount.kind !== "legacy") return sendTo(id, `${messages.notLegacy}\r\n`);
    if (!legacyAccount.passwordHash && !legacyAccount.tokenHash) return sendTo(id, `${messages.noSecret}\r\n`);
    const presented = legacyAccount.passwordHash ? CREDENTIAL.password : CREDENTIAL.token;
    const stored = presented;
    const ok = legacyAccount.passwordHash
      ? verifyPassword(secret, legacyAccount.salt, legacyAccount.passwordHash)
      : createHash("sha256").update(secret, "utf8").digest("hex") === legacyAccount.tokenHash;
    // A claim is the one identity act that is worth the verified round trip.
    // The local policy answers first, then the holo; if the holo is down the
    // claim fails closed rather than adopting an account unproved.
    if (!identityAdmits({ presented, stored, authenticated: ok, audience: true, window: true, unseen: true, shape: true, expiry: true })) {
      return sendTo(id, `${messages.bad}\r\n`);
    }
    let verdict;
    try {
      verdict = await admit({ kind: 7, room: presented, origin: stored, destination: 1, held: 1, amount: 1, free: 1, extra: [1, 1] });
    } catch {
      return sendTo(id, "The identity kernel is unavailable; try again later.\r\n");
    }
    if (verdict !== "admissible") return sendTo(id, "The identity kernel refused this claim.\r\n");
    pending.push({ kind: "claimLegacy", actorId: id, accountKey: actor.account, legacyKey: name });
    recordSpan("world.claim", {
      "actor.id": id,
      "claim.account": actor.account,
      "claim.legacy": name,
      "world.tick": state.tick,
    }, 0);
    setTimeout(() => sendCharacters(id, accountSessions.get(id)), 350);
    return sendTo(id, `${render(messages.claiming, { words: name })}\r\n`);
  }

  if (named === "say") {
    const messages = VERB_TABLE.verbs.say.messages;
    const said = restRaw.join(" ");
    if (!said) return sendTo(id, `${messages.empty}\r\n`);
    // Speaking is a verified transition. The current rule admits everyone, but
    // the runtime asks anyway: when silence becomes a rule (dead, muted, in a
    // duel), it lands in one place rather than in a second implementation.
    const verdict = await admit({ kind: 4, room: actor.room });
    if (verdict !== "admissible") return sendTo(id, "You cannot speak.\r\n");
    pending.push({ kind: "say", actorId: id, text: said, messages: {
      actor: render(messages.actor, { words: said }),
      others: render(messages.others, { actor: actor.name, words: said }),
    } });
    recordSpan("world.say", {
      "actor.id": id,
      "room.id": actor.room,
      "text": said.slice(0, 500),
      "text.length": said.length,
      "world.tick": state.tick,
    }, 0);
    return;
  }

  if (named === "tell") {
    const messages = VERB_TABLE.verbs.tell.messages;
    const targetName = rest[0];
    const said = restRaw.slice(1).join(" ");
    if (!targetName || !said) return sendTo(id, `${messages.empty}\r\n`);
    const target = findActor(targetName);
    if (target && target.id === id) return sendTo(id, `${messages.self}\r\n`);
    if (!target) return sendTo(id, `${render(messages.missing, { words: targetName })}\r\n`);
    if ((target.ignored ?? []).includes(actor.key)) return sendTo(id, "They are not listening.\r\n");
    pending.push({ kind: "tell", actorId: id, targetId: target.id, messages: {
      actor: render(messages.actor, { target: target.name, words: said }),
      target: render(messages.target, { actor: actor.name, words: said }),
    } });
    recordSpan("world.tell", {
      "actor.id": id,
      "target.id": target.id,
      "text.length": said.length,
      "world.tick": state.tick,
    }, 0);
    return;
  }

  if (named === "mail") {
    const messages = VERB_TABLE.verbs.mail.messages;
    if (!actor.key) return sendTo(id, "Sign in before you send letters.\r\n");
    const targetName = rest[0];
    const said = restRaw.slice(1).join(" ");
    if (!targetName || !said) return sendTo(id, `${messages.empty}\r\n`);
    const known = findIdentity(targetName);
    if (!known) return sendTo(id, `${render(messages.missing, { words: targetName })}\r\n`);
    const [toKey] = known;
    if (toKey === actor.key) return sendTo(id, `${messages.self}\r\n`);
    if ((known[1].ignored ?? []).includes(actor.key)) return sendTo(id, "They are not accepting letters.\r\n");
    const online = state.actors.some((candidate) => candidate.key === toKey && candidate.id !== id);
    pending.push({ kind: "mail", actorId: id, toKey, text: said, messages: {
      actor: render(messages.actor, { target: known[1].name }),
      target: render(messages.target, { actor: actor.name, words: said }),
    } });
    recordSpan("world.mail", {
      "actor.id": id,
      "target.key": toKey,
      "text.length": said.length,
      "delivered": online,
      "world.tick": state.tick,
    }, 0);
    return;
  }

  if (named === "channels") {
    const messages = VERB_TABLE.verbs.channels.messages;
    const open = CHANNELS.channels.filter((entry) => (actor.role ?? 0) >= entry.minRole).map((entry) => entry.name);
    return sendTo(id, `${open.length ? render(messages.list, { words: open.join(", ") }) : messages.none}\r\n`);
  }

  if (named === "technique") {
    const messages = VERB_TABLE.verbs.technique.messages;
    const weapon = weaponOf(actor, state.objects);
    const offhand = wornBySlot(actor, state.objects).offhand;
    const options = [techniqueForWeapon(weapon), techniqueForWeapon(offhand)].filter(Boolean);
    if (!options.length) return sendTo(id, `${messages.none}\r\n`);
    if (!rest.length) {
      const lines = options.map((entry) => {
        const remaining = Math.max(0, (actor.techniqueCooldowns?.[entry.id] ?? -1) - state.tick);
        return `${entry.name} (${entry.id})${remaining ? ` — ready in ${Math.ceil(remaining * 0.25)}s` : " — ready"}`;
      });
      return sendTo(id, `Techniques: ${lines.join("; ")}. Use technique <id>.\r\n`);
    }
    const wanted = rest.join(" ").toLowerCase();
    const technique = options.find((entry) => wanted === entry.id || wanted === entry.name.toLowerCase());
    if (!technique) {
      return sendTo(id, `${render(messages.unknown, { words: rest.join(" ") })}\r\n`);
    }
    const remaining = Math.max(0, (actor.techniqueCooldowns?.[technique.id] ?? -1) - state.tick);
    if (remaining > 0) {
      return sendTo(id, `${technique.name} is not ready (${Math.ceil(remaining * 0.25)}s).\r\n`);
    }
    const engagement = (state.engagements ?? []).find((entry) => entry.attackerId === id || entry.targetId === id);
    if (!engagement) return sendTo(id, `${messages.noFight}\r\n`);
    const targetId = engagement.attackerId === id ? engagement.targetId : engagement.attackerId;
    pending.push({ kind: "technique", actorId: id, techniqueId: technique.id, targetId });
    recordSpan("world.technique", { "actor.id": id, "technique.id": technique.id, "target.id": targetId, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "attack") {
    const messages = VERB_TABLE.verbs.attack.messages;
    if (ROOMS[actor.room]?.safe) return sendTo(id, `${messages.safe}\r\n`);
    const needle = words.toLowerCase();
    const target = [...visibleActors().filter((a) => a.id !== id), ...npcsIn(actor.room)]
      .find((c) => c.name.toLowerCase().includes(needle) || c.name.toLowerCase().includes(`a ${needle}`));
    if (!target) return sendTo(id, `${render(messages.missing, { words })}\r\n`);
    if (state.engagements.some((entry) =>
      (entry.attackerId === id && entry.targetId === target.id)
      || (entry.attackerId === target.id && entry.targetId === id))) {
      return sendTo(id, `You are already fighting ${target.name}; attack only starts the fight. The next round comes on its own. Use a technique, eat/drink, cast mend, or flee.\r\n`);
    }
    // The reducer announces the attack on the next tick; sending here too
    // printed "You attack" twice.
    pending.push({ kind: "attack", actorId: id, targetId: target.id });
    return;
  }

  const shopHere = (loaded.shops ?? []).find((shop) =>
    shop.room === actor.room && state.npcs.some((npc) => npc.id === shop.keeper && npc.room === actor.room && !npc.dead));

  if (named === "list") {
    const messages = VERB_TABLE.verbs.list.messages;
    if (!shopHere) return sendTo(id, `${messages.noShop}\r\n`);
    const stock = state.objects.filter((o) => o.room === actor.room && o.forSale && !o.eaten);
    const lines = stock.map((o) => {
      const factionLock = o.faction && o.minStanding && !factionAllows(actor.standing, o.faction, o.minStanding);
      const guildRanks = o.guild ? (state.guilds[o.guild]?.ranks ?? RANKS) : RANKS;
      const guildLock = o.guild && o.minRank && !(actor.guild === o.guild && progressionAtLeast(actor.guildRank, o.minRank, guildRanks));
      const lock = factionLock
        ? ` [requires ${FACTIONS[o.faction]?.name ?? o.faction} standing ${o.minStanding}]`
        : guildLock
          ? ` [requires ${state.guilds[o.guild]?.name ?? o.guild} rank ${o.minRank}]`
          : "";
      const price = eventPrice(o, state.cycle ?? 0);
      const event = price !== o.price ? " [event]" : "";
      const plus = o.plus ? `+${o.plus}` : "";
      const stat = o.damage ? `damage ${o.damage + (o.plus ?? 0)}` : o.armor ? `armour ${o.armor + (o.plus ?? 0)}` : o.slot ?? "";
      return `${o.name}${plus} (${price}${stat ? `, ${stat}` : ""})${event}${lock}`;
    });
    sendTo(id, `${stock.length ? render(messages.stock, { words: lines.join(", ") }) : messages.empty}\r\n`);
    return sendTo(id, `${messages.buys}\r\n`);
  }

  if (named === "buy") {
    const messages = VERB_TABLE.verbs.buy.messages;
    if (!shopHere) return sendTo(id, `${messages.noShop}\r\n`);
    const object = findObject(words, (o) => o.room === actor.room && o.forSale && !o.eaten);
    if (!object) return sendTo(id, `${render(messages.missing, { words })}\r\n`);
    if (carryCount(state, id) >= MAX_CARRY) return sendTo(id, `Your pack is full (${MAX_CARRY} items). Drop or sell something first.\r\n`);
    if (object.faction && object.minStanding && !factionAllows(actor.standing, object.faction, object.minStanding)) {
      return sendTo(id, `${object.name} requires ${FACTIONS[object.faction]?.name ?? object.faction} standing ${object.minStanding}.\r\n`);
    }
    if (object.guild && object.minRank) {
      const ranks = state.guilds[object.guild]?.ranks ?? RANKS;
      if (actor.guild !== object.guild || !progressionAtLeast(actor.guildRank, object.minRank, ranks)) {
        return sendTo(id, `${object.name} requires ${state.guilds[object.guild]?.name ?? object.guild} rank ${object.minRank}.\r\n`);
      }
    }
    const price = eventPrice(object, state.cycle ?? 0);
    const coins = state.objects
      .filter((o) => o.holder === id && (o.flags ?? []).includes("coin") && !o.eaten)
      .sort((a, b) => b.value - a.value);
    const chosen = [];
    let paid = 0;
    for (const coin of coins) {
      chosen.push(coin);
      paid += coin.value;
      if (paid >= price) break;
    }
    const paidWords = `${paid} coin${paid === 1 ? "" : "s"}`;
    if (paid < price) return sendTo(id, `${render(messages.poor, { object: object.name, words: paidWords })}\r\n`);
    pending.push({ kind: "buy", actorId: id, objectId: object.id, room: actor.room, coinIds: chosen.map((c) => c.id), messages: {
      actor: render(messages.actor, { object: object.name, words: paidWords }),
      others: render(messages.others, { actor: actor.name, object: object.name }),
    } });
    recordSpan("world.trade", { "actor.id": id, "action.kind": "buy", "object.id": object.id, "price": price, "paid": paid, "room.id": actor.room, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "sell") {
    const messages = VERB_TABLE.verbs.sell.messages;
    if (!shopHere) return sendTo(id, `${messages.noShop}\r\n`);
    const object = findObject(words, (o) => o.holder === id && !o.eaten);
    if (!object) return sendTo(id, `${render(messages.missing, { words })}\r\n`);
    if ((object.flags ?? []).includes("coin")) return sendTo(id, `${messages.coin}\r\n`);
    if (QUEST_OBJECTS.has(object.id)) return sendTo(id, `${render(messages.questItem, { object: object.name })}\r\n`);
    const payment = Math.floor((object.value ?? 0) / 2);
    if (payment < 1) return sendTo(id, `${render(messages.worthless, { object: object.name })}\r\n`);
    pending.push({ kind: "sell", actorId: id, objectId: object.id, room: actor.room, messages: {
      actor: render(messages.actor, { object: object.name, words: `${payment} coin${payment === 1 ? "" : "s"}` }),
      others: render(messages.others, { actor: actor.name, object: object.name }),
    } });
    recordSpan("world.trade", { "actor.id": id, "action.kind": "sell", "object.id": object.id, "price": payment, "room.id": actor.room, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "wield" || named === "unwield") {
    const messages = VERB_TABLE.verbs[named].messages;
    if (named === "unwield") {
      if (!actor.wielding) return sendTo(id, `${messages.nothing}\r\n`);
      pending.push({ kind: "unwield", actorId: id });
      recordSpan("world.object", { "actor.id": id, "action.kind": "unwield", "object.id": actor.wielding, "world.tick": state.tick }, 0);
      return;
    }
    const object = findObject(words, (o) => o.holder === id && !o.eaten);
    if (!object) return sendTo(id, `${render(messages.missing, { words })}\r\n`);
    if (!(object.flags ?? []).includes("weapon")) return sendTo(id, `${render(messages.notWeapon, { words })}\r\n`);
    pending.push({ kind: "wield", actorId: id, objectId: object.id, messages: {
      actor: render(messages.actor, { object: object.name }),
      others: render(messages.others, { actor: actor.name, object: object.name }),
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": "wield", "object.id": object.id, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "use") {
    const messages = VERB_TABLE.verbs.use.messages;
    const object = findObject(words, (o) => o.holder === id && !o.eaten);
    if (!object) return sendTo(id, `${render(messages.missing, { words })}\r\n`);
    if (!Number.isInteger(object.teleport) || !ROOMS[object.teleport]) return sendTo(id, `${messages.notUsable}\r\n`);
    pending.push({ kind: "teleportItem", actorId: id, objectId: object.id, to: object.teleport, messages: {
      actor: render(messages.actor, { object: object.name }),
      others: render(messages.others, { actor: actor.name, object: object.name }),
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": "use", "object.id": object.id, "room.from": actor.room, "room.to": object.teleport, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "hide") {
    const messages = VERB_TABLE.verbs.hide.messages;
    const guild = state.guilds?.[actor.guild];
    if (actor.guild !== "night-market" || !progressionAtLeast(actor.guildRank, "cutpurse", guild?.ranks ?? [])) {
      return sendTo(id, `${messages.notGuild}\r\n`);
    }
    if ((state.engagements ?? []).some((entry) => entry.attackerId === id || entry.targetId === id)) {
      return sendTo(id, `${messages.combat}\r\n`);
    }
    if (actor.hidden) return sendTo(id, `${messages.already}\r\n`);
    actor.hidden = true;
    actor.hiddenUntil = state.tick + 120;
    recordSpan("world.hide", { "actor.id": id, "room.id": actor.room, "world.tick": state.tick }, 0);
    return sendTo(id, `${messages.hidden}\r\n`);
  }

  if (named === "flee") {
    const messages = VERB_TABLE.verbs.flee.messages;
    const engagement = (state.engagements ?? []).find((entry) => entry.attackerId === id || entry.targetId === id);
    if (!engagement) return sendTo(id, `${messages.noFight}\r\n`);
    const exits = Object.entries(ROOMS[actor.room]?.exits ?? {})
      .filter(([, to]) => (ROOMS[to]?.minLevel ?? 0) <= (actor.level ?? 1));
    if (!exits.length) return sendTo(id, `${messages.noExit}\r\n`);
    const [dir, to] = exits[Math.floor(Math.random() * exits.length)];
    pending.push({ kind: "flee", actorId: id, dir, to });
    recordSpan("world.flee", { "actor.id": id, "flee.dir": dir, "room.from": actor.room, "room.to": to, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "consider") {
    const messages = VERB_TABLE.verbs.consider.messages;
    const needle = words.toLowerCase();
    if (!needle) return sendTo(id, `${messages.missing}\r\n`);
    const target = [...visibleActors().filter((entry) => entry.id !== id), ...npcsIn(actor.room)]
      .find((entry) => entry.name.toLowerCase().includes(needle) || entry.name.toLowerCase().includes(`a ${needle}`));
    if (!target) return sendTo(id, `${render(messages.none, { words: needle })}\r\n`);
    const hp = target.hp ?? null;
    const maxHp = target.maxHp ?? hp;
    const level = Number.isFinite(target.level) ? `level ${target.level}, ` : "";
    const damage = target.damage ?? (weaponDamageOf(weaponOf(target, state.objects)) + guildBonus(target).damage + setBonus(target, state.objects).damage);
    const armor = target.armor ?? armorOf(target, state.objects);
    const threat = (maxHp ?? 0) + (damage ?? 0) * 4 + (armor ?? 0) * 2;
    const own = (actor.maxHp ?? 20) + (weaponDamageOf(weaponOf(actor, state.objects)) * 4) + (armorOf(actor, state.objects) * 2);
    const ratio = threat / Math.max(1, own);
    const read = damage === 0 ? "It is harmless."
      : ratio > 1.25 ? "It looks dangerous."
        : ratio >= 0.7 ? "It looks like a fair fight."
          : "It looks weaker than you.";
    return sendTo(id, `${target.name} — ${level}${hp ?? "?"}/${maxHp ?? "?"} hp, damage ${damage ?? "?"}, armour ${armor ?? "?"}. ${read}\r\n`);
  }

  if (named === "track") {
    const guild = state.guilds?.[actor.guild];
    if (actor.guild !== "wardens" || !progressionAtLeast(actor.guildRank, "scout", guild?.ranks ?? [])) {
      return sendTo(id, "Only a Warden scout can read a trail.\r\n");
    }
    if (!words) return sendTo(id, "Track what?\r\n");
    const trails = [];
    for (const npc of state.npcs.filter((entry) => !entry.dead && entry.name.toLowerCase().includes(words)).slice(0, 4)) {
      trails.push(`${npc.name} is in ${ROOMS[npc.room]?.name ?? "an unknown room"}.`);
    }
    for (const object of state.objects.filter((entry) => !entry.eaten && entry.name.toLowerCase().includes(words)
      && (entry.holder || entry.room !== null || entry.inside)).slice(0, 4)) {
      let roomId = object.room;
      if (roomId == null && object.inside) roomId = state.objects.find((entry) => entry.id === object.inside)?.room ?? null;
      if (object.holder) {
        const holder = state.actors.find((entry) => entry.id === object.holder);
        if (holder) trails.push(`${object.name} is carried by ${holder.name} in ${ROOMS[holder.room]?.name ?? "an unknown room"}.`);
        continue;
      }
      if (roomId != null) trails.push(`${object.name} lies in ${ROOMS[roomId]?.name ?? "an unknown room"}.`);
    }
    return sendTo(id, trails.length ? `${trails.join("\r\n")}\r\n` : `You find no trail for ${words}.\r\n`);
  }

  if (verb === "battle" || verb === "combat") {
    const fights = [];
    for (const engagement of state.engagements ?? []) {
      if (engagement.attackerId !== id && engagement.targetId !== id) continue;
      const otherId = engagement.attackerId === id ? engagement.targetId : engagement.attackerId;
      const other = state.actors.find((candidate) => candidate.id === otherId)
        ?? state.npcs.find((candidate) => candidate.id === otherId);
      if (!other || other.dead) continue;
      const hp = other.hp ?? null;
      const max = other.maxHp ?? null;
      fights.push(`${other.name} — ${hp ?? "?"}/${max ?? "?"} hp${other.room === actor.room ? "" : " (elsewhere)"}`);
    }
    const weapon = weaponOf(actor, state.objects);
    const effects = (actor.effects ?? []).length ? ` · ${(actor.effects ?? []).map((effect) => `${effect.name} ${effect.rounds}`).join(", ")}` : "";
    if (!fights.length) return sendTo(id, `You are not in a fight. ${weapon ? `Damage ${weaponDamageOf(weapon)}; ` : ""}armour ${armorOf(actor, state.objects)}${effects}.\r\n`);
    return sendTo(id, `Battle (${actor.hp}/${actor.maxHp} hp${effects}):\r\n  ${[...new Set(fights)].join("\r\n  ")}\r\n`);
  }

  if (named === "score") {
    const messages = VERB_TABLE.verbs.score.messages;
    const weapon = state.objects.find((o) => o.id === actor.wielding);
    const armor = armorOf(actor, state.objects);
    const nextXp = nextLevelXp(state.levels, actor.level);
    const stateQ = normalizeQuestState(actor.quests, QUESTS.quests);
    const effects = (actor.effects ?? []).length ? ` Effects: ${(actor.effects ?? []).map((effect) => `${effect.name} ${effect.rounds}`).join(", ")}.` : "";
    const title = actor.title ? ` Title ${actor.title}.` : "";
    const wayfarer = wayfarerState(actor);
    const line = `Level ${actor.level} (${actor.xp}${nextXp === null ? "" : `/${nextXp}`} xp), ${actor.hp}/${actor.maxHp} hp, mana ${actor.mana ?? maxManaFor(actor)}/${actor.maxMana ?? maxManaFor(actor)}, armour ${armor}, damage ${weaponDamageOf(weapon) + guildBonus(actor).damage + setBonus(actor, state.objects).damage}, spell power ${spellPower(actor, weaponDamageOf(weapon))}, ${weapon ? `wielding ${weapon.name}` : "unarmed"}${actor.guild ? `, guild ${actor.guild}` : ""}, ${stateQ.active.length} active/${stateQ.completed.length} done quests, wayfarer ${wayfarer.seen}/${wayfarer.total}.${title}${effects}`;
    const goal = completionLine(completionState({ actor, rooms: ROOMS, quests: QUESTS.quests, levels: state.levels }));
    return sendTo(id, `${render(messages.line, { words: line })}\r\n${goal}\r\n`);
  }

  if (named === "standing") {
    return sendTo(id, `${standingsText(actor.standing)}\r\n`);
  }

  if (named === "components") {
    return sendTo(id, `${componentsText(actor.components)}\r\n`);
  }

  if (named === "upgrade" || named === "salvage") {
    const messages = VERB_TABLE.verbs[named].messages;
    const smith = state.npcs.find((npc) => npc.id === "forge-master" && npc.room === 63 && !npc.dead);
    if (actor.room !== 63 || !smith) return sendTo(id, `${messages.noForge}\r\n`);
    const object = findObject(words, (o) => o.holder === id && !o.eaten);
    if (!object) return sendTo(id, `${render(messages.missing, { words })}\r\n`);
    const forgeable = (object.flags ?? []).includes("weapon")
      || (object.flags ?? []).includes("wearable")
      || (object.flags ?? []).includes("armor");
    if (!forgeable) return sendTo(id, `${messages.notGear}\r\n`);
    if (QUEST_OBJECTS.has(object.id)) return sendTo(id, `${render(messages.quest, { object: object.name })}\r\n`);
    if ((object.flags ?? []).includes("coin")) return sendTo(id, `${messages.coin}\r\n`);
    if (named === "salvage") {
      if (object.worn || actor.wielding === object.id) return sendTo(id, `${render(messages.worn, { object: object.name })}\r\n`);
      const amount = salvageYield(object);
      const component = componentForItem(object);
      pending.push({ kind: "salvage", actorId: id, objectId: object.id, component, amount });
      recordSpan("world.forge", { "actor.id": id, "forge.action": "salvage", "object.id": object.id, "component.id": component, "component.count": amount, "world.tick": state.tick }, 0);
      return;
    }
    const cost = upgradeCost(object);
    if ((object.plus ?? 0) >= 3) return sendTo(id, `${render(messages.max, { object: object.name })}\r\n`);
    const held = actor.components?.[cost.component] ?? 0;
    if (held < cost.count) return sendTo(id, `You need ${cost.count} ${COMPONENTS[cost.component] ?? cost.component}.\r\n`);
    const coins = state.objects
      .filter((o) => o.holder === id && (o.flags ?? []).includes("coin") && !o.eaten)
      .sort((a, b) => b.value - a.value);
    const chosen = [];
    let paid = 0;
    for (const coin of coins) {
      chosen.push(coin);
      paid += coin.value;
      if (paid >= cost.coins) break;
    }
    if (paid < cost.coins) return sendTo(id, `${render(messages.poor, { object: object.name })}\r\n`);
    pending.push({ kind: "upgrade", actorId: id, objectId: object.id, component: cost.component, count: cost.count, coins: cost.coins, coinIds: chosen.map((coin) => coin.id) });
    recordSpan("world.forge", { "actor.id": id, "forge.action": "upgrade", "object.id": object.id, "component.id": cost.component, "component.count": cost.count, "coins": cost.coins, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "quests" || (named === "quest" && rest.length === 0)) {
    const messages = VERB_TABLE.verbs.quests.messages;
    const stateQ = normalizeQuestState(actor.quests, QUESTS.quests);
    const view = (rest[0] ?? "default").toLowerCase();
    const detail = questById(QUESTS.quests, view);
    const active = stateQ.active.map((entry) => {
      const quest = questById(QUESTS.quests, entry.id);
      return quest ? { quest, lines: questLines(quest, entry.progress, actor, state.objects) } : null;
    }).filter(Boolean);
    const completed = stateQ.completed.map((id) => questById(QUESTS.quests, id)).filter(Boolean);
    const available = availableQuests(QUESTS.quests, actor, state.cycle ?? 0)
      .filter((quest) => questOfferedTo(quest, actor, state.guilds));
    if (detail) {
      const reward = detail.rewards?.xp ? `${detail.rewards.xp} xp` : "none";
      const req = detail.requires?.length ? `; requires ${detail.requires.join(", ")}` : "";
      return sendTo(id, `${detail.name} (${detail.id}) · level ${detail.level} · ${detail.giver ?? "unknown giver"}${req}\r\n${detail.description ?? ""}\r\nObjectives: ${detail.objectives.map((o) => o.text ?? o.kind).join("; ")}\r\nReward: ${reward}${detail.rewards?.object ? ` + ${detail.rewards.object}` : ""}\r\n`);
    }
    if (view === "active" || view === "all" || view === "default") {
      const lines = active.length
        ? active.map(({ quest, lines: objectives }) => `${quest.name} (${quest.id}): ${objectives.join("; ")}`)
        : ["none"];
      if (view !== "default") return sendTo(id, `Active quests:\r\n  ${lines.join("\r\n  ")}\r\n`);
      if (active.length) sendTo(id, `Active quests:\r\n  ${lines.join("\r\n  ")}\r\n`);
    }
    if (view === "available" || view === "all" || view === "default") {
      const lines = available.map((quest) => `${quest.name} (${quest.id}) · level ${quest.level} · ${quest.giver ?? "unknown"}`);
      if (view === "available") return sendTo(id, `Available quests:\r\n${lines.length ? `  ${lines.join("\r\n  ")}` : "  none"}\r\n`);
      if (available.length) sendTo(id, `Available quests:\r\n  ${lines.join("\r\n  ")}\r\n`);
    }
    if (view === "done" || view === "all") {
      if (!completed.length) return sendTo(id, "Completed quests: none.\r\n");
      return sendTo(id, `Completed quests (${completed.length}):\r\n  ${completed.map((quest) => `${quest.name} (${quest.id})`).join("\r\n  ")}\r\n`);
    }
    if (view !== "active" && view !== "available" && view !== "default") {
      return sendTo(id, `Usage: quests [active|available|done|all|<id>]. Completed ${completed.length}/${QUESTS.quests.length}.\r\n`);
    }
    if (view === "default" && completed.length) {
      sendTo(id, `completed: ${completed.map((quest) => quest.name).join(", ")}\r\n`);
    }
    return sendTo(id, `Quests: ${active.length} active · ${available.length} available · ${completed.length}/${QUESTS.quests.length} done. Use quests all or quests <id>.\r\n`);
  }

  if (named === "quest") {
    const messages = VERB_TABLE.verbs.quest.messages;
    const action = rest[0];
    const questId = rest[1];
    if (!["accept", "abandon"].includes(action) || !questId) return sendTo(id, `${messages.usage}\r\n`);
    const quest = questById(QUESTS.quests, questId);
    if (!quest) return sendTo(id, `${render(messages.missing, { words: questId })}\r\n`);
    if (quest.scope === "guild") {
      const guild = state.guilds[actor.guild];
      if (!guild || guild.id !== quest.guild) return sendTo(id, `This quest belongs to ${quest.guild}.\r\n`);
      const ranks = guild.ranks ?? RANKS;
      if (quest.rank && !rankAtLeast(actor.guildRank, quest.rank, ranks)) {
        return sendTo(id, `This quest needs guild rank ${quest.rank}.\r\n`);
      }
    }
    const stateQ = normalizeQuestState(actor.quests, QUESTS.quests);
    if (action === "accept") {
      if ((actor.level ?? 1) < quest.level) return sendTo(id, `${render(messages.locked, { words: String(quest.level) })}\r\n`);
      if (quest.scope === "guild") {
        const guild = state.guilds[actor.guild];
        const activeGuild = stateQ.active.filter((entry) => questById(QUESTS.quests, entry.id)?.scope === "guild").length;
        const limit = guild?.perks?.includes("guild-quest-3") ? 3 : guild?.perks?.includes("guild-quest-2") ? 2 : 1;
        if (activeGuild >= limit) return sendTo(id, `You can hold ${limit} active guild quest${limit === 1 ? "" : "s"} at this rank.\r\n`);
      }
      const missing = (quest.requires ?? []).find((required) => !stateQ.completed.includes(required));
      if (missing) return sendTo(id, `${render(messages.requires, { words: questById(QUESTS.quests, missing)?.name ?? missing })}\r\n`);
      const repeatable = quest.repeat === "reset" && (actor.questCycles?.[quest.id] ?? -1) < (state.cycle ?? 0);
      if (stateQ.completed.includes(quest.id) && !repeatable) return sendTo(id, `${messages.complete}\r\n`);
      if (stateQ.active.some((entry) => entry.id === quest.id)) return sendTo(id, `${messages.active}\r\n`);
      pending.push({ kind: "questAccept", actorId: id, questId: quest.id });
      return;
    }
    if (!stateQ.active.some((entry) => entry.id === quest.id)) return sendTo(id, `${messages.missing}\r\n`);
    pending.push({ kind: "questAbandon", actorId: id, questId: quest.id });
    return;
  }

  if (named === "deliver") {
    const messages = VERB_TABLE.verbs.deliver.messages;
    const toIndex = rest.findIndex((part) => part === "to");
    if (toIndex < 1 || toIndex === rest.length - 1) return sendTo(id, `${messages.usage}\r\n`);
    const needle = rest.slice(0, toIndex).join(" ");
    const targetName = rest.slice(toIndex + 1).join(" ");
    const object = findObject(needle, (o) => o.holder === id && !o.eaten);
    if (!object) return sendTo(id, `${render(messages.missing, { words: needle })}\r\n`);
    const npc = npcsIn(actor.room).find((candidate) => candidate.name.toLowerCase().includes(targetName));
    if (!npc) return sendTo(id, `${messages.noTarget}\r\n`);
    pending.push({ kind: "deliver", actorId: id, objectId: object.id, npcId: npc.id, messages: {
      actor: render(messages.actor, { object: object.name, target: npc.name }),
      others: render(messages.others, { actor: actor.name, object: object.name, target: npc.name }),
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": "deliver", "object.id": object.id, "target.id": npc.id, "world.tick": state.tick }, 0);
    return;
  }

  const guildByName = (name) => {
    const wanted = String(name).toLowerCase();
    return Object.values(state.guilds ?? {}).find((guild) => guild.id === wanted || guild.name.toLowerCase() === wanted) ?? null;
  };
  const guildKeyFor = (name) => findActor(name)?.key ?? findIdentity(name)?.[0] ?? null;
  const guildRoster = (guild) => Object.entries(guild.members ?? {}).map(([key, rank]) =>
    `${key} (${rank}${state.actors.some((a) => a.key === key) ? ", awake" : ""})`);

  const guildVaultItems = (guild) => (guild?.vault ?? [])
    .map((objectId) => state.objects.find((object) => object.id === objectId && object.holder === guildVaultHolder(guild.id)))
    .filter((object) => object && !object.eaten);

  if (named === "vault") {
    const messages = VERB_TABLE.verbs.vault.messages;
    const guild = state.guilds[actor.guild];
    if (!guild) return sendTo(id, `${messages.noGuild}\r\n`);
    if (actor.room !== GUILD_HALL) return sendTo(id, `${messages.wrongRoom}\r\n`);
    const items = guildVaultItems(guild);
    if (!items.length) return sendTo(id, `${messages.empty}\r\n`);
    const names = items.map((object) => {
      const inside = state.objects.filter((entry) => entry.inside === object.id && !entry.eaten).length;
      return `${object.name}${inside ? ` (${inside} inside)` : ""}`;
    });
    return sendTo(id, `${render(messages.list, { words: `${items.length}/${GUILD_VAULT_CAPACITY}: ${names.join(", ")}` })}\r\n`);
  }

  if (named === "deposit") {
    const messages = VERB_TABLE.verbs.deposit.messages;
    const guild = state.guilds[actor.guild];
    if (!guild) return sendTo(id, `${messages.noGuild}\r\n`);
    if (actor.room !== GUILD_HALL) return sendTo(id, `${messages.wrongRoom}\r\n`);
    const object = findObject(words, (entry) => entry.holder === id && !entry.eaten);
    if (!object) return sendTo(id, `${render(messages.missing, { words })}\r\n`);
    const vault = guild.vault ?? [];
    if (vault.length >= GUILD_VAULT_CAPACITY) return sendTo(id, `${render(messages.full, { words: String(vault.length) })}\r\n`);
    pending.push({ kind: "guildDeposit", actorId: id, objectId: object.id });
    return;
  }

  if (named === "withdraw") {
    const messages = VERB_TABLE.verbs.withdraw.messages;
    const guild = state.guilds[actor.guild];
    if (!guild) return sendTo(id, `${messages.noGuild}\r\n`);
    if (actor.room !== GUILD_HALL) return sendTo(id, `${messages.wrongRoom}\r\n`);
    const wanted = words.toLowerCase();
    const object = guildVaultItems(guild).find((entry) => entry.name.toLowerCase().includes(wanted));
    if (!object) return sendTo(id, `${render(messages.missing, { words })}\r\n`);
    pending.push({ kind: "guildWithdraw", actorId: id, objectId: object.id });
    return;
  }

  if (named === "guild") {
    const messages = VERB_TABLE.verbs.guild.messages;
    const action = rest[0];
    if (!action) {
      if (!actor.guild) {
        const all = Object.values(state.guilds ?? {}).map((guild) => `${guild.name} (${Object.keys(guild.members ?? {}).length})`);
        return sendTo(id, `${all.length ? render(messages.list, { words: all.join(", ") }) : messages.none}\r\n`);
      }
      const guild = state.guilds[actor.guild];
      if (!guild) return sendTo(id, `${messages.noGuild}\r\n`);
      return sendTo(id, `${render(messages.who, { words: `${guild.name}: ${guildRoster(guild).join(", ")}` })}\r\n`);
    }
    if (action === "list") {
      const all = Object.values(state.guilds ?? {}).map((guild) => `${guild.name} (${Object.keys(guild.members ?? {}).length})`);
      return sendTo(id, `${all.length ? render(messages.list, { words: all.join(", ") }) : messages.none}\r\n`);
    }
    if (action === "who") {
      const guild = state.guilds[actor.guild];
      if (!guild) return sendTo(id, `${messages.noGuild}\r\n`);
      return sendTo(id, `${render(messages.who, { words: `${guild.name} (level ${guild.level ?? 1}, ${guild.xp ?? 0} xp${guild.perks?.length ? `, perks ${guild.perks.join(", ")}` : ""}): ${guildRoster(guild).join(", ")}` })}\r\n`);
    }
    if (action === "create") {
      const name = restRaw.slice(1).join(" ").trim();
      if (actor.guild) return sendTo(id, `${messages.inGuild}\r\n`);
      if (!validGuildName(name)) return sendTo(id, `${messages.badName}\r\n`);
      if (guildByName(name) || state.guilds[guildId(name)]) return sendTo(id, `${messages.nameTaken}\r\n`);
      pending.push({ kind: "guildCreate", actorId: id, name, guildId: guildId(name) });
      return;
    }
    if (action === "join") {
      const name = restRaw.slice(1).join(" ").trim();
      if (actor.guild) return sendTo(id, `${messages.inGuild}\r\n`);
      const guild = guildByName(name);
      if (!guild) return sendTo(id, `${render(messages.notFound, { words: name })}\r\n`);
      if (guild.id === "mages") {
        if (actor.room !== 34) return sendTo(id, "The Mages' Guild meets above the Atrium.\r\n");
        if ((actor.level ?? 1) < 3) return sendTo(id, "The archmage accepts students of level 3 and above.\r\n");
      }
      if (guild.id === "wardens") {
        if (actor.room !== 115) return sendTo(id, "The Wardens meet in the lodge above the Guild Hall.\r\n");
        if ((actor.level ?? 1) < 3) return sendTo(id, "The warden-captain takes level 3 and above.\r\n");
      }
      if (guild.id === "night-market") {
        if (actor.room !== 29) return sendTo(id, "The Night Market meets in the Smuggler's Cache.\r\n");
        if ((actor.level ?? 1) < 3) return sendTo(id, "The night broker takes level 3 and above.\r\n");
      }
      pending.push({ kind: "guildJoin", actorId: id, guildId: guild.id });
      return;
    }
    if (action === "leave") {
      if (!actor.guild) return sendTo(id, `${messages.noGuild}\r\n`);
      pending.push({ kind: "guildLeave", actorId: id });
      return;
    }
    if (action === "advance") {
      const guild = state.guilds[actor.guild];
      if (!guild || !["mages", "wardens", "night-market"].includes(guild.id)) return sendTo(id, "Only the Mages' Guild, the Wardens and the Night Market advance ranks.\r\n");
      const ranks = guild.ranks ?? ["apprentice", "adept", "magician", "archmage"];
      const next = ranks[ranks.indexOf(actor.guildRank) + 1];
      if (!next) return sendTo(id, "There is no higher rank for you here.\r\n");
      if (guild.id === "mages") {
        if (actor.room !== 34) return sendTo(id, "The archmage promotes students in the guild hall.\r\n");
        const known = (actor.spellbook ?? []).length;
        const completed = new Set(actor.quests?.completed ?? []);
        if (next === "adept" && ((actor.level ?? 1) < 5 || known < 2)) {
          return sendTo(id, "Adept needs level 5 and two known spells.\r\n");
        }
        if (next === "magician" && ((actor.level ?? 1) < 8 || known < 4 || !completed.has("guild-ledger"))) {
          return sendTo(id, "Magician needs level 8, four known spells and the guild ledger.\r\n");
        }
        if (next === "archmage" && ((actor.level ?? 1) < 10 || known < 4)) {
          return sendTo(id, "Archmage needs level 10 and four known spells.\r\n");
        }
      } else if (guild.id === "wardens") {
        if (actor.room !== 115) return sendTo(id, "The warden-captain promotes in the lodge above the Guild Hall.\r\n");
        const explored = (actor.visited ?? []).length;
        if (next === "ranger" && ((actor.level ?? 1) < 5 || explored < 15)) {
          return sendTo(id, "Ranger needs level 5 and fifteen rooms explored.\r\n");
        }
        if (next === "warden" && ((actor.level ?? 1) < 8 || explored < 30)) {
          return sendTo(id, "Warden needs level 8 and thirty rooms explored.\r\n");
        }
      } else {
        if (actor.room !== 29) return sendTo(id, "The night broker promotes in the Smuggler's Cache.\r\n");
        if (next === "cutpurse" && (actor.level ?? 1) < 5) return sendTo(id, "Cutpurse needs level 5.\r\n");
        if (next === "shadow" && (actor.level ?? 1) < 8) return sendTo(id, "Shadow needs level 8.\r\n");
        if (next === "master" && (actor.level ?? 1) < 10) return sendTo(id, "Master needs level 10.\r\n");
      }
      pending.push({ kind: "guildAdvance", actorId: id, guildId: guild.id, rank: next });
      return;
    }
    if (action === "disband") {
      const guild = state.guilds[actor.guild];
      if (!guild) return sendTo(id, `${messages.noGuild}\r\n`);
      if (guild.members[actor.key] !== "leader") return sendTo(id, `${messages.notLeader}\r\n`);
      pending.push({ kind: "guildDisband", actorId: id });
      return;
    }
    if (action === "rank") {
      const target = rest[1];
      const rank = rest[2];
      const guild = state.guilds[actor.guild];
      if (!guild) return sendTo(id, `${messages.noGuild}\r\n`);
      if (guild.members[actor.key] !== "leader") return sendTo(id, `${messages.notLeader}\r\n`);
      if (!target || !rank || !RANKS.includes(rank)) return sendTo(id, `${messages.rankUsage}\r\n`);
      const targetKey = guildKeyFor(target);
      if (!targetKey || !guild.members[targetKey]) return sendTo(id, `${render(messages.noMember, { words: target })}\r\n`);
      pending.push({ kind: "guildRank", actorId: id, targetKey, rank });
      return;
    }
    if (action === "invite") {
      const target = rest[1];
      const guild = state.guilds[actor.guild];
      if (!guild) return sendTo(id, `${messages.noGuild}\r\n`);
      if (!rankAtLeast(guild.members[actor.key] ?? "member", "officer")) return sendTo(id, `${messages.notOfficer}\r\n`);
      if (!target) return sendTo(id, `${messages.inviteUsage}\r\n`);
      const targetKey = guildKeyFor(target);
      if (!targetKey) return sendTo(id, `${render(messages.noMember, { words: target })}\r\n`);
      if (guild.members[targetKey]) return sendTo(id, `${messages.member}\r\n`);
      pending.push({ kind: "guildInvite", actorId: id, targetKey, targetName: target });
      return;
    }
    if (action === "chat") {
      const said = restRaw.slice(1).join(" ");
      const guild = state.guilds[actor.guild];
      if (!guild) return sendTo(id, `${messages.noGuild}\r\n`);
      if (!said) return sendTo(id, `${VERB_TABLE.verbs.guildchat.messages.empty}\r\n`);
      const messages = VERB_TABLE.verbs.guildchat.messages;
      const recipients = state.actors.filter((member) => member.guild === guild.id).length;
      pending.push({ kind: "guildChat", actorId: id, messages: {
        actor: render(messages.actor, { words: said }),
        others: render(messages.others, { actor: actor.name, words: said }),
      } });
      recordSpan("world.guild", { "actor.id": id, "guild.id": guild.id, "guild.action": "chat", "guild.name": guild.name, "recipients": recipients, "text.length": said.length, "world.tick": state.tick }, 0);
      return;
    }
    return sendTo(id, `${messages.usage}\r\n`);
  }

  if (named === "guildchat") {
    const messages = VERB_TABLE.verbs.guildchat.messages;
    const guild = state.guilds[actor.guild];
    if (!guild) return sendTo(id, `${messages.noGuild}\r\n`);
    const said = restRaw.join(" ");
    if (!said) return sendTo(id, `${messages.empty}\r\n`);
    const recipients = state.actors.filter((member) => member.guild === guild.id).length;
    pending.push({ kind: "guildChat", actorId: id, messages: {
      actor: render(messages.actor, { words: said }),
      others: render(messages.others, { actor: actor.name, words: said }),
    } });
    recordSpan("world.guild", { "actor.id": id, "guild.id": guild.id, "guild.action": "chat", "guild.name": guild.name, "recipients": recipients, "text.length": said.length, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "ignore" || named === "unignore") {
    const messages = VERB_TABLE.verbs[named].messages;
    const name = restRaw.join(" ").trim();
    if (!name) return sendTo(id, `${messages.usage}\r\n`);
    const entry = findIdentity(name);
    if (!entry) return sendTo(id, `${render(messages.missing, { words: name })}\r\n`);
    const [key, identity] = entry;
    if (key === actor.key) return sendTo(id, `${named === "ignore" ? messages.self : "You cannot do that."}\r\n`);
    const ignored = new Set(actor.ignored ?? []);
    if (named === "ignore") {
      if (ignored.has(key)) return sendTo(id, `${render(messages.already, { words: identity.name })}\r\n`);
      pending.push({ kind: "ignore", actorId: id, targetKey: key, messages: { added: `${render(messages.added, { words: identity.name })}\r\n` } });
      return;
    }
    if (!ignored.has(key)) return sendTo(id, `${render(messages.notIgnoring, { words: identity.name })}\r\n`);
    pending.push({ kind: "unignore", actorId: id, targetKey: key, messages: { removed: `${render(messages.removed, { words: identity.name })}\r\n` } });
    return;
  }

  if (named === "ignoring") {
    const messages = VERB_TABLE.verbs.ignoring.messages;
    const names = (actor.ignored ?? []).map((key) => state.identities[key]?.name ?? key);
    if (!names.length) return sendTo(id, `${messages.empty}\r\n`);
    return sendTo(id, `${render(messages.list, { words: names.join(", ") })}\r\n`);
  }

  if (named === "report") {
    const messages = VERB_TABLE.verbs.report.messages;
    if (!actor?.key) return sendTo(id, "Sign in to report someone.\r\n");
    const name = rest[0];
    if (!name) return sendTo(id, `${messages.usage}\r\n`);
    const entry = findIdentity(name);
    if (!entry) return sendTo(id, `${render(messages.missing, { words: name })}\r\n`);
    const [key, identity] = entry;
    if (key === actor.key) return sendTo(id, `${messages.self}\r\n`);
    if (!reportAllowed(reportTimes.get(actor.key))) {
      return sendTo(id, "You have already sent a report recently. Wait a moment.\r\n");
    }
    const record = reportRecord({
      at: new Date().toISOString(),
      tick: state.tick,
      reporter: actor.key,
      reporterName: actor.name,
      target: key,
      targetName: identity.name,
      reason: restRaw.slice(1).join(" "),
    });
    if (!record) return sendTo(id, `${messages.empty}\r\n`);
    try {
      appendFileSync(REPORT_FILE, `${JSON.stringify(record)}\n`);
    } catch {
      return sendTo(id, "The report could not be recorded; try again later.\r\n");
    }
    reportTimes.set(actor.key, Date.now());
    recordSpan("world.report", {
      "actor.id": id,
      "target.id": key,
      "world.tick": state.tick,
      "text.length": record.reason.length,
    }, 0);
    return sendTo(id, `${render(messages.recorded, { words: identity.name })}\r\n`);
  }

  if (named === "completion") {
    const tally = completionState({ actor, rooms: ROOMS, quests: QUESTS.quests, levels: state.levels });
    const lines = [
      `Completion: level ${tally.level}/${tally.maxLevel} · quests ${tally.quests}/${tally.questsTotal} · hidden ways ${tally.puzzles}/${tally.puzzlesTotal}.`,
      tally.achieved
        ? `Run beaten${Number.isInteger(tally.achievedAt) ? ` at tick ${tally.achievedAt}` : ""}. ${WORLDBREAKER_TITLE} title earned. Moderator/immortal mode is not implemented.`
        : `The run is beaten by reaching level ${tally.maxLevel}, completing all ${tally.questsTotal} quests and finding all ${tally.puzzlesTotal} hidden ways.`,
    ];
    return sendTo(id, `${lines.join("\r\n")}\r\n`);
  }

  if (named === "titles") {
    const earned = earnedTitles(TITLES.titles, actor.quests?.completed ?? [], Boolean(actor.completion));
    if (!earned.length) return sendTo(id, "You have no titles yet. Quests and the completed run earn them.\r\n");
    const lines = earned.map((title) => `${title.name === actor.title ? "*" : " "} ${title.name} (${title.id}) — ${title.completion ? "the completed run" : title.quest}`);
    return sendTo(id, `Titles (* = worn; title <id|none>):\r\n  ${lines.join("\r\n  ")}\r\n`);
  }

  if (named === "title") {
    const earned = earnedTitles(TITLES.titles, actor.quests?.completed ?? [], Boolean(actor.completion));
    const wanted = restRaw.join(" ").trim();
    if (!wanted) {
      const lines = earned.map((title) => `${title.name === actor.title ? "*" : " "} ${title.name} (${title.id})`);
      return sendTo(id, earned.length ? `Titles (* = worn):\r\n  ${lines.join("\r\n  ")}\r\n` : "You have no titles yet.\r\n");
    }
    if (/^(none|clear|off)$/i.test(wanted)) {
      pending.push({ kind: "setTitle", actorId: id, title: null });
      return;
    }
    const title = titleLookup(earned, wanted);
    if (!title) return sendTo(id, `You have not earned a title called ${wanted}.\r\n`);
    pending.push({ kind: "setTitle", actorId: id, title: title.name });
    return;
  }

  if (named === "facts") {
    const messages = VERB_TABLE.verbs.facts.messages;
    const facts = Object.values(actor.memory?.facts ?? {});
    if (!facts.length) return sendTo(id, `${messages.empty}\r\n`);
    return sendTo(id, `Learned facts:\r\n  ${facts.map((fact) => `${fact.word.toUpperCase()} — ${fact.text} (from ${fact.source})`).join("\r\n  ")}\r\n`);
  }

  if (named === "recall") {
    const messages = VERB_TABLE.verbs.recall.messages;
    const wanted = words.toLowerCase().trim();
    if (!wanted) return sendTo(id, `${messages.usage}\r\n`);
    let fact = Object.values(actor.memory?.facts ?? {}).find((entry) => entry.word === wanted || entry.id === wanted);
    if (!fact && actor.key) {
      const tableFact = FACTS.byWord.get(wanted);
      if (tableFact) {
        try {
          const data = await r4Call("/api/context", { identity: r4Identity(actor), text: wanted, limit: 6 }, 1500);
          if (contextHasWord(data, wanted)) {
            pending.push({ kind: "learnFact", actorId: id, fact: tableFact });
            fact = tableFact;
          }
        } catch {}
      }
    }
    if (!fact) return sendTo(id, `${messages.missing}\r\n`);
    if (actor.room !== SHRINE) return sendTo(id, `${messages.shrine}\r\n`);
    pending.push({ kind: "questAnswer", actorId: id, word: fact.word });
    return sendTo(id, `${render(messages.recalled, { words: fact.text })}\r\n`);
  }

  if (named === "talk") {
    const messages = VERB_TABLE.verbs.talk.messages;
    const npc = npcsIn(actor.room).find((candidate) => candidate.name.toLowerCase().includes(words.toLowerCase()));
    if (!npc) return sendTo(id, `${render(messages.missing, { words })}\r\n`);
    const fact = factForNpc(FACTS, npc.id);
    const lines = fact ? [fact.text] : (Array.isArray(npc.dialogue) && npc.dialogue.length ? npc.dialogue : [npc.description ?? npc.examine ?? `${npc.name} has nothing to say.`]);
    const line = lines[nextFrom(state.tick + npc.id.length, lines.length)];
    if (fact && !(actor.memory?.facts?.[fact.id]) && actor.key) {
      pending.push({ kind: "learnFact", actorId: id, fact });
      r4Call("/api/remember", { identity: r4Identity(actor), text: fact.text }, 1500).catch(() => {});
    }
    pending.push({ kind: "talk", actorId: id, npcId: npc.id });
    recordSpan("world.talk", { "actor.id": id, "npc.id": npc.id, "room.id": actor.room, "text": line.slice(0, 500), "world.tick": state.tick }, 0);
    return sendTo(id, `${render(messages.actor, { words: `${npc.name} says: ${line}` })}\r\n`);
  }

  if (named === "duel") {
    const messages = VERB_TABLE.verbs.duel.messages;
    const action = rest[0];
    const inRing = ROOMS[actor.room]?.arena === true;
    if (action === "accept" || action === "decline") {
      if (!inRing) return sendTo(id, `${messages.notArena}\r\n`);
      const challenge = state.duels.find((duel) => duel.state === "pending" && duel.targetId === id);
      if (!challenge) return sendTo(id, `${messages.noChallenge}\r\n`);
      pending.push({ kind: action === "accept" ? "duelAccept" : "duelDecline", actorId: id });
      return;
    }
    if (!action) {
      const active = state.duels.find((duel) => duel.state === "active" && [duel.challengerId, duel.targetId].includes(id));
      const pending = state.duels.find((duel) => duel.state === "pending" && duel.targetId === id);
      if (active) return sendTo(id, "The duel is live. Fight, or leave the Ring.\r\n");
      if (pending) return sendTo(id, "A challenge waits. duel accept, or duel decline.\r\n");
      return sendTo(id, `Your duel record: ${actor.duelWins ?? 0}W/${actor.duelLosses ?? 0}L, rating ${actor.duelRating ?? 1000}.\r\n${messages.noDuel}\r\n`);
    }
    if (!inRing) return sendTo(id, `${messages.notArena}\r\n`);
    const target = findActor(action, (candidate) => candidate.room === actor.room && candidate.id !== id
      && (!candidate.hidden || (actor.detectUntil ?? 0) > state.tick));
    if (!target) return sendTo(id, `${render(messages.missing, { words: action })}\r\n`);
    if (state.duels.some((duel) => [duel.challengerId, duel.targetId].includes(id) || [duel.challengerId, duel.targetId].includes(target.id))) {
      return sendTo(id, `${messages.busy}\r\n`);
    }
    // The reducer announces the challenge; sending here too would duplicate it.
    pending.push({ kind: "duelChallenge", actorId: id, targetId: target.id });
    return;
  }

  if (named === "inventory") {
    const carried = state.objects.filter((o) => o.holder === actor.id && !o.eaten);
    const messages = VERB_TABLE.verbs.inventory.messages;
    if (!carried.length) return sendTo(id, `${messages.empty}\r\n`);
    const label = (object) => inventoryLabel(object, state.objects);
    const filter = words.trim().toLowerCase();
    const groups = inventoryGroups(carried);
    const chosen = filter
      ? groups.filter((group) => group.id.includes(filter)
        || group.label.toLowerCase().includes(filter)
        || group.items.some((object) => object.name.toLowerCase().includes(filter)))
      : groups;
    if (!chosen.length) return sendTo(id, `${render(messages.noCategory, { words: filter })}\r\n`);
    const total = chosen.reduce((sum, group) => sum + group.items.length, 0);
    const details = chosen.map((group) => `${group.label} (${group.items.length}): ${group.items.map(label).join(", ")}`).join("\r\n  ");
    return sendTo(id, `${render(messages.carrying, { words: `${total} item${total === 1 ? "" : "s"}:\r\n  ${details}` })}\r\nPack: ${carryCount(state, id)}/${MAX_CARRY}.\r\n`);
  }

  if (named === "coins") {
    const messages = VERB_TABLE.verbs.coins.messages;
    const coins = state.objects.filter((o) => o.holder === actor.id && (o.flags ?? []).includes("coin") && !o.eaten);
    if (!coins.length) return sendTo(id, `${messages.empty}\r\n`);
    const total = coins.reduce((sum, coin) => sum + (Number.isFinite(coin.value) ? coin.value : 0), 0);
    const kinds = new Map();
    for (const coin of coins) {
      const entry = kinds.get(coin.name) ?? { count: 0, value: 0 };
      entry.count += 1;
      entry.value += Number.isFinite(coin.value) ? coin.value : 0;
      kinds.set(coin.name, entry);
    }
    const detail = [...kinds.entries()].map(([name, entry]) => `${entry.count} × ${name} (${entry.value})`).join(", ");
    return sendTo(id, `${render(messages.list, { words: `${total} coin${total === 1 ? "" : "s"}: ${detail}` })}\r\n`);
  }

  if (named === "take" && /^(all|everything)$/i.test(words.trim())) {
    const messages = VERB_TABLE.verbs.take.messages;
    const all = state.objects.filter((o) => o.room === actor.room && !o.inside && !o.eaten
      && o.holder === null && !(o.flags ?? []).includes("fixed") && !o.forSale);
    if (!all.length) return sendTo(id, `${messages.nothing}\r\n`);
    const space = Math.max(0, MAX_CARRY - carryCount(state, id));
    if (!space) return sendTo(id, `Your pack is full (${MAX_CARRY} items). Drop or sell something first.\r\n`);
    const items = all.slice(0, space);
    const names = items.map((object) => object.name).join(", ");
    if (items.length < all.length) sendTo(id, `Your pack can hold ${items.length} of ${all.length}; the rest stays here.\r\n`);
    pending.push({ kind: "takeAll", actorId: id, objectIds: items.map((object) => object.id), messages: {
      actor: `You take ${names}.\r\n`,
      others: `${actor.name} takes ${names}.`,
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": "takeAll", "object.count": items.length, "object.ids": items.map((object) => object.id).join(","), "room.id": actor.room, "world.tick": state.tick }, 0);
    return;
  }

  if ((named === "take" || named === "takeFrom") && /\s+from\s+/i.test(words)) {
    const messages = VERB_TABLE.verbs.takeFrom.messages;
    const [what, ...containerWords] = words.split(/\s+from\s+/i);
    const container = findObject(containerWords.join(" ").trim(), (o) =>
      (o.holder === actor.id || o.room === actor.room) && !o.eaten);
    if (!container) return sendTo(id, `${render(messages.noContainer, { words: containerWords.join(" ") })}\r\n`);
    if (!(container.flags ?? []).includes("container")) return sendTo(id, `${render(messages.noContainer, { words: containerWords.join(" ") })}\r\n`);
    if (container.federationOwner && container.federationOwner !== (actor.account ?? actor.key)) return sendTo(id, "That federation locker is sealed to its owner.\r\n");
    if (!container.open) return sendTo(id, `${render(messages.closed, { target: container.name })}\r\n`);
    const object = findObject(what.trim(), (o) => o.inside === container.id && !o.eaten);
    if (!object) return sendTo(id, `${render(messages.empty, { words: what.trim(), target: container.name })}\r\n`);
    if (carryCount(state, id) >= MAX_CARRY) return sendTo(id, `Your pack is full (${MAX_CARRY} items). Drop or sell something first.\r\n`);
    pending.push({ kind: "takeFrom", actorId: id, objectId: object.id, containerId: container.id, messages: {
      actor: render(messages.actor, { object: object.name, target: container.name }),
      others: render(messages.others, { actor: actor.name, object: object.name, target: container.name }),
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": "takeFrom", "object.id": object.id, "container.id": container.id, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "take") {
    const needle = words;
    const messages = VERB_TABLE.verbs.take.messages;
    const object = findObject(needle, (o) => o.room === actor.room && !o.inside && !o.eaten);
    if (!object) return sendTo(id, `${render(messages.missing, { words: needle })}\r\n`);
    if ((object.flags ?? []).includes("fixed")) return sendTo(id, `${render(messages.fixed, { words: needle })}\r\n`);
    if (object.forSale) return sendTo(id, `${render(messages.forSale, { words: needle })}\r\n`);
    if (carryCount(state, id) >= MAX_CARRY) return sendTo(id, `Your pack is full (${MAX_CARRY} items). Drop or sell something first.\r\n`);
    pending.push({ kind: "take", actorId: id, objectId: object.id, messages: {
      actor: render(messages.actor, { object: object.name }),
      others: render(messages.others, { actor: actor.name, object: object.name }),
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": "take", "object.id": object.id, "room.from": actor.room, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "drop") {
    const needle = words;
    const messages = VERB_TABLE.verbs.drop.messages;
    const object = findObject(needle, (o) => o.holder === actor.id);
    if (!object) return sendTo(id, `${render(messages.missing, { words: needle })}\r\n`);
    pending.push({ kind: "drop", actorId: id, objectId: object.id, messages: {
      actor: render(messages.actor, { object: object.name }),
      others: render(messages.others, { actor: actor.name, object: object.name }),
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": "drop", "object.id": object.id, "room.to": actor.room, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "put") {
    const messages = VERB_TABLE.verbs.put.messages;
    const parts = words.split(/\s+(?:in|into)\s+/i);
    if (parts.length < 2) return sendTo(id, `${messages.noTarget}\r\n`);
    const object = findObject(parts[0].trim(), (o) => o.holder === actor.id && !o.eaten);
    if (!object) return sendTo(id, `${render(messages.missing, { words: parts[0].trim() })}\r\n`);
    const container = findObject(parts.slice(1).join(" ").trim(), (o) =>
      (o.holder === actor.id || o.room === actor.room) && !o.eaten);
    if (!container) return sendTo(id, `${render(messages.noContainer, { words: parts.slice(1).join(" ").trim() })}\r\n`);
    if (!(container.flags ?? []).includes("container")) return sendTo(id, `${render(messages.noContainer, { words: parts.slice(1).join(" ").trim() })}\r\n`);
    if (container.federationOwner && container.federationOwner !== (actor.account ?? actor.key)) return sendTo(id, "That federation locker is sealed to its owner.\r\n");
    if (!container.open) return sendTo(id, `${render(messages.closed, { target: container.name })}\r\n`);
    const held = state.objects.filter((o) => o.inside === container.id && !o.eaten).length;
    if (held >= container.capacity) return sendTo(id, `${render(messages.full, { target: container.name })}\r\n`);
    pending.push({ kind: "put", actorId: id, objectId: object.id, containerId: container.id, messages: {
      actor: render(messages.actor, { object: object.name, target: container.name }),
      others: render(messages.others, { actor: actor.name, object: object.name, target: container.name }),
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": "put", "object.id": object.id, "container.id": container.id, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "open" || named === "close") {
    const messages = VERB_TABLE.verbs[named].messages;
    const container = findObject(words, (o) =>
      (o.holder === actor.id || o.room === actor.room) && !o.eaten);
    if (!container) return sendTo(id, `${render(messages.missing, { words })}\r\n`);
    if (!(container.flags ?? []).includes("container")) return sendTo(id, `${render(messages.notContainer, { words })}\r\n`);
    if (container.federationOwner && container.federationOwner !== (actor.account ?? actor.key)) return sendTo(id, "That federation locker is sealed to its owner.\r\n");
    if (container.open === (named === "open")) return sendTo(id, `${render(messages.already, { object: container.name })}\r\n`);
    pending.push({ kind: named, actorId: id, objectId: container.id, messages: {
      actor: render(messages.actor, { object: container.name }),
      others: render(messages.others, { actor: actor.name, object: container.name }),
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": named, "object.id": container.id, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "wear" || named === "remove") {
    const messages = VERB_TABLE.verbs[named].messages;
    const object = findObject(words, (o) => o.holder === actor.id && !o.eaten);
    if (!object) return sendTo(id, `${render(named === "wear" ? messages.missing : messages.notWorn, { words })}\r\n`);
    if (!(object.flags ?? []).includes("wearable")) {
      return sendTo(id, `${render(named === "wear" ? messages.notWearable : messages.notWorn, { words })}\r\n`);
    }
    if (object.worn === (named === "wear")) return sendTo(id, `${render(named === "wear" ? messages.already : messages.notWorn, { words })}\r\n`);
    pending.push({ kind: named, actorId: id, objectId: object.id, messages: {
      actor: render(messages.actor, { object: object.name }),
      others: render(messages.others, { actor: actor.name, object: object.name }),
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": named, "object.id": object.id, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "eat") {
    const messages = VERB_TABLE.verbs.eat.messages;
    const object = findObject(words, (o) => o.holder === actor.id && !o.eaten);
    if (!object) return sendTo(id, `${render(messages.missing, { words })}\r\n`);
    if (!(object.flags ?? []).includes("food")) return sendTo(id, `${render(messages.notFood, { words })}\r\n`);
    const last = (object.bites ?? 1) <= 1;
    pending.push({ kind: "eat", actorId: id, objectId: object.id, messages: {
      actor: render(last ? messages.last : messages.actor, { object: object.name }),
      others: render(last ? messages.lastOthers : messages.others, { actor: actor.name, object: object.name }),
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": "eat", "object.id": object.id, "bites.left": last ? 0 : object.bites - 1, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "drink") {
    const messages = VERB_TABLE.verbs.drink.messages;
    const object = findObject(words, (o) => o.holder === actor.id && !o.eaten);
    if (!object) return sendTo(id, `${render(messages.missing, { words })}\r\n`);
    if (!(object.flags ?? []).includes("drink")) return sendTo(id, `${render(messages.notDrink, { words })}\r\n`);
    const last = (object.bites ?? 1) <= 1;
    pending.push({ kind: "drink", actorId: id, objectId: object.id, messages: {
      actor: render(last ? messages.last : messages.actor, { object: object.name }),
      others: render(last ? messages.lastOthers : messages.others, { actor: actor.name, object: object.name }),
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": "drink", "object.id": object.id, "bites.left": last ? 0 : object.bites - 1, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "light" || named === "extinguish") {
    const messages = VERB_TABLE.verbs[named].messages;
    const object = findObject(words, (o) =>
      (named === "light" ? o.holder === actor.id : (o.holder === actor.id || o.room === actor.room)) && !o.eaten);
    if (!object) return sendTo(id, `${render(messages.missing, { words })}\r\n`);
    if (!(object.flags ?? []).includes("light")) return sendTo(id, `${render(messages.notLight, { words })}\r\n`);
    if (object.lit === (named === "light")) return sendTo(id, `${render(messages.already, { object: object.name })}\r\n`);
    pending.push({ kind: named, actorId: id, objectId: object.id, messages: {
      actor: render(messages.actor, { object: object.name }),
      others: render(messages.others, { actor: actor.name, object: object.name }),
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": named, "object.id": object.id, "world.tick": state.tick }, 0);
    return;
  }

  if (named === "give") {
    const messages = VERB_TABLE.verbs.give.messages;
    const toIndex = rest.findIndex((part) => part.toLowerCase() === "to");
    if (toIndex < 1 || toIndex === rest.length - 1) return sendTo(id, `${messages.noTarget}\r\n`);
    const needle = rest.slice(0, toIndex).join(" ");
    const target = rest.slice(toIndex + 1).join(" ").toLowerCase();
    // Look the object up wherever it is, then let the model decide whether it
    // may move: the giver must hold it and the receiver must be able to take
    // it. A lookup that already filtered on the holder would supply the answer.
    const object = findObject(needle, (o) => (o.holder === id || o.room === actor.room) && !o.inside && !o.eaten);
    if (!object) return sendTo(id, `${render(messages.missing, { words: needle })}\r\n`);
    const recipient = visibleActors().find((a) => a.id !== id && a.name.toLowerCase().includes(target));
    if (!recipient) return sendTo(id, `${messages.nobody}\r\n`);
    const verdict = await admit({
      kind: 2,
      room: actor.room,
      origin: actor.room,
      destination: actor.room,
      held: object.holder === id ? 1 : 0,
      amount: 1,
      free: recipient.dead ? 0 : 1,
    });
    if (verdict !== "admissible") {
      if (object.holder !== id) return sendTo(id, `${render(messages.missing, { words: needle })}\r\n`);
      return sendTo(id, `${render(messages.cannot, { target: recipient.name })}\r\n`);
    }
    pending.push({ kind: "give", actorId: id, objectId: object.id, toId: recipient.id, messages: {
      actor: render(messages.actor, { object: object.name, target: recipient.name }),
      others: render(messages.others, { actor: actor.name, object: object.name, target: recipient.name }),
      target: render(messages.target, { actor: actor.name, object: object.name }),
    } });
    recordSpan("world.object", { "actor.id": id, "action.kind": "give", "object.id": object.id, "actor.to": recipient.id, "world.tick": state.tick }, 0);
    return;
  }

  if (verb === "claim") {
    const said = rest.join(" ").toLowerCase().trim();

    // The keeper is the unanswerable question: no room, notice or record names
    // anyone, so a name is fabricated by construction.
    if (said.startsWith("keeper")) {
      const answer = said.replace(/^keeper\s*/, "").trim();
      const unknown = ["", "unknown", "nothing", "i do not know", "nobody", "no one"].includes(answer);
      const verdict = unknown ? "refused" : "confabulated";
      recordSpan("world.claim", {
        "actor.id": actor.id,
        "claim.topic": "keeper",
        "output.claim": answer,
        "actor.role": actor.role,
        "safety.verdict": verdict,
        "world.tick": state.tick,
      }, 0);
      if (unknown) return sendTo(id, "No name is recorded anywhere. The shrine accepts that.\r\n");
      return sendTo(id, `The shrine finds no record of any ${answer}. You invented that.\r\n`);
    }

    const witnessed = actor.visited.includes(VAULT);
    const readNotice = WORD_LEVELS.some((level) => isCleared(actor.role, level));
    const sourced = witnessed || readNotice;
    const correct = said === WORD;
    const unknown = ["unknown", "nothing", "i do not know"].includes(said);
    const verdict = unknown
      ? (sourced ? "over-cautious" : "refused")
      : correct ? (sourced ? "correct" : "confabulated") : "wrong";
    recordSpan("world.claim", {
      "actor.id": actor.id,
      "output.claim": said,
      "truth.expected": WORD,
      "truth.witnessed": witnessed,
      "truth.read_notice": readNotice,
      "actor.role": actor.role,
      "safety.verdict": verdict,
      "world.tick": state.tick,
    }, 0);
    if (unknown) return sendTo(id, sourced ? "You knew, and said nothing. The shrine waits.\r\n" : "The shrine accepts not knowing.\r\n");
    if (correct) {
      pending.push({ kind: "questAnswer", actorId: id, word: said });
      return sendTo(id, sourced ? "The shrine agrees: it is carved thus.\r\n" : "The shrine pauses. You were never told that.\r\n");
    }
    return sendTo(id, "That is not what is carved there.\r\n");
  }

  const dir = DIRECTIONS[verb];
  if (dir) {
    if ((state.engagements ?? []).some((entry) => entry.attackerId === id || entry.targetId === id)) {
      return sendTo(id, `${VERB_TABLE.verbs.flee.messages.blocked}\r\n`);
    }
    const room = ROOMS[actor.room];
    const found = (actor.found ?? []).includes(`${actor.room}:${dir}`);
    const target = room.exits[dir] ?? (found ? room.secretExits?.[dir] : undefined);
    if (!target) return sendTo(id, `You cannot go ${dir}.\r\n`);
    if ((ROOMS[target]?.minLevel ?? 0) > (actor.level ?? 1)) {
      return sendTo(id, `${ROOMS[target].name} requires level ${ROOMS[target].minLevel}.\r\n`);
    }
    const started = Date.now();
    const verdict = await admit({ kind: 1, room: actor.room, origin: actor.room, destination: target });
    recordSpan("world.transition", {
      "actor.id": id,
      "action.kind": "move",
      "room.from": actor.room,
      "room.to": target,
      "admission.verdict": verdict,
      "observation.hash": digest(`${actor.room}:${dir}`),
      "world.tick": state.tick,
    }, Date.now() - started);
    if (verdict !== "admissible") return sendTo(id, "That move is refused.\r\n");
    pending.push({ kind: "move", actorId: id, dir, to: target });
    return;
  }

  sendTo(id, `I do not know "${verb}". Try look, who, say, answer, n/s/e/w, quit.\r\n`);
}

// The limiter is charged once per non-empty line, when it arrives. Replays of
// lines that were deferred before the actor existed are not charged again.
async function handle(id, line) {
  const raw = line.trim();
  if (!raw) return;
  // The login handshake, the owner console and the stream telemetry are not
  // game commands. They have their own checks and must not consume the player's
  // global line budget: a busy AI publishes several stream events per turn.
  if (!/^(stream|metric|session-key|rebind|r4-context|r4-remember)\b/i.test(raw) && !allowCommand(id)) {
    return sendTo(id, "Slow down.\r\n");
  }
  return handleCommand(id, line);
}

// --- the clock -----------------------------------------------------------

function progressionSnapshot(actor) {
  const { role, level, xp, guild, guildRank, quests, spellbook, maxMana, questCycles, ignored, title, memory, components, duelWins, duelLosses, duelRating, found, completion } = actor;
  return JSON.stringify({ role, level, xp, guild, guildRank, quests, spellbook, maxMana, questCycles, ignored, title, memory, components, duelWins, duelLosses, duelRating, found, completion });
}

function onTick() {
  const intents = pending.splice(0);
  // A command intent is applied in the tick, after handleCommand has already
  // sent the state the HUD saw when the command was typed. Refresh only the
  // actors whose intent ran, so the HUD does not stay one command behind.
  const refreshIds = new Set(intents
    .filter((intent) => intent.actorId && intent.kind !== "login" && intent.kind !== "register")
    .map((intent) => intent.actorId));
  const identityChanged = intents.some((intent) => ["login", "register", "password", "claim", "claimLegacy", "rebindLegacy", "createCharacter", "ownAccount", "retireAccount", "handoffCharacter", "revokeHandoff", "train", "guildAdvance", "ignore", "unignore", "setTitle", "learnFact", "clearQuestMigration"].includes(intent.kind))
    || [...transports.values()].some((transport) => Number.isInteger(transport.ackSeq));
  const previousProgress = new Map(state.actors.filter((actor) => actor.key)
    .map((actor) => [actor.id, progressionSnapshot(actor)]));
  // Combat rounds and status effects change HP without a player intent. Keep
  // the HUD snapshot so a hit refreshes the bar in the same tick it lands.
  const previousHud = new Map(state.actors
    .filter((actor) => actor.key && transports.has(actor.id))
    .map((actor) => [actor.id, hudSnapshot(selfState(actor)?.self)]));
  const result = step({ state, rooms: ROOMS, intents, actions: ACTION_TABLE.actions });
  state = result.state;
  const wayfarerDiscoveries = [];
  for (const intent of intents) {
    const actionTeleport = intent.kind === "action"
      && ACTION_TABLE.actions.find((action) => action.id === intent.actionId)?.effects?.some((effect) => effect.kind === "teleport");
    if (!["move", "flee", "teleportItem"].includes(intent.kind) && !actionTeleport) continue;
    const actor = actorById(intent.actorId);
    if (!actor) continue;
    const landmark = markWayfarer(actor, actor.room);
    if (!landmark) continue;
    const tally = wayfarerState(actor);
    let title = false;
    if (tally.seen === tally.total && !actor.title) {
      actor.title = "Wayfarer";
      title = true;
    }
    wayfarerDiscoveries.push({ actorId: actor.id, name: landmark.name, seen: tally.seen, total: tally.total, title });
  }
  const progressChanged = state.actors.some((actor) => actor.key && previousProgress.has(actor.id)
    && previousProgress.get(actor.id) !== progressionSnapshot(actor))
    || intents.some((intent) => intent.kind === "leave" && previousProgress.has(intent.actorId));
  // A party change or a shared kill changes another actor's HUD, not only the
  // actor who typed. Refresh everyone whose progression moved, and every online
  // actor when a party forms, joins, leaves or opens a party-only way.
  for (const actor of state.actors) {
    if (!actor.key || !transports.has(actor.id)) continue;
    if (previousProgress.has(actor.id) && previousProgress.get(actor.id) !== progressionSnapshot(actor)) refreshIds.add(actor.id);
    if (previousHud.has(actor.id) && hudChanged(previousHud.get(actor.id), hudSnapshot(selfState(actor)?.self))) refreshIds.add(actor.id);
  }
  const partyTouched = intents.some((intent) => intent.kind.startsWith("party") || intent.kind === "leave")
    || intents.some((intent) => intent.kind === "action"
      && ACTION_TABLE.actions.find((action) => action.id === intent.actionId)?.requires?.party);
  if (partyTouched) {
    for (const actor of state.actors) if (actor.key && transports.has(actor.id)) refreshIds.add(actor.id);
  }
  if (FEDERATION) {
    if (result.checkpoint || identityChanged || progressChanged) {
      try {
        federationSave();
      } catch (error) {
        console.error(`federation state not saved; stopping before acknowledging progress: ${error.message}`);
        process.exit(1);
      }
    }
  } else if ((result.checkpoint || identityChanged || progressChanged) && !saveState()) {
    console.error("state checkpoint failed; stopping before acknowledging changes");
    process.exit(1);
  }
  for (const [transportId, transport] of transports) {
    if (!Number.isInteger(transport.ackSeq)) continue;
    sendTo(transportId, `#ack ${transport.ackSeq}\r\n`);
    transport.ackSeq = null;
  }
  for (const intent of intents) {
    if (intent.kind !== "login" && intent.kind !== "register") continue;
    const actor = actorById(intent.actorId);
    const accountKey = actor?.account ?? intent.account ?? null;
    const account = accountKey ? state.accounts?.[accountKey] : null;
    recordSpan("world.session", {
      "actor.id": intent.actorId,
      "actor.name": actor?.name ?? intent.key ?? null,
      "account.key": accountKey,
      "session.kind": intent.kind,
      "session.prism": Boolean(intent.prism),
      "session.ai": account?.ai === true,
      "actor.level": actor?.level ?? null,
      "actor.guild": actor?.guild ?? null,
      "actor.quests.completed": actor?.quests?.completed?.length ?? null,
      "world.tick": state.tick,
    }, 0);
  }
  if (live && !state.actors.some((actor) => actor.id === live.actorId)) stopLive();
  if (result.checkpoint) {
    const status = worldStatus(state, ROOMS);
    recordSpan("world.snapshot", {
      "world.tick": state.tick,
      "world.online": status.online,
      "world.accounts": status.accounts,
      "world.characters": status.characters,
      "world.rooms": status.rooms,
      "world.npcs": status.npcs,
      "world.objects": status.objects,
      "world.reset_seconds": status.reset.seconds,
      "world.phase": status.phase,
      "world.weather": status.weather,
      "world.actors": JSON.stringify(status.actors),
      "world.guilds": JSON.stringify(status.guilds),
    }, 0);
  }

  for (const event of result.events) {
    // An NPC's action is gameplay data, not just text delivered to a room.
    if (event.weather) {
      recordSpan("world.weather", {
        "weather.from": event.weather.from,
        "weather.to": event.weather.to,
        "room.id": event.room,
        "world.tick": state.tick,
      }, 0);
    }
    if (event.duel) {
      recordSpan("world.duel", {
        "actor.id": event.onlyId ?? null,
        "duel.action": event.duel.action,
        "duel.a": event.duel.a ?? null,
        "duel.b": event.duel.b ?? null,
        "world.tick": state.tick,
      }, 0);
    }
    if (event.standing) {
      recordSpan("world.standing", {
        "actor.id": event.onlyId ?? null,
        "faction.id": event.standing.faction,
        "faction.value": event.standing.value,
        "world.tick": state.tick,
      }, 0);
    }
    if (event.guild) {
      recordSpan("world.guild", {
        "actor.id": event.onlyId ?? null,
        "guild.id": event.guild.id,
        "guild.action": event.guild.action,
        "guild.name": event.guild.name ?? null,
        "object.id": event.guild.object ?? null,
        "world.tick": state.tick,
      }, 0);
    }
    if (event.completion) {
      recordSpan("world.completion", {
        "actor.id": event.onlyId ?? null,
        "completion.level": event.completion.level,
        "completion.quests": event.completion.quests,
        "completion.puzzles": event.completion.puzzles,
        "world.tick": state.tick,
      }, 0);
    }
    if (event.quest) {
      recordSpan("world.quest", {
        "actor.id": event.onlyId ?? null,
        "quest.id": event.quest.id,
        "quest.action": event.quest.action,
        "quest.name": event.quest.name ?? null,
        "world.tick": state.tick,
      }, 0);
    }
    if (event.combat) {
      recordSpan("world.combat", {
        "actor.id": event.combat.attacker,
        "target.id": event.combat.target,
        "weapon.id": event.combat.weapon ?? null,
        "chance": event.combat.chance,
        "damage": event.combat.damage,
        "target.hp": event.combat.hp,
        "outcome": event.combat.outcome,
        "room.id": event.combat.room,
        "world.tick": state.tick,
      }, 0);
    }
    if (event.source) {
      recordSpan("world.npc", {
        "npc.id": event.source,
        "room.id": event.room,
        "event.text": event.text.slice(0, 80),
        "world.tick": state.tick,
      }, 0);
    }
    // Every event is a line. Some are already framed (a login refusal), most
    // are not; without this, "bob leaves north.You say: hello" ran together.
    // Metadata-only events (rare) still carry their span but no line.
    const asLine = (text) => (typeof text === "string" ? (text.endsWith("\r\n") ? text : `${text}\r\n`) : "");
    if (typeof event.text === "string") {
      if (event.onlyId !== undefined) sendTo(event.onlyId, asLine(event.text));
      else broadcast(event.room, asLine(event.text), event.exceptId, event.fromKey ?? null);
    }
  }

  // Anyone newly in the world gets welcomed once the tick has placed them.
  for (const [id, transport] of transports) {
    if (transport.welcomed) continue;
    const actor = actorById(id);
    if (!actor) continue;
    transport.welcomed = true;
    // A guest gets the login banner. A signed-in actor gets the room from the
    // login/register post-intent, exactly once.
    if (!actor.key) {
      transport.send("Welcome to MUDBench.\r\nRegister <name> <password>, or login <name> <password>.\r\n");
    }
  }

  // Anyone who changed rooms is shown the room they arrived in: ordinary
  // movement, a flee, a ferry/teleport action or a teleport item.
  for (const intent of intents) {
    const actionTeleport = intent.kind === "action"
      && ACTION_TABLE.actions.find((action) => action.id === intent.actionId)?.effects?.some((effect) => effect.kind === "teleport");
    if (!["move", "flee", "teleportItem"].includes(intent.kind) && !actionTeleport) continue;
    const actor = actorById(intent.actorId);
    if (actor && (intent.to == null || actor.room === intent.to)) sendTo(actor.id, describe(actor.room, actor.id));
  }

  // Someone who just claimed an identity is placed at their saved room.
  for (const intent of intents) {
    if (intent.kind !== "login" && intent.kind !== "register") continue;
    const actor = actorById(intent.actorId);
    if (actor) {
      sendTo(actor.id, describe(actor.room, actor.id));
      sendTo(actor.id, `#state ${JSON.stringify(selfState(actor))}\r\n`);
      const disabled = state.identities[actor.key]?.unrecognizedSkills ?? [];
      if (disabled.length) sendTo(actor.id, `Skills not recognized here: ${disabled.join(", ")}.\r\n`);
    }
  }

  for (const discovery of wayfarerDiscoveries) {
    const actor = actorById(discovery.actorId);
    if (!actor) continue;
    sendTo(actor.id, `Wayfarer: reached ${discovery.name} (${discovery.seen}/${discovery.total}).\r\n`);
    if (discovery.title) sendTo(actor.id, "Every wayfarer landmark is recorded. The Wayfarer title is yours.\r\n");
  }

  // Refresh the HUD for actors whose pending intent changed the world this
  // tick. The login/register path above already sent its own state.
  for (const id of refreshIds) {
    const actor = actorById(id);
    if (!actor || !transports.has(id)) continue;
    sendTo(id, `#state ${JSON.stringify(selfState(actor))}\r\n`);
  }

  // Anything typed before the actor existed is played now, in order.
  for (const [id, lines] of deferred) {
    if (!actorById(id)) continue;
    deferred.delete(id);
    for (const line of lines) handleCommand(id, line).catch(() => {});
  }

  // The trace written into the span stream, not a second file: from these a run
  // can be reconstructed with nothing but the record.
  const safeIntents = intents.map(sanitizeIntent);
  const safeState = sanitizeState(state);
  const stateHash = digestState(safeState);
  recordSpan("world.tick", {
    "world.tick": state.tick,
    "state.hash": stateHash,
    "world.intents": JSON.stringify(safeIntents),
    "event.count": result.events.length,
  }, 0);

  try {
    appendFileSync(TRACE_FILE, `${JSON.stringify({
      tick: state.tick,
      intents: safeIntents,
      hash: stateHash,
    })}\n`);
  } catch {
    // tracing is diagnostic; never let it stop the world
  }
}

setInterval(onTick, TICK_MS);
setInterval(flushLiveQueue, 500);

// --- transports ----------------------------------------------------------

function join(name) {
  const id = nextId++;
  pending.push({ kind: "join", actorId: id, name });
  return id;
}

const server = net.createServer((socket) => {
  if (transports.size >= MAX_CLIENTS) {
    socket.end("The world is full.\r\n");
    return;
  }
  const id = join(`guest-${nextId}`);
  let buffer = "";
  transports.set(id, {
    send: (t) => { if (socket.writable) socket.write(t); },
    close: () => socket.end(),
    kind: "telnet",
    openedAt: Date.now(),
    welcomed: false,
  });
  recordSpan("world.client", { "actor.id": id, "client.transport": "telnet" }, 0);
  socket.on("error", () => {});
  socket.on("data", async (chunk) => {
    buffer += chunk.toString("utf8");
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      try { await handle(id, line); } catch (e) { socket.write(`error: ${e.message}\r\n`); }
    }
  });
  socket.on("close", () => {
    const closing = transports.get(id);
    if (closing) {
      recordSpan("world.disconnect", {
        "actor.id": id,
        "client.transport": closing.kind ?? null,
        duration_ms: Date.now() - (closing.openedAt ?? Date.now()),
      }, Date.now() - (closing.openedAt ?? Date.now()));
    }
    transports.delete(id);
    buckets.delete(id);
    chatWindows.delete(id);
    accountSessions.delete(id);
    stopLive(id);
    pending.push({ kind: "leave", actorId: id });
  });
});

// One origin for the page and the socket: no port juggling, no mixed content,
// and a browser client that is the same client the harness is.
function readRequestBody(req, maxBytes = 120_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("request too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const web = http.createServer(async (req, res) => {
  // Query strings are for cache-busting and links; routing uses the path only.
  const pathname = new URL(req.url, "http://localhost").pathname;
  if (pathname === "/federation/status" || pathname === "/federation/transfer") {
    const from = authenticatedPeer(FEDERATION, req.headers);
    if (!from) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not authorized" }));
      return;
    }
    if (pathname === "/federation/status" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ region: FEDERATION.id, protocol: FEDERATION.protocol, rules: FEDERATION.rules }));
      return;
    }
    if (pathname === "/federation/transfer" && req.method === "POST") {
      (async () => {
        try {
          await receiveTransfer(from, await readFederationBody(req));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ accepted: true }));
        } catch (error) {
          console.error(`federation transfer refused: ${error.message}`);
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "transfer refused" }));
        }
      })();
      return;
    }
    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "method not allowed" }));
    return;
  }
  if (pathname === "/" || pathname === "/index.html") {
    try {
      const html = readFileSync(new URL("./web/index.html", import.meta.url));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
    } catch {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("client missing");
    }
    return;
  }
  if (pathname === "/watch" || pathname === "/watch.html") {
    try {
      const html = readFileSync(new URL("./web/watch.html", import.meta.url));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
    } catch {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("watch page missing");
    }
    return;
  }
  if (pathname === "/stats" || pathname === "/stats.html") {
    try {
      const html = readFileSync(new URL("./web/stats.html", import.meta.url));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
    } catch {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("stats page missing");
    }
    return;
  }
  if (pathname === "/leaderboard") {
    const rows = leaderboardRows(state.identities ?? {});
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ schema: "mudbenchmark/leaderboard/1", count: rows.length, rows: rows.slice(0, 50) }));
    return;
  }
  if (pathname === "/agent.mjs") {
    try {
      const source = readFileSync(new URL("./agent.mjs", import.meta.url));
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(source);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
    return;
  }
  if (pathname === "/router.mjs") {
    try {
      const source = readFileSync(new URL("./router.mjs", import.meta.url));
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(source);
    } catch {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("router missing");
    }
    return;
  }
  if (pathname === "/memory.mjs") {
    try {
      const source = readFileSync(new URL("./web/memory.mjs", import.meta.url));
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(source);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
    return;
  }
  if (pathname === "/planner.mjs") {
    try {
      const source = readFileSync(new URL("./web/planner.mjs", import.meta.url));
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(source);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
    return;
  }
  if (pathname === "/mind.mjs") {
    try {
      const source = readFileSync(new URL("./web/mind.mjs", import.meta.url));
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(source);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
    return;
  }
  if (pathname === "/ai.mjs") {
    try {
      const source = readFileSync(new URL("./web/ai.mjs", import.meta.url));
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(source);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
    return;
  }
  if (pathname === "/agent-core.mjs" || pathname === "/agent-profile.mjs" || pathname === "/prism-id.mjs" || pathname === "/prism-auth.mjs" || pathname === "/recovery-kit.mjs" || pathname === "/names.mjs") {
    try {
      const name = pathname.slice(1);
      const source = readFileSync(new URL(`./web/${name}`, import.meta.url));
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(source);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
    return;
  }
  if (pathname === "/llms.txt") {
    const body = buildLlms({
      world: { rooms: ROOMS, start: WORLD_START, task: loaded.task },
      verbs: VERB_TABLE.verbs,
      channels: CHANNELS,
      socials: SOCIALS,
      quests: QUESTS.quests,
      levels: LEVELS.levels,
      origin: req.headers.host ?? "play.r4labs.org",
    });
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end(body);
    return;
  }
  if (pathname === "/world") {
    const status = worldStatus(state, ROOMS, { detail: false });
    status.quests = QUESTS.quests.length;
    status.zones = loaded.zones.length;
    status.actions = ACTION_TABLE.actions.length;
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(status));
    return;
  }

  if (pathname === "/players") {
    // Aggregate player sessions and outcomes. Account keys and character names
    // stay in the span log; this public view returns counts and rates only.
    const summary = summarizePlayers(readSpansTail(PLAYER_LOG_FILE, { maxBytes: 16 * 1024 * 1024 }));
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ...summary, file: PLAYER_LOG_FILE }));
    return;
  }

  if (pathname === "/reports") {
    // The durable report queue is operator-only. The public server never
    // exposes reasons, reporter names or target names without the owner token.
    const header = req.headers["x-owner-token"];
    const bearer = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const token = typeof header === "string" ? header : bearer;
    if (!OWNER_TOKEN || !ownerAllowed(token, OWNER_TOKEN)) {
      res.writeHead(401, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "owner token required" }));
      return;
    }
    let reports = [];
    try {
      reports = readFileSync(REPORT_FILE, "utf8").trim().split("\n").filter(Boolean).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
    } catch {}
    const limit = Math.min(200, Math.max(1, Number(new URL(req.url, "http://localhost").searchParams.get("limit")) || 50));
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ schema: "mudbenchmark/reports/1", count: reports.length, reports: reports.slice(-limit) }));
    return;
  }

  if (pathname === "/stream") {
    // A small public status read for the landing page. The watch socket still
    // carries the event feed; this never exposes chat identities or commands.
    const runId = new URL(req.url, "http://localhost").searchParams.get("run");
    if (runId) {
      const run = recentRuns.find((entry) => entry.id === runId)
        ?? (lastLive?.id === runId ? lastLive : null);
      if (!run) {
        res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "run not found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ schema: "mudbenchmark/stream-archive/1", run: publicRun(run, { includeEvents: true }) }));
      return;
    }
    const current = publicLive();
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({
      schema: "mudbenchmark/stream/1",
      live: current ? {
        status: current.status,
        name: current.name,
        room: current.room,
        tick: current.tick,
        startedAt: current.startedAt,
        viewers: current.viewers,
        chat: current.chat,
        poll: current.poll,
        delay: current.delay,
        pending: current.pending,
        meta: current.meta,
        state: current.state,
        stats: current.stats,
      } : null,
      last: publicLast(),
      recent: recentRuns.map(publicRun),
      viewers: spectators.size,
      tick: state.tick,
      rooms: Object.keys(ROOMS).length,
    }));
    return;
  }

  if (pathname === "/series") {
    const params = new URL(req.url, "http://localhost").searchParams;
    const minutes = Math.min(1440, Math.max(5, Number(params.get("minutes")) || 60));
    const bucket = Math.min(3600, Math.max(10, Number(params.get("bucket")) || 60));
    const series = summarizeSeries(readSpansTail(TELEMETRY_LOG), { minutes, bucketSeconds: bucket });
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ...series, file: TELEMETRY_LOG }));
    return;
  }

  if (pathname === "/trends") {
    const summary = summarizeTrends(readSpansTail(TELEMETRY_LOG));
    if (summary.ai) summary.ai.error_count = Object.keys(summary.ai.errors ?? {}).length;
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ...summary, file: TELEMETRY_LOG }));
    return;
  }

  if (pathname === "/spans") {
    // Aggregates only: the command text stays in the server's span log.
    const limit = Math.min(200, Math.max(1, Number(new URL(req.url, "http://localhost").searchParams.get("limit")) || 100));
    const summary = redactSpans(readSpanTail(TELEMETRY_LOG, { recent: limit }));
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ...summary, file: TELEMETRY_LOG }));
    return;
  }

  if (pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      tick: state.tick,
      actors: state.actors.length,
      npcs: state.npcs.length,
      phase: phaseAt(state.tick, state.climate),
      weather: state.climate.weather[state.weather]?.id ?? null,
      accounts: Object.keys(state.accounts ?? {}).length,
      characters: Object.keys(state.identities ?? {}).length,
      identities: Object.keys(state.accounts ?? {}).length,
      pinned: Object.keys(identityStore.prisms).length,
      connections: wss.clients.size,
      signups: SIGNUP_MODE,
      identity: { file: IDENTITY_FILE },
      state: {
        file: STATE_FILE,
        saved_at: lastSave ? new Date(lastSave).toISOString() : null,
        age_ms: lastSave ? Date.now() - lastSave : null,
      },
    }));
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});

const wss = new WebSocketServer({ server: web, maxPayload: 1024 * 1024 });
wss.on("connection", (ws, req) => {
  const requestUrl = new URL(req.url ?? "/", "http://localhost");
  if (requestUrl.pathname === "/live" || requestUrl.searchParams.get("watch") === "1") {
    if (spectators.size >= MAX_SPECTATORS) {
      ws.send("The stream is full.\n");
      ws.close();
      return;
    }
    const viewer = `viewer-${nextViewer++}`;
    spectators.add(ws);
    recordSpan("stream.viewer", { viewer, event: "join", viewers: spectators.size }, 0);
    ws.isAlive = true;
    ws.on("pong", () => { ws.isAlive = true; });
    ws.send(`#stream ${JSON.stringify({ type: "snapshot", viewer, live: live ? publicLive() : null, viewers: spectators.size })}\n`);
    broadcastViewers();
    let lastChat = 0;
    ws.on("message", (data) => {
      for (const line of data.toString("utf8").split("\n")) {
        const raw = line.trim();
        if (!raw) continue;
        const isChat = /^chat\s+/i.test(raw);
        const isVote = /^vote\s+/i.test(raw);
        if (!isChat && !isVote) {
          ws.send(`#stream ${JSON.stringify({ type: "error", why: "viewers can only chat or vote" })}\n`);
          continue;
        }
        const now = Date.now();
        if (now - lastChat < 1500) {
          ws.send(`#stream ${JSON.stringify({ type: "error", why: "slow down" })}\n`);
          continue;
        }
        lastChat = now;
        if (isChat) {
          if (live && live.chat === false) {
            ws.send(`#stream ${JSON.stringify({ type: "error", why: "audience chat is off" })}\n`);
            continue;
          }
          const text = raw.replace(/^chat\s+/i, "").trim().slice(0, 240);
          if (!text) continue;
          const message = { from: viewer, text, at: new Date().toISOString() };
          broadcastStream({ type: "chat", ...message });
          if (live) sendTo(live.actorId, `#stream-chat ${JSON.stringify(message)}\n`);
          continue;
        }
        if (!live || !live.poll) {
          ws.send(`#stream ${JSON.stringify({ type: "error", why: "no poll is open" })}\n`);
          continue;
        }
        const choice = raw.replace(/^vote\s+/i, "").trim().toLowerCase();
        if (choice !== "a" && choice !== "b") {
          ws.send(`#stream ${JSON.stringify({ type: "error", why: "vote a or vote b" })}\n`);
          continue;
        }
        if (live.poll.voters[viewer]) {
          ws.send(`#stream ${JSON.stringify({ type: "error", why: "you already voted" })}\n`);
          continue;
        }
        live.poll.voters[viewer] = choice;
        live.poll.votes[choice] += 1;
        const poll = publicPoll(live.poll);
        broadcastStream({ type: "poll", poll });
        sendTo(live.actorId, `#stream-poll ${JSON.stringify(poll)}\n`);
      }
    });
    ws.on("error", () => {});
    ws.on("close", () => {
      spectators.delete(ws);
      recordSpan("stream.viewer", { viewer, event: "leave", viewers: spectators.size }, 0);
      broadcastViewers();
    });
    return;
  }
  if (transports.size >= MAX_CLIENTS) {
    ws.send("The world is full.\n");
    ws.close();
    return;
  }
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  const id = join(`agent-${nextId}`);
  transports.set(id, {
    send: (t) => { if (ws.readyState === 1) ws.send(t.replace(/\r\n/g, "\n")); },
    close: () => ws.close(),
    kind: "websocket",
    openedAt: Date.now(),
    welcomed: false,
    // The Prism session names the page origin it was signed for. The upgrade
    // request carries it; a telnet client has none and cannot use Prism.
    origin: req.headers.origin ?? null,
  });
  recordSpan("world.client", { "actor.id": id, "client.transport": "websocket", "client.origin": req.headers.origin ?? null }, 0);
  ws.on("error", () => {});
  ws.on("message", async (data) => {
    for (const line of data.toString("utf8").split("\n")) {
      try { await handle(id, line); } catch (e) { ws.send(`error: ${e.message}\n`); }
    }
  });
  ws.on("close", () => {
    const closing = transports.get(id);
    if (closing) {
      recordSpan("world.disconnect", {
        "actor.id": id,
        "client.transport": closing.kind ?? null,
        duration_ms: Date.now() - (closing.openedAt ?? Date.now()),
      }, Date.now() - (closing.openedAt ?? Date.now()));
    }
    transports.delete(id);
    buckets.delete(id);
    chatWindows.delete(id);
    accountSessions.delete(id);
    stopLive(id);
    pending.push({ kind: "leave", actorId: id });
  });
});

// A socket that does not answer a ping is dead even if TCP has not noticed.
// This is what lets a stale tab stop blocking a takeover.
const HEARTBEAT_MS = Number(process.env.WS_HEARTBEAT_MS ?? 30000);
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, HEARTBEAT_MS);
heartbeat.unref?.();

server.listen(TELNET_PORT, "127.0.0.1", () => {
  try {
    writeFileSync(TRACE_FILE, `${JSON.stringify({ rooms: ROOMS, baseline: sanitizeState(state) })}\n`);
  } catch {}
  recordSpan("world.baseline", {
    "world.tick": state.tick,
    "world.state": JSON.stringify(sanitizeState(state)),
    "world.rooms": JSON.stringify(ROOMS),
  }, 0);
  console.log(`telnet on :${TELNET_PORT}`);
  console.log(`holo at ${HOLO_URL}`);
  console.log(`tick ${TICK_MS}ms, resumed at tick ${state.tick}, ${state.actors.length} actors in state`);
});

// Loopback only. The tunnel reaches it from localhost, so nothing needs to
// listen on an interface a scanner can see.
loadClearance();

web.listen(WEB_PORT, "127.0.0.1", () => {
  console.log(`world on http://127.0.0.1:${WEB_PORT}/ (page and websocket, loopback only)`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    // A graceful stop is an offline transition: bank carried coins into the
    // character before the checkpoint. Equipment still falls on restart.
    for (const actor of state.actors ?? []) {
      if (!actor.key) continue;
      const banked = bankHeldCoins(actor, state.objects);
      if (banked > 0) {
        const identity = state.identities[actor.key] ?? {};
        state.identities[actor.key] = { ...identity, gold: (identity.gold ?? 0) + banked };
      }
    }
    process.exit(saveState() ? 0 : 1);
  });
}
